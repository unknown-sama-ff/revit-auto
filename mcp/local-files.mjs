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
  if (manifest?.status !== 'cad-preflight-complete-review-logs' || manifest.consoleExitCode !== 0 ||
      manifest.stallDetected || manifest.timedOut || manifest.skipGeometryJsonl || manifest.modelWindow) {
    throw incomplete(manifest?.stallReason || manifest?.status || 'unfinished run');
  }
  const artifact = manifest.artifacts?.['geometry.jsonl'];
  if (!byteCount || artifact?.bytes !== byteCount || typeof artifact.sha256 !== 'string' ||
      sha256 !== artifact.sha256.toLowerCase()) {
    throw incomplete('geometry size or SHA-256 mismatch');
  }
}

export async function readCadText(file, extension) {
  const resolved = await permittedPath(file, { includePackageRoot: true });
  if (path.extname(resolved).toLowerCase() !== extension) throw new Error(`Expected a ${extension} CAD extraction file.`);
  const handle = await fs.open(resolved, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('Input must be a regular local file.');
    const { size } = stat;
    if (size > MAX_INPUT_BYTES) throw new Error('Input is larger than the 20 MB import limit.');
    const buffer = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== size) throw new Error('The CAD extraction file changed while being read.');
    if (extension === '.jsonl') await verifyCadPreflightGeometry(resolved, buffer.subarray(0, offset));
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset));
  } finally {
    await handle.close();
  }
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
