import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const ROOT = path.resolve(import.meta.dirname, '..');
const EXPORT_ROOT = path.join(ROOT, 'exports');
const MAX_INPUT_BYTES = 20 * 1024 * 1024;
const NONLOCAL = /^(?:[\\/]{2}|https?:|file:)/i;
const DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i;

export function within(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

export async function permittedPath(file, { includePackageRoot = false } = {}) {
  if (typeof file !== 'string' || !file || NONLOCAL.test(file)) {
    throw new Error('Imports require a local filesystem path; network shares and URLs are not accepted.');
  }
  const roots = (process.env.REVIT_AI_IMPORT_ROOTS || ROOT).split(path.delimiter).filter(Boolean);
  if (includePackageRoot && !roots.includes(ROOT)) roots.push(ROOT);
  if (roots.some(root => NONLOCAL.test(root))) throw new Error('Configured import roots must be local directories.');
  const resolved = await fs.realpath(path.resolve(file));
  const allowed = await Promise.all(roots.map(root => fs.realpath(root)));
  if (NONLOCAL.test(resolved) || (process.platform === 'win32' && resolved.slice(path.parse(resolved).root.length).includes(':'))
    || !allowed.some(root => within(root, resolved))) {
    throw new Error('Input file is outside the configured import roots. Place it in the workspace or configure REVIT_AI_IMPORT_ROOTS.');
  }
  if (resolved.toLowerCase().includes(`${path.sep}runtime${path.sep}`)) {
    throw new Error('Bridge runtime and authentication files cannot be imported.');
  }
  const stat = await fs.stat(resolved);
  if (!stat.isFile()) throw new Error('Input must be a regular local file.');
  if (stat.size > MAX_INPUT_BYTES) throw new Error('Input is larger than the 20 MB import limit.');
  return resolved;
}

// A watchdog stop can leave valid, newline-terminated JSONL. Bind native
// preflight output to its completed run before treating it as a drawing.
export async function verifyCadPreflightGeometry(file, bytes) {
  return verifyCadPreflightDigest(file, bytes.length, createHash('sha256').update(bytes).digest('hex'));
}

// Both discovery and the final byte read have to reject partial geometry.
// In particular a failed console job may exit with code zero.
export function cadPreflightIssue(m) {
  return manifestIssue(m, false);
}

const validHandle = h => typeof h==='string' && /^[0-9A-Fa-f]+$/u.test(h);

function manifestIssue(m, reviewTail) {
  if (!m || m.failure || m.integrityFailure || m.cleanupFailure || m.stallDetected || m.timedOut ||
      m.skipGeometryJsonl || m.modelWindow || (!reviewTail && m.fullGeometryCertified === false) ||
      m.coverage === 'model-selection-window-only' || m.consoleExitCode !== 0)
    return 'cad_preflight_incomplete';
  const singleComplete = !reviewTail && m.status === 'cad-preflight-complete-review-logs';
  // Existing bundles can claim completion before the last handle was validated.
  // A blank terminal handle is never eligible for cache or geometry reads.
  const complete = m.status === 'cad-preflight-sharded-complete-review-logs' &&
    m.fullGeometryCertified === true && m.coverage === 'model-selection-sharded-complete';
  const limited = reviewTail && m.status === 'cad-preflight-sharded-review-only' &&
    m.fullGeometryCertified === false && m.coverage === 'model-selection-unreadable-tail';
  const sharded = (complete || limited) && m.sharded === true && m.selectionEndReached === true &&
    Array.isArray(m.parts) && m.parts.length >= 1 && m.parts.every((p,i)=>
      reviewTail && i===m.parts.length-1 ? p?.lastHandle==='' : validHandle(p?.lastHandle));
  if (!singleComplete && !sharded)
    return 'cad_preflight_incomplete';
  const hashes = [m.sourceSha256Before,m.sourceSha256After,m.copySha256After]
    .filter(x => x != null).map(x => String(x).toLowerCase());
  if (new Set(hashes).size > 1 || hashes.some(hash => !/^[a-f0-9]{64}$/u.test(hash))) return 'cad_source_changed';
  return null;
}

// Stream consumers bind the exact bytes already read, without a second read.
export async function verifyCadPreflightDigest(file, byteCount, sha256) {
  const dir = path.dirname(file);
  if (path.basename(file).toLowerCase() !== 'geometry.jsonl' ||
      !/^cad-preflight-[a-f0-9]{32}$/i.test(path.basename(dir))) return;
  const incomplete = reason => Object.assign(
    new Error(`Incomplete CAD preflight geometry (${reason}). Check the run manifest before modeling.`),
    { code: 'cad_geometry_incomplete' });
  const receipt = path.join(dir, 'manifest.json');
  let manifest;
  try {
    const info = await fs.lstat(receipt);
    if (!info.isFile() || info.size > 1024 * 1024) throw new Error();
    manifest = JSON.parse((await fs.readFile(receipt, 'utf8')).replace(/^\uFEFF/u, ''));
  } catch {
    throw incomplete('missing or invalid manifest');
  }
  const issue = cadPreflightIssue(manifest);
  if (issue) throw incomplete(manifest?.stallReason || issue);
  const artifact = manifest.artifacts?.['geometry.jsonl'];
  if (!byteCount || artifact?.bytes !== byteCount || typeof artifact.sha256 !== 'string' ||
      sha256 !== artifact.sha256.toLowerCase()) {
    throw incomplete('geometry size or SHA-256 mismatch');
  }
  return manifest;
}

async function readCadBytes(file, extension, allowLocalFs = false) {
  const {resolved,bytes,sha256} = await readBoundedPlainFile(file, MAX_INPUT_BYTES, allowLocalFs, extension);
  const manifest = extension === '.jsonl' ? await verifyCadPreflightDigest(resolved,bytes.length,sha256) : null;
  return {bytes,sha256,manifest};
}

export function visitCadGeometryRows(bytes, visit) {
  const fail = message => { throw Object.assign(new Error(message),{code:'cad_geometry_incomplete'}); };
  let raw;
  try { raw = new TextDecoder('utf-8', {fatal:true}).decode(bytes); }
  catch { fail('Invalid UTF-8 CAD geometry file.'); }
  let count = 0;
  for (const [index,line] of raw.split('\n').entries()) {
    const text = line.trim();
    if (!text) continue;
    let row;
    try { row = JSON.parse(text); } catch { /* never echo private drawing text */ }
    if (!row || typeof row !== 'object' || Array.isArray(row)) fail('Invalid CAD geometry record (line ' + (index+1) + ').');
    visit(row,text);
    count++;
  }
  return count;
}

export async function readCadText(file, extension) {
  const {bytes} = await readCadBytes(file, extension);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

// Decode once and validate the entire input before any consumer uses it. The
// byte hash binds the receipt, while a BOM/line-ending change need not cause
// the same geometry to be counted twice.
export async function readCadGeometry(file, {allowLocalFs = false, expected = null} = {}) {
  const {bytes, sha256, manifest} = await readCadBytes(file, '.jsonl', allowLocalFs);
  const incomplete = message => Object.assign(new Error(message), {code:'cad_geometry_incomplete'});
  const sourceSha256 = manifest?.sourceSha256After?.toLowerCase();
  if ((expected?.geometrySha256 && expected.geometrySha256 !== sha256) ||
      (expected?.native && (!sourceSha256 || sourceSha256 !== expected.sourceSha256 ||
        manifest.sourceSha256Before?.toLowerCase() !== sourceSha256 ||
        (expected.requireCopy && manifest.copySha256After?.toLowerCase() !== sourceSha256)))) {
    throw incomplete('CAD preflight evidence changed after lookup.');
  }
  const records = [];
  const digest = createHash('sha256');
  visitCadGeometryRows(bytes,(record,line) => {
    records.push(record);
    digest.update(line).update('\n');
  });
  if (!records.length) throw incomplete('Empty CAD geometry file.');
  return { records, geometryDigest:digest.digest('hex'), geometrySha256: sha256, sourceSha256 };
}

async function readBoundedPlainFile(file, maxBytes, allowLocalFs, extension = null) {
  if (!extension && (await fs.lstat(file)).isSymbolicLink())
    throw Object.assign(new Error('Linked CAD bundle file.'),{code:'cad_geometry_incomplete'});
  const resolved = allowLocalFs ? await fs.realpath(file) : await permittedPath(file, { includePackageRoot: true });
  if (extension && path.extname(resolved).toLowerCase() !== extension) throw new Error('Expected a ' + extension + ' CAD extraction file.');
  const stat = await fs.lstat(resolved);
  if (!stat.isFile() || stat.isSymbolicLink()) throw Object.assign(new Error('Expected an ordinary local file.'), { code: 'cad_geometry_incomplete' });
  if (stat.size > maxBytes) throw Object.assign(new Error('Input exceeds the CAD size budget (20 MB import limit or smaller).'), { code: 'cad_geometry_incomplete' });
  if (!extension && !stat.size) throw Object.assign(new Error('Empty CAD bundle file.'), {code:'cad_geometry_incomplete'});
  const handle = await fs.open(resolved, 'r');
  try {
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw Object.assign(new Error('File changed while being read.'), { code: 'cad_geometry_incomplete' });
    const bytes = buffer.subarray(0, offset);
    return { resolved, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  } finally {
    await handle.close();
  }
}

export function computeShardedGeometryDigest(parts) {
  const hash = createHash('sha256');
  for (const part of parts) {
    hash.update(`${part.index}:${String(part.geometrySha256).toLowerCase()}:${part.geometryJsonlCount}\n`);
  }
  return hash.digest('hex');
}

// Verify every contiguous volume in a sharded preflight bundle (source hashes,
// boundary handles, preflight summary counts, per-part SHA-256 and exact JSONL
// line counts) before exposing combined geometry to any downstream consumer.
export function readCadShardedGeometry(manifestPath, options) {
  return verifyShardedBundle(manifestPath,options,false);
}

// Summary only. No geometry, model input or complete manifest is exposed.
export function reviewCadUnreadableTail(manifestPath, options) {
  return verifyShardedBundle(manifestPath,options,true);
}

async function verifyShardedBundle(manifestPath, { allowLocalFs = false, expected = null } = {}, reviewTail) {
  const incomplete = message => Object.assign(new Error(message), { code: 'cad_geometry_incomplete' });
  if (path.basename(manifestPath).toLowerCase() !== 'manifest.json') {
    throw incomplete('Sharded CAD preflight requires a manifest.json path.');
  }
  const { resolved: resolvedManifest, bytes: mBytes } = await readBoundedPlainFile(manifestPath, 1024 * 1024, allowLocalFs);
  const bundleDir = path.dirname(resolvedManifest);
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(mBytes).replace(/^\uFEFF/u, ''));
  } catch {
    throw incomplete('Invalid sharded CAD preflight manifest JSON.');
  }
  const issue = manifestIssue(manifest,reviewTail);
  if (issue || manifest.sharded !== true || (!reviewTail && manifest.status !== 'cad-preflight-sharded-complete-review-logs')) {
    throw incomplete(`Incomplete sharded CAD preflight manifest (${issue ?? manifest?.status ?? 'unknown'}).`);
  }
  const sourceSha256 = String(manifest.sourceSha256After ?? '').toLowerCase();
  const sourceBefore = String(manifest.sourceSha256Before ?? '').toLowerCase();
  const copyAfter = String(manifest.copySha256After ?? '').toLowerCase();
  const exeSha = String(manifest.executableSha256 ?? '').toLowerCase();
  const lispSha = String(manifest.lispSha256 ?? '').toLowerCase();
  if (!/^[a-f0-9]{64}$/u.test(sourceSha256) || sourceBefore !== sourceSha256 || copyAfter !== sourceSha256 ||
      !/^[a-f0-9]{64}$/u.test(exeSha) || !/^[a-f0-9]{64}$/u.test(lispSha)) {
    throw incomplete('Sharded CAD preflight lacks intact source or extractor digests.');
  }
  if (expected?.sourceSha256 && expected.sourceSha256 !== sourceSha256) {
    throw incomplete('Sharded CAD preflight source digest changed after lookup.');
  }
  const parts = manifest.parts;
  if (!Array.isArray(parts) || parts.length < 1 || parts.length > 128 || manifest.partCount !== parts.length ||
      !Number.isSafeInteger(manifest.selectedTotal) || manifest.selectedTotal <= 0) {
    throw incomplete('Sharded CAD preflight part list or selectedTotal is invalid.');
  }

  // The merge summary is an independent input to units, coordinates and
  // coverage. Bind it to the same bundle rather than trusting a stored path.
  const meta = manifest.artifacts?.['preflight.json'];
  const merged = await readBoundedPlainFile(path.join(bundleDir,'preflight.json'),MAX_INPUT_BYTES,allowLocalFs)
    .catch(()=>{throw incomplete('Missing or unreadable merged preflight.');});
  if (merged.bytes.length !== meta?.bytes || merged.sha256 !== String(meta?.sha256).toLowerCase())
    throw incomplete('Merged CAD preflight digest or size mismatch.');
  let summary;
  try { summary = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(merged.bytes)); }
  catch { throw incomplete('Invalid merged CAD preflight.'); }
  if (summary?.status !== 'cad-preflight-readonly' || summary.readOnlyRequested !== true || summary.saveRequested !== false ||
      summary.dbmodBefore !== 0 || summary.dbmodAfter !== 0 || summary.sharded !== true ||
      summary.partCount !== parts.length || summary.geometryJsonlCount !== manifest.totalGeometryRows ||
      summary.modelSpaceEntityCount !== manifest.selectedTotal || summary.modelWindow)
    throw incomplete('Unsafe or inconsistent merged CAD preflight.');
  const records = [];
  const digestHash = createHash('sha256');
  let expectedStart = 0;
  let expectedPrevHandle = '';
  let sumModelEntities = 0;
  let sumRawRows = 0;
  let unreadable = 0;
  let proxies = 0;
  let deduplicatedXrefRows = 0;
  const seenXrefs = new Set();

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || typeof part !== 'object' || part.index !== i || typeof part.runDir !== 'string' || !part.runDir ||
        path.isAbsolute(part.runDir) || part.runDir.includes('..')) {
      throw incomplete(`Invalid sharded part metadata at index ${i}.`);
    }
    const partDir = path.resolve(bundleDir, part.runDir);
    if (!within(bundleDir, partDir) || partDir === bundleDir) {
      throw incomplete(`Sharded part directory escapes bundle root at index ${i}.`);
    }
    const partDirStat = await fs.lstat(partDir).catch(() => null);
    if (!partDirStat?.isDirectory() || partDirStat.isSymbolicLink()) {
      throw incomplete(`Sharded part directory is missing or linked at index ${i}.`);
    }
    const canonicalPartDir = await fs.realpath(partDir);
    if (!within(bundleDir, canonicalPartDir)) {
      throw incomplete(`Sharded part directory resolves outside bundle root at index ${i}.`);
    }

    // 1. Verify part manifest.json
    const partManifestFile = path.join(canonicalPartDir, 'manifest.json');
    const pmRead = await readBoundedPlainFile(partManifestFile, 1024 * 1024, allowLocalFs);
    if (typeof part.manifestSha256 !== 'string' || pmRead.sha256 !== part.manifestSha256.toLowerCase()) {
      throw incomplete(`Part ${i} manifest SHA-256 mismatch.`);
    }
    let pm;
    try {
      pm = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(pmRead.bytes).replace(/^\uFEFF/u, ''));
    } catch {
      throw incomplete(`Part ${i} manifest JSON is invalid.`);
    }
    if (pm.status !== 'cad-preflight-window-review-logs' || pm.consoleExitCode !== 0 ||
        pm.failure || pm.integrityFailure || pm.cleanupFailure || pm.stallDetected || pm.timedOut ||
        pm.skipGeometryJsonl || pm.coverage !== 'model-selection-window-only' || pm.fullGeometryCertified !== false) {
      throw incomplete(`Part ${i} window manifest is not an accepted window receipt.`);
    }
    if (String(pm.sourceSha256Before ?? '').toLowerCase() !== sourceSha256 ||
        String(pm.sourceSha256After ?? '').toLowerCase() !== sourceSha256 ||
        String(pm.copySha256After ?? '').toLowerCase() !== sourceSha256 ||
        String(pm.executableSha256 ?? '').toLowerCase() !== exeSha ||
        String(pm.lispSha256 ?? '').toLowerCase() !== lispSha) {
      throw incomplete(`Part ${i} source or extractor digest differs from bundle.`);
    }
    const w = pm.modelWindow;
    if (!w || w.start !== expectedStart || !Number.isSafeInteger(w.endExclusive) || w.endExclusive <= w.start ||
        w.endExclusive > manifest.selectedTotal || w.selectedTotal !== manifest.selectedTotal ||
        String(w.previousHandle ?? '') !== expectedPrevHandle ||
        part.start !== w.start || part.endExclusive !== w.endExclusive ||
        part.selectedTotal !== w.selectedTotal || part.previousHandle !== expectedPrevHandle ||
        part.lastHandle !== w.lastHandle) {
      throw incomplete(`Part ${i} window bounds or boundary handle continuity check failed.`);
    }
    if (pm.selectionEndReached !== (w.endExclusive === manifest.selectedTotal)) {
      throw incomplete(`Part ${i} selectionEndReached disagrees with bounds.`);
    }

    // 2. Verify part preflight.json
    const partPreflightFile = path.join(canonicalPartDir, 'preflight.json');
    const pfRead = await readBoundedPlainFile(partPreflightFile, MAX_INPUT_BYTES, allowLocalFs);
    const pfArtifact = pm.artifacts?.['preflight.json'];
    if (typeof part.preflightSha256 !== 'string' || pfRead.sha256 !== part.preflightSha256.toLowerCase() ||
        pfRead.bytes.length !== part.preflightBytes ||
        !pfArtifact || pfArtifact.bytes !== pfRead.bytes.length ||
        String(pfArtifact.sha256 ?? '').toLowerCase() !== pfRead.sha256) {
      throw incomplete(`Part ${i} preflight.json size or SHA-256 mismatch.`);
    }
    let pf;
    try {
      pf = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(pfRead.bytes).replace(/^\uFEFF/u, ''));
    } catch {
      throw incomplete(`Part ${i} preflight.json is invalid.`);
    }
    const expectedCount = w.endExclusive - w.start;
    if (pf.schemaVersion !== 1 || pf.status !== 'cad-preflight-readonly' ||
        pf.readOnlyRequested !== true || pf.saveRequested !== false || pf.insunits !== summary.insunits ||
        String(pf.modelWindow?.previousHandle ?? '') !== expectedPrevHandle ||
        pf.dbmodBefore !== 0 || pf.dbmodAfter !== 0 ||
        pf.modelSpaceEntityCount !== expectedCount || part.modelSpaceEntityCount !== expectedCount ||
        !Number.isSafeInteger(pf.geometryJsonlCount) || pf.geometryJsonlCount < 0 ||
        pf.geometryJsonlCount !== part.geometryJsonlCount ||
        pf.modelWindow?.start !== w.start || pf.modelWindow?.endExclusive !== w.endExclusive ||
        pf.modelWindow?.selectedTotal !== w.selectedTotal || pf.modelWindow?.lastHandle !== w.lastHandle) {
      throw incomplete(`Part ${i} preflight.json summary counts or window metadata mismatch.`);
    }

    if (reviewTail) {
      const missing = pf.countsByType?.UNREADABLE_ENTITY ?? 0;
      const proxy = pf.countsByType?.ACAD_PROXY_ENTITY ?? 0;
      if (![missing,proxy].every(n=>Number.isSafeInteger(n) && n>=0) || missing+proxy>expectedCount ||
          (i===parts.length-1 && missing===0))
        throw incomplete('The blank terminal handle is not supported by an unreadable entity in the final window.');
      unreadable += missing;
      proxies += proxy;
    }

    // 3. Verify part geometry.jsonl (<= 20 MB, SHA-256, UTF-8, valid JSON objects, exact row count)
    const partGeomFile = path.join(canonicalPartDir, 'geometry.jsonl');
    const gmRead = await readBoundedPlainFile(partGeomFile, MAX_INPUT_BYTES, allowLocalFs);
    const gmArtifact = pm.artifacts?.['geometry.jsonl'];
    if (typeof part.geometrySha256 !== 'string' || gmRead.sha256 !== part.geometrySha256.toLowerCase() ||
        gmRead.bytes.length !== part.geometryBytes ||
        !gmArtifact || gmArtifact.bytes !== gmRead.bytes.length ||
        String(gmArtifact.sha256 ?? '').toLowerCase() !== gmRead.sha256) {
      throw incomplete(`Part ${i} geometry.jsonl size or SHA-256 mismatch.`);
    }
    const partRows = visitCadGeometryRows(gmRead.bytes,(item,trimmed) => {
      if (item.t === 'XREF') {
        const xrefKey = `${item.blockName ?? ''}|${item.xrefPath ?? ''}|${item.flags ?? ''}`;
        if (seenXrefs.has(xrefKey)) {
          deduplicatedXrefRows++;
          return;
        }
        seenXrefs.add(xrefKey);
      }
      if (!reviewTail) records.push(item);
      digestHash.update(trimmed);
      digestHash.update('\n');
    });
    if (partRows !== pf.geometryJsonlCount) {
      throw incomplete(`Part ${i} geometry.jsonl row count (${partRows}) does not match preflight summary (${pf.geometryJsonlCount}).`);
    }
    sumModelEntities += expectedCount;
    sumRawRows += partRows;
    expectedStart = w.endExclusive;
    expectedPrevHandle = w.lastHandle;
  }

  if (expectedStart !== manifest.selectedTotal || sumModelEntities !== manifest.selectedTotal) {
    throw incomplete(`Sharded CAD preflight did not cover all model entities (${sumModelEntities}/${manifest.selectedTotal}).`);
  }
  if (manifest.totalGeometryRows !== sumRawRows ||
      (manifest.totalModelSpaceEntityCount != null && manifest.totalModelSpaceEntityCount !== sumModelEntities) ||
      (manifest.deduplicatedXrefRows != null && manifest.deduplicatedXrefRows !== deduplicatedXrefRows)) {
    throw incomplete('Sharded CAD preflight aggregate totals disagree with verified parts.');
  }
  const compositeSha = computeShardedGeometryDigest(parts);
  if (typeof manifest.geometryPartsDigest !== 'string' || manifest.geometryPartsDigest.toLowerCase() !== compositeSha) {
    throw incomplete('Sharded CAD preflight composite digest mismatch.');
  }
  if (expected?.geometrySha256 && expected.geometrySha256 !== compositeSha) {
    throw incomplete('Sharded CAD preflight composite digest changed after lookup.');
  }
  if (reviewTail) {
    if (unreadable!==summary.countsByType?.UNREADABLE_ENTITY || proxies!==(summary.countsByType?.ACAD_PROXY_ENTITY??0))
      throw incomplete('Merged unreadable or proxy entity counts differ from the verified parts.');
    return { reviewOnly:true, fullGeometryCertified:false, reason:'unreadable_terminal_handle',
      partCount:parts.length, sourceSha256, selectedTotal:sumModelEntities, unreadable, proxies,
      paperSpaceEntityCount:summary.paperSpaceEntityCount, totalGeometryRows:sumRawRows,
      readableGeometryDigest:digestHash.digest('hex') };
  }
  if (!records.length) throw incomplete('Empty sharded CAD geometry set.');

  return {
    records,
    geometryDigest: digestHash.digest('hex'),
    geometrySha256: compositeSha,
    sourceSha256,
    partCount: parts.length,
    totalGeometryRows: sumRawRows,
    deduplicatedXrefRows,
    selectedTotal: manifest.selectedTotal,
    preflightData: summary,
    manifest
  };
}

export async function readCadGeometrySource(file, options = {}) {
  if (typeof file === 'string' && path.basename(file).toLowerCase() === 'manifest.json') {
    return readCadShardedGeometry(file, options);
  }
  return readCadGeometry(file, options);
}

function invalidOutput(message) {
  return Object.assign(new Error(message), { code: 'invalid_artifact_output' });
}

function exportPath(raw) {
  if (typeof raw !== 'string' || !raw || NONLOCAL.test(raw)) {
    throw invalidOutput('Artifacts require a local path within the package exports directory.');
  }
  const withoutDrive = raw.replace(/^[A-Za-z]:[\\/]/u, '');
  for (const part of withoutDrive.split(/[\\/]/u).filter(Boolean)) {
    if (/[<>:"|?*\u0000-\u001f]|[. ]$/u.test(part) || DEVICE.test(part)) {
      throw invalidOutput('Artifact paths contain an unsafe Windows path segment.');
    }
  }
  const resolved = path.resolve(ROOT, raw);
  if (!within(EXPORT_ROOT, resolved)) throw invalidOutput('Artifacts must stay inside the package exports directory.');
  return resolved;
}

async function ensurePlainDirectory(directory) {
  const { root } = path.parse(directory);
  let current = root;
  for (const segment of path.relative(root, directory).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    let info;
    try {
      info = await fs.lstat(current);
    } catch (error) {
      if (error.code !== 'ENOENT' || !within(EXPORT_ROOT, current)) throw error;
      try { await fs.mkdir(current); }
      catch (createError) { if (createError.code !== 'EEXIST') throw createError; }
      info = await fs.lstat(current);
    }
    if (!info.isDirectory() || info.isSymbolicLink()) throw invalidOutput('Artifact directories must be ordinary directories without links or junctions.');
  }
  const canonical = await fs.realpath(directory);
  if (path.relative(directory, canonical) !== '') throw invalidOutput('Artifact directory changed or resolves through a filesystem alias.');
}

export async function newDeliveryDirectory(rawDirectory) {
  const directory = exportPath(rawDirectory);
  await ensurePlainDirectory(directory);
  return fs.mkdtemp(path.join(directory, 'delivery-'));
}

export async function prepareArtifactPath(rawPath, extension) {
  const file = exportPath(rawPath);
  if (path.extname(file).toLowerCase() !== extension) throw invalidOutput(`Artifact filename must end with ${extension}.`);
  await ensurePlainDirectory(path.dirname(file));
  return file;
}

export async function writeNewArtifact(rawPath, content, extension) {
  const file = await prepareArtifactPath(rawPath, extension);
  try {
    await fs.writeFile(file, content, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') throw invalidOutput('Artifact already exists. Choose a new filename.');
    throw error;
  }
  return file;
}

export function spreadsheetCsvCell(value) {
  let text = value == null ? '' : String(value);
  const signedNumber = /^[+-](?:\d+(?:[.,]\d+)?|[.,]\d+)(?:e[+-]?\d+)?$/iu;
  if (/^[\t\r\n]/u.test(text) || (/^\s*[=+@＝＋＠－-]/u.test(text) && !signedNumber.test(text))) text = "'" + text;
  return /[",\r\n]/u.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}
