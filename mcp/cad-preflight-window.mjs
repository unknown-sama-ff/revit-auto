import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { permittedPath } from './local-files.mjs';
import { runPreflightScript } from './cad-preflight.mjs';

export const CAD_WINDOW_ARGS = {
  filePath: z.string().min(1).max(4096),
  modelWindowLimit: z.number().int().min(1).max(10000).default(5000),
  timeoutSeconds: z.number().int().min(15).max(180).default(90),
  resumeManifestPath: z.string().min(1).max(4096).optional()
};
const schema = z.object(CAD_WINDOW_ARGS).strict();
const fixedOutputRoot = path.resolve(import.meta.dirname, '../imports/cad-preflight-windows');
const isChild = (root, file) => {
  const relative = path.relative(root,file);
  return relative.length > 0 && relative !== '..' && !relative.startsWith('..'+path.sep) && !path.isAbsolute(relative);
};
const fail = (code, message) => { throw Object.assign(new Error(message),{code}); };

async function assertPhysicalAncestors(name) {
  for (let dir=path.resolve(name);;dir=path.dirname(dir)) {
    const info=await fs.lstat(dir).catch(e=>{if(e.code!=='ENOENT') throw e;return null;});
    if(info && (info.isSymbolicLink() || !info.isDirectory()))
      fail('invalid_cad_window_output','A plain local output directory and ancestors are required.');
    if(path.dirname(dir)===dir)break;
  }
}
export async function runCadWindow(args, signal, deps = {}) {
  const {filePath, modelWindowLimit, timeoutSeconds, resumeManifestPath} = schema.parse(args);
  if (path.extname(filePath).toLowerCase()!=='.dwg') fail('invalid_cad_window_source','A local, readable DWG is required.');
  const sourcePath = await (deps.permittedPath ?? permittedPath)(filePath,{includePackageRoot:true});
  const consolePath = deps.consolePath ?? process.env.REVIT_AI_DWG_CONSOLE_PATH;
  if (!consolePath) fail('missing_cad_console_path','Configure REVIT_AI_DWG_CONSOLE_PATH before running a CAD window.');
  const outputDirectory = deps.outputDirectory ?? fixedOutputRoot;
  await assertPhysicalAncestors(outputDirectory);
  let prior;
  if (resumeManifestPath) {
    const root = await fs.realpath(outputDirectory);
    const requested = path.resolve(resumeManifestPath);
    if (root!==path.resolve(outputDirectory) || !isChild(root,requested) || path.basename(requested)!=='manifest.json')
      fail('invalid_cad_window_resume','Resume only from a manifest in the trusted window output directory.');
    prior = await fs.realpath(requested);
    if (prior!==requested || !isChild(root,prior))
      fail('invalid_cad_window_resume','Resume manifest must not resolve through a link.');
  }
  signal?.throwIfAborted();
  const {manifestPath} = await (deps.runner ?? runPreflightScript)({
    sourcePath, consolePath:path.resolve(consolePath), outputDirectory, timeoutSeconds,
    modelWindowLimit, resumeManifestPath:prior, signal
  });
  const canonical = await fs.realpath(manifestPath);
  const root = await fs.realpath(outputDirectory);
  if (canonical!==path.resolve(manifestPath) || root!==path.resolve(outputDirectory) ||
      !isChild(root,canonical) || path.basename(canonical)!=='manifest.json' ||
      (await fs.stat(canonical)).size>1024**2)
    fail('invalid_cad_window_manifest','Window runner did not return a bounded local manifest.');
  const m=JSON.parse((await fs.readFile(canonical,'utf8')).replace(/^\uFEFF/u,''));
  const w=m.modelWindow;
  if (m.status!=='cad-preflight-window-review-logs'||m.coverage!=='model-selection-window-only'||
      m.fullGeometryCertified!==false||![w?.start,w?.endExclusive,w?.selectedTotal].every(Number.isSafeInteger)||
      w.start<0||w.endExclusive<=w.start||w.endExclusive>w.selectedTotal||
      w.endExclusive-w.start>modelWindowLimit||m.selectionEndReached!==(w.endExclusive===w.selectedTotal)||
      !/^[0-9A-Fa-f]{64}$/u.test(m.sourceSha256After??'')||m.sourceSha256After!==m.sourceSha256Before||
      m.sourceSha256After!==m.copySha256After)
    fail('invalid_cad_window_receipt','Window data lacks accepted bounds, evidence, or source integrity.');
  const geometry=path.join(path.dirname(canonical),'geometry.jsonl');
  const geometryInfo=await fs.lstat(geometry);
  if(!geometryInfo.isFile() || geometryInfo.isSymbolicLink() || geometryInfo.size>50*1024**2 ||
      await fs.realpath(geometry)!==geometry)
    fail('invalid_cad_window_geometry','Geometry artifact must be a bounded ordinary file in the verified output directory.');
  return {mode:'model-selection-window', readOnly:true, ...w, selectionEndReached:m.selectionEndReached,
    fullGeometryCertified:false, sourceSha256:m.sourceSha256After,
    manifestPath:canonical, resumeManifestPath:m.selectionEndReached?null:canonical,
    geometryJsonlPath:geometry,
    limitations:'ModelSpace selection-order window, not spatial coverage. Selection end does not certify complete geometry, proxy expansion, or semantic coverage.'};
}
