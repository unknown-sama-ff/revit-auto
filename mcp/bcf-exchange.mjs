import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';
import { XMLParser } from 'fast-xml-parser';
import { z } from 'zod';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  trimValues: true,
  parseTagValue: true
});

function escapeXml(val) {
  return String(val ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function asArray(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

const bcfTopicSchema = z.object({
  guid: z.string().uuid().optional(),
  title: z.string().min(1).max(240),
  description: z.string().max(4000).optional(),
  topicType: z.string().min(1).max(80).optional(),
  topicStatus: z.string().min(1).max(80).optional(),
  priority: z.string().min(1).max(60).optional(),
  assignedTo: z.string().max(160).optional(),
  author: z.string().max(160).optional(),
  ifcGuids: z.array(z.string().min(1).max(64)).max(200).optional(),
  elementIds: z.array(z.number().int().positive()).max(200).optional(),
  viewpointPointMm: z.object({
    xMm: z.number().finite(),
    yMm: z.number().finite(),
    zMm: z.number().finite()
  }).strict().optional(),
  comments: z.array(z.string().min(1).max(1000)).max(50).optional()
}).strict();

export const bcfExchangeInputShape = {
  operation: z.enum(['read', 'write', 'from_clashes']),
  bcfPath: z.string().min(1).max(500).optional(),
  outputPath: z.string().min(1).max(500).optional(),
  bcfVersion: z.enum(['2.1', '3.0']).optional(),
  topics: z.array(bcfTopicSchema).min(1).max(500).optional(),
  clashes: z.array(z.record(z.string(), z.unknown())).min(1).max(500).optional(),
  author: z.string().max(160).optional(),
  overwrite: z.boolean().optional()
};

function buildMarkupXml(topic, version, nowIso) {
  const guid = topic.guid ?? crypto.randomUUID();
  const vpGuid = crypto.randomUUID();
  const status = escapeXml(topic.topicStatus ?? 'Open');
  const type = escapeXml(topic.topicType ?? 'Clash');
  const priority = escapeXml(topic.priority ?? 'Normal');
  const author = escapeXml(topic.author ?? 'revit-auto');
  const title = escapeXml(topic.title);
  const desc = escapeXml(topic.description ?? '');
  const commentsXml = (topic.comments ?? []).map(text => `
    <Comment Guid="${crypto.randomUUID()}">
      <Date>${nowIso}</Date>
      <Author>${author}</Author>
      <Comment>${escapeXml(text)}</Comment>
      <Viewpoint Guid="${vpGuid}"/>
    </Comment>`).join('');

  if (version === '3.0') {
    return {
      guid,
      vpGuid,
      markupXml: `<?xml version="1.0" encoding="UTF-8"?>
<Markup>
  <Topic Guid="${guid}" TopicType="${type}" TopicStatus="${status}">
    <Title>${title}</Title>
    <Priority>${priority}</Priority>
    <CreationDate>${nowIso}</CreationDate>
    <CreationAuthor>${author}</CreationAuthor>
    ${topic.assignedTo ? `<AssignedTo>${escapeXml(topic.assignedTo)}</AssignedTo>` : ''}
    <Description>${desc}</Description>
    <Comments>${commentsXml}</Comments>
    <Viewpoints>
      <ViewPoint Guid="${vpGuid}">
        <Viewpoint>viewpoint.bcfv</Viewpoint>
      </ViewPoint>
    </Viewpoints>
  </Topic>
</Markup>`
    };
  }

  return {
    guid,
    vpGuid,
    markupXml: `<?xml version="1.0" encoding="UTF-8"?>
<Markup>
  <Topic Guid="${guid}" TopicType="${type}" TopicStatus="${status}">
    <Title>${title}</Title>
    <Priority>${priority}</Priority>
    <CreationDate>${nowIso}</CreationDate>
    <CreationAuthor>${author}</CreationAuthor>
    ${topic.assignedTo ? `<AssignedTo>${escapeXml(topic.assignedTo)}</AssignedTo>` : ''}
    <Description>${desc}</Description>
  </Topic>${commentsXml}
  <Viewpoints Guid="${vpGuid}">
    <Viewpoint>viewpoint.bcfv</Viewpoint>
  </Viewpoints>
</Markup>`
  };
}

function buildViewpointXml(topic, vpGuid) {
  const pt = topic.viewpointPointMm ?? { xMm: 0, yMm: 0, zMm: 0 };
  const x = (pt.xMm / 1000).toFixed(4);
  const y = (pt.yMm / 1000).toFixed(4);
  const z = (pt.zMm / 1000).toFixed(4);
  const camX = (pt.xMm / 1000 + 3).toFixed(4);
  const camY = (pt.yMm / 1000 - 3).toFixed(4);
  const camZ = (pt.zMm / 1000 + 2).toFixed(4);

  const compXml = [
    ...(topic.ifcGuids ?? []).map(g => `<Component IfcGuid="${escapeXml(g)}"/>`),
    ...(topic.elementIds ?? []).map(id => `<Component AuthoringToolId="${id}"/>`)
  ].join('\n      ');

  return `<?xml version="1.0" encoding="UTF-8"?>
<VisualizationInfo Guid="${vpGuid}">
  <Components>
    <Selection>
      ${compXml}
    </Selection>
  </Components>
  <PerspectiveCamera>
    <CameraViewPoint><X>${camX}</X><Y>${camY}</Y><Z>${camZ}</Z></CameraViewPoint>
    <CameraDirection><X>-0.6</X><Y>0.6</Y><Z>-0.4</Z></CameraDirection>
    <CameraUpVector><X>0</X><Y>0</Y><Z>1</Z></CameraUpVector>
    <FieldOfView>60</FieldOfView>
  </PerspectiveCamera>
  <Lines/>
  <!-- Target point (m): ${x}, ${y}, ${z} -->
</VisualizationInfo>`;
}

export function writeBcfArchive({ outputPath, bcfVersion = '2.1', topics, overwrite = false }) {
  if (!outputPath || !path.isAbsolute(outputPath))
    throw Object.assign(new Error('outputPath must be an absolute .bcf or .bcfzip path.'), { code: 'invalid_bcf_path' });
  if (!/\.(bcf|bcfzip)$/i.test(outputPath))
    throw Object.assign(new Error('outputPath must end with .bcf or .bcfzip.'), { code: 'invalid_bcf_path' });
  if (!overwrite && fs.existsSync(outputPath))
    throw Object.assign(new Error(`Refusing to overwrite existing BCF file '${outputPath}'.`), { code: 'bcf_file_exists' });

  const nowIso = new Date().toISOString();
  const files = {};
  files['bcf.version'] = strToU8(`<?xml version="1.0" encoding="UTF-8"?>\n<Version VersionId="${bcfVersion}"/>`);

  const createdTopics = [];
  for (const topic of topics) {
    const { guid, vpGuid, markupXml } = buildMarkupXml(topic, bcfVersion, nowIso);
    files[`${guid}/markup.bcf`] = strToU8(markupXml);
    files[`${guid}/viewpoint.bcfv`] = strToU8(buildViewpointXml(topic, vpGuid));
    createdTopics.push({ guid, title: topic.title, status: topic.topicStatus ?? 'Open', viewpointGuid: vpGuid });
  }

  const zipped = zipSync(files, { level: 6 });
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const tmp = `${outputPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, zipped);
  fs.renameSync(tmp, outputPath);

  const sha256 = crypto.createHash('sha256').update(zipped).digest('hex');
  return {
    schema: 'revit-auto.bcf/1',
    bcfVersion,
    outputPath,
    sha256,
    byteLength: zipped.length,
    topicCount: createdTopics.length,
    topics: createdTopics
  };
}

export function readBcfArchive(bcfPath) {
  if (!bcfPath || !path.isAbsolute(bcfPath))
    throw Object.assign(new Error('bcfPath must be an absolute path.'), { code: 'invalid_bcf_path' });
  const buf = fs.readFileSync(bcfPath);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const entries = unzipSync(new Uint8Array(buf));

  let bcfVersion = 'unknown';
  if (entries['bcf.version']) {
    const parsedVer = xmlParser.parse(strFromU8(entries['bcf.version']));
    bcfVersion = String(parsedVer?.Version?.['@_VersionId'] ?? 'unknown');
  }

  const topics = [];
  for (const [entryName, bytes] of Object.entries(entries)) {
    if (!entryName.toLowerCase().endsWith('/markup.bcf')) continue;
    const folder = entryName.slice(0, entryName.lastIndexOf('/'));
    const parsed = xmlParser.parse(strFromU8(bytes));
    const markup = parsed?.Markup;
    const topic = markup?.Topic;
    if (!topic) continue;

    const rawComments = asArray(topic?.Comments?.Comment ?? markup?.Comment);
    const comments = rawComments.map(c => ({
      guid: c?.['@_Guid'] ?? null,
      author: c?.Author ?? null,
      date: c?.Date ?? null,
      text: c?.Comment ?? ''
    }));

    const ifcGuids = [];
    const authoringToolIds = [];
    const vpEntry = entries[`${folder}/viewpoint.bcfv`];
    let cameraViewPointM = null;
    if (vpEntry) {
      const vpParsed = xmlParser.parse(strFromU8(vpEntry));
      const vis = vpParsed?.VisualizationInfo;
      const comps = asArray(vis?.Components?.Selection?.Component);
      for (const c of comps) {
        if (c?.['@_IfcGuid']) ifcGuids.push(String(c['@_IfcGuid']));
        if (c?.['@_AuthoringToolId'] !== undefined) authoringToolIds.push(String(c['@_AuthoringToolId']));
      }
      const cam = vis?.PerspectiveCamera?.CameraViewPoint ?? vis?.OrthogonalCamera?.CameraViewPoint;
      if (cam && Number.isFinite(Number(cam.X))) {
        cameraViewPointM = { x: Number(cam.X), y: Number(cam.Y), z: Number(cam.Z) };
      }
    }

    topics.push({
      guid: topic['@_Guid'] ?? folder,
      topicType: topic['@_TopicType'] ?? null,
      topicStatus: topic['@_TopicStatus'] ?? null,
      title: topic.Title ?? '',
      priority: topic.Priority ?? null,
      assignedTo: topic.AssignedTo ?? null,
      author: topic.CreationAuthor ?? null,
      creationDate: topic.CreationDate ?? null,
      description: topic.Description ?? '',
      ifcGuids,
      authoringToolIds,
      cameraViewPointM,
      comments
    });
  }

  return {
    schema: 'revit-auto.bcf/1',
    readOnly: true,
    bcfPath,
    sha256,
    bcfVersion,
    topicCount: topics.length,
    topics
  };
}

export function handleBcfExchange(args) {
  const parsed = z.strictObject(bcfExchangeInputShape).parse(args);
  if (parsed.operation === 'read') {
    if (!parsed.bcfPath) throw Object.assign(new Error('read requires bcfPath.'), { code: 'invalid_bcf_request' });
    return readBcfArchive(parsed.bcfPath);
  }
  if (parsed.operation === 'write') {
    if (!parsed.outputPath || !parsed.topics)
      throw Object.assign(new Error('write requires outputPath and topics.'), { code: 'invalid_bcf_request' });
    return writeBcfArchive({
      outputPath: parsed.outputPath,
      bcfVersion: parsed.bcfVersion ?? '2.1',
      topics: parsed.topics,
      overwrite: parsed.overwrite ?? false
    });
  }
  if (parsed.operation === 'from_clashes') {
    if (!parsed.outputPath || !parsed.clashes)
      throw Object.assign(new Error('from_clashes requires outputPath and clashes.'), { code: 'invalid_bcf_request' });
    const topics = parsed.clashes.map((c, idx) => {
      const ids = [];
      for (const k of ['elementId', 'targetElementId', 'firstElementId', 'secondElementId', 'otherElementId']) {
        if (Number.isSafeInteger(c[k]) && c[k] > 0) ids.push(c[k]);
      }
      const pt = c.pointMm && typeof c.pointMm === 'object' ? c.pointMm
        : (c.stationMm && typeof c.stationMm === 'object' ? c.stationMm : undefined);
      return {
        title: String(c.title ?? c.summary ?? `Clash #${idx + 1}: ${ids.join(' vs ') || 'unspecified'}`).slice(0, 240),
        description: String(c.description ?? JSON.stringify(c)).slice(0, 3500),
        topicType: 'Clash',
        topicStatus: 'Open',
        priority: c.severity === 'Blocker' || c.hardClash === true ? 'Critical' : 'Normal',
        author: parsed.author ?? 'revit-auto',
        elementIds: [...new Set(ids)],
        ...(pt && Number.isFinite(pt.xMm) && Number.isFinite(pt.yMm) && Number.isFinite(pt.zMm)
          ? { viewpointPointMm: { xMm: pt.xMm, yMm: pt.yMm, zMm: pt.zMm } } : {})
      };
    });
    return writeBcfArchive({
      outputPath: parsed.outputPath,
      bcfVersion: parsed.bcfVersion ?? '2.1',
      topics,
      overwrite: parsed.overwrite ?? false
    });
  }
  throw Object.assign(new Error(`Unsupported BCF operation '${parsed.operation}'.`), { code: 'invalid_bcf_request' });
}
