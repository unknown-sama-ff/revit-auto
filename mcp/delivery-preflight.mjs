// Adapted from BhaveshY/revit-mcp-next ModelDeliveryWorkflow.cs
// (ParseRecipe, ValidateRecipePaths) and ModelDeliveryRecipeStore.ts
// (canonicalize and recipeHash), ab048d2b8b8b7eb85d1431501aa23512aed36e0d.
// Copyright (c) 2026 BhaveshY; MIT, see third_party/licenses/revit-mcp-next-MIT.txt.
import {createHash} from 'node:crypto';
import {lstat, open} from 'node:fs/promises';
import {resolve, win32 as win} from 'node:path';
import {fileURLToPath} from 'node:url';

const maxRecipeBytes = 64 * 1024;
const maxModels = 64;
const stagingName = '.revit-auto-delivery-staging';
function requireThat(ok, code) { if (!ok) throw new Error(code); }
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validLabel = value => typeof value === 'string' && value.length > 0 && value.length <= 80 &&
  value.trim() === value && !/[\x00-\x1f]/.test(value);
const samePath = (left, right) => left.toLowerCase() === right.toLowerCase();
function inside(directory, file) {
  const relative = win.relative(directory, file);
  return relative === '' || (!win.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..\\'));
}
function safeName(name, code) {
  requireThat(validLabel(name) && !/[<>:"/\\|?*]/.test(name) && !/[. ]$/.test(name) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name), code);
  return name;
}
function absoluteLocal(value, code) {
  requireThat(typeof value === 'string' && value.length <= 220 && /^[a-z]:\\/i.test(value), code);
  const components = value.slice(3).split('\\');
  if (components.at(-1) === '') components.pop();
  for (const component of components) safeName(component, code);
  return win.normalize(value);
}
function ensureUnique(rows, code) {
  requireThat(new Set(rows.map(value => value.toLowerCase())).size === rows.length, code);
}

function canonicalize(value, depth = 0) {
  requireThat(depth <= 24, 'RECIPE_TOO_DEEP');
  if (Array.isArray(value)) return value.map(child => canonicalize(child, depth + 1));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([, child]) => child !== undefined)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, child]) => [key, canonicalize(child, depth + 1)]));
}

export function preflightDeliveryRecipe(recipe) {
  requireThat(isObject(recipe) && validLabel(recipe.projectId) && validLabel(recipe.recipeVersion), 'INVALID_RECIPE');
  const root = absoluteLocal(recipe.destinationRoot, 'INVALID_DESTINATION_ROOT');
  const name = safeName(recipe.packageName, 'INVALID_PACKAGE_NAME');
  const id = safeName(recipe.deliveryId, 'INVALID_DELIVERY_ID');
  requireThat(!samePath(name, stagingName), 'RESERVED_PACKAGE_NAME');
  const packagePath = win.join(root, name);
  const stagingPath = win.join(root, stagingName, id);

  const models = recipe.sourceModels;
  requireThat(Array.isArray(models) && models.length > 0 && models.length <= maxModels, 'INVALID_SOURCE_MODELS');
  const sources = models.map(source => {
    requireThat(isObject(source) && validLabel(source.id), 'INVALID_MODEL_ID');
    const sourcePath = absoluteLocal(source.sourcePath, 'INVALID_SOURCE_PATH');
    const targetFileName = safeName(source.targetFileName, 'INVALID_TARGET_FILE_NAME');
    requireThat(win.extname(sourcePath).toLowerCase() === '.rvt', 'INVALID_SOURCE_PATH');
    requireThat(win.extname(targetFileName).toLowerCase() === '.rvt', 'INVALID_TARGET_FILE_NAME');
    requireThat(!samePath(sourcePath, win.join(packagePath, targetFileName)), 'SOURCE_OUTPUT_COLLISION');
    requireThat(!inside(packagePath, sourcePath) && !inside(stagingPath, sourcePath), 'SOURCE_INSIDE_OUTPUT');
    return {id: source.id, sourcePath, targetFileName};
  });
  ensureUnique(sources.map(source => source.id), 'DUPLICATE_MODEL_ID');
  ensureUnique(sources.map(source => source.sourcePath), 'DUPLICATE_SOURCE_PATH');
  ensureUnique(sources.map(source => source.targetFileName), 'DUPLICATE_TARGET_NAME');
  const modelIds = new Set(sources.map(source => source.id));
  requireThat(recipe.coordinates?.preserveLinkTransforms === true &&
    recipe.coordinates?.packagedLinkPathType === 'relative', 'INVALID_COORDINATE_POLICY');
  requireThat(Array.isArray(recipe.linkRules) && recipe.linkRules.length <= 256, 'INVALID_LINK_RULES');
  for (const rule of recipe.linkRules) {
    requireThat(isObject(rule) && ['repath','unload','remove','retain'].includes(rule.action), 'INVALID_LINK_ACTION');
    requireThat(modelIds.has(rule.sourceModelId), 'LINK_RULE_SOURCE_UNKNOWN');
    if (rule.action === 'repath') requireThat(modelIds.has(rule.targetModelId), 'LINK_RULE_TARGET_UNKNOWN');
  }
  requireThat(Array.isArray(recipe.exports) && recipe.exports.length <= 64, 'INVALID_EXPORTS');
  for (const request of recipe.exports) {
    requireThat(isObject(request) && ['ifc','dwg','nwc'].includes(request.format), 'INVALID_EXPORT_FORMAT');
    if (request.modelIds !== undefined) {
      requireThat(Array.isArray(request.modelIds) && request.modelIds.length <= maxModels &&
        request.modelIds.every(modelId => modelIds.has(modelId)), 'EXPORT_MODEL_UNKNOWN');
    }
  }
  const digest = createHash('sha256').update(JSON.stringify(canonicalize(recipe)), 'utf8').digest('hex');
  return {status:'recipe_preflight_passed', schemaVersion:1, recipeSha256:digest,
    sourceModelCount:sources.length, linkRuleCount:recipe.linkRules.length, exportCount:recipe.exports.length,
    modelFilesRead:false, fileSystemSafetyVerified:false, cleanupVerified:false, executionAuthorized:false};
}

async function readRecipe(path) {
  const input = await lstat(path);
  requireThat(input.isFile() && input.size <= maxRecipeBytes, 'INVALID_RECIPE_FILE');
  const handle = await open(path, 'r');
  try {
    const before = await handle.stat();
    requireThat(before.isFile() && before.size <= maxRecipeBytes, 'INVALID_RECIPE_FILE');
    const bytes = Buffer.alloc(before.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const result = await handle.read(bytes, size, bytes.length - size, size);
      if (!result.bytesRead) break;
      size += result.bytesRead;
    }
    const after = await handle.stat();
    requireThat(size === before.size && before.size === after.size &&
      before.mtimeMs === after.mtimeMs, 'RECIPE_FILE_CHANGED');
    try { return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes.subarray(0, size))); }
    catch { throw new Error('INVALID_RECIPE_JSON'); }
  } finally { await handle.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    requireThat(process.argv.length === 3, 'EXPECTED_ONE_RECIPE_FILE');
    const result = preflightDeliveryRecipe(await readRecipe(process.argv[2]));
    console.log(JSON.stringify(result));
  } catch (error) {
    const message = error?.message ?? '';
    console.log(JSON.stringify({status:'recipe_preflight_refused',
      code:/^[A-Z][A-Z_]+$/.test(message) ? message : 'RECIPE_FILE_UNREADABLE'}));
    process.exitCode = 2;
  }
}
