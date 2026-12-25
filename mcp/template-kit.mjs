import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const TEMPLATE_KIT_SCHEMA = 'revit-auto.template-kit/1';

const dimsSchema = z.record(z.string().min(1).max(60), z.number().finite().positive());

const catalogEntrySchema = z.object({
  id: z.string().min(1).max(120),
  category: z.string().min(1).max(120),
  familyName: z.string().min(1).max(200),
  typeName: z.string().min(1).max(200),
  code: z.string().min(1).max(80).optional(),
  nominalMm: dimsSchema.optional(),
  envelopeMm: dimsSchema.optional(),
  hostRequirement: z.string().min(1).max(80).optional(),
  usable: z.boolean().optional(),
  notes: z.string().max(400).optional()
}).strict();

const templateKitManifestSchema = z.object({
  schema: z.literal(TEMPLATE_KIT_SCHEMA),
  name: z.string().min(1).max(160),
  version: z.string().min(1).max(60),
  revitYears: z.array(z.number().int().min(2023).max(2030)).min(1).optional(),
  templateSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  selectionPolicy: z.enum(['existing_first', 'existing_only', 'allow_create']).optional(),
  conventions: z.record(z.string(), z.unknown()).optional(),
  catalog: z.array(catalogEntrySchema).max(5000),
  checks: z.array(z.object({
    id: z.string().min(1).max(120),
    description: z.string().min(1).max(400),
    blocking: z.boolean().optional()
  }).strict()).max(200).optional(),
  limitations: z.array(z.string().min(1).max(400)).max(100).optional()
}).strict();

export const templateKitInputShape = {
  operation: z.enum(['load', 'validate', 'find', 'build_from_catalog']),
  kitPath: z.string().min(1).max(500).optional(),
  manifest: z.record(z.string(), z.unknown()).optional(),
  category: z.string().min(1).max(120).optional(),
  query: z.string().min(1).max(200).optional(),
  dimsMm: dimsSchema.optional(),
  toleranceMm: z.number().finite().min(0).max(50).optional(),
  policy: z.enum(['existing_first', 'existing_only', 'allow_create']).optional(),
  includeUnusable: z.boolean().optional(),
  name: z.string().min(1).max(160).optional(),
  version: z.string().min(1).max(60).optional(),
  entries: z.array(catalogEntrySchema).max(5000).optional(),
  outputPath: z.string().min(1).max(500).optional()
};

function loadManifest(parsed) {
  if (parsed.manifest) {
    const raw = JSON.stringify(parsed.manifest);
    const validated = templateKitManifestSchema.parse(parsed.manifest);
    return { manifest: validated, sha256: crypto.createHash('sha256').update(raw).digest('hex'), source: 'inline' };
  }
  if (!parsed.kitPath)
    throw Object.assign(new Error('Supply kitPath or inline manifest.'), { code: 'invalid_template_kit' });
  if (!path.isAbsolute(parsed.kitPath))
    throw Object.assign(new Error('kitPath must be an absolute path.'), { code: 'invalid_template_kit' });
  const raw = fs.readFileSync(parsed.kitPath, 'utf8');
  const json = JSON.parse(raw);
  const validated = templateKitManifestSchema.parse(json);
  return { manifest: validated, sha256: crypto.createHash('sha256').update(raw).digest('hex'), source: parsed.kitPath };
}

function dimsMatch(entryDims, targetDims, toleranceMm) {
  if (!entryDims) return { exact: false, maxDiffMm: Infinity };
  let maxDiff = 0;
  for (const [key, expected] of Object.entries(targetDims)) {
    const actual = entryDims[key];
    if (typeof actual !== 'number') return { exact: false, maxDiffMm: Infinity };
    const diff = Math.abs(actual - expected);
    if (diff > maxDiff) maxDiff = diff;
  }
  return { exact: maxDiff <= toleranceMm, maxDiffMm: maxDiff };
}

export function handleTemplateKit(args) {
  const parsed = z.strictObject(templateKitInputShape).parse(args);

  if (parsed.operation === 'build_from_catalog') {
    const manifest = templateKitManifestSchema.parse({
      schema: TEMPLATE_KIT_SCHEMA,
      name: parsed.name ?? 'Custom Revit Template Kit',
      version: parsed.version ?? '1.0.0',
      selectionPolicy: parsed.policy ?? 'existing_first',
      catalog: parsed.entries ?? []
    });
    const text = JSON.stringify(manifest, null, 2);
    const sha256 = crypto.createHash('sha256').update(text).digest('hex');
    if (parsed.outputPath) {
      if (!path.isAbsolute(parsed.outputPath))
        throw Object.assign(new Error('outputPath must be absolute.'), { code: 'invalid_template_kit' });
      fs.mkdirSync(path.dirname(parsed.outputPath), { recursive: true });
      const tmp = `${parsed.outputPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, text, 'utf8');
      fs.renameSync(tmp, parsed.outputPath);
    }
    return {
      hostResident: true,
      schema: TEMPLATE_KIT_SCHEMA,
      entryCount: manifest.catalog.length,
      sha256,
      outputPath: parsed.outputPath ?? null,
      manifest
    };
  }

  if (parsed.operation === 'validate') {
    try {
      const { manifest, sha256, source } = loadManifest(parsed);
      return {
        hostResident: true,
        valid: true,
        schema: manifest.schema,
        source,
        sha256,
        entryCount: manifest.catalog.length,
        usableCount: manifest.catalog.filter(e => e.usable !== false).length,
        checkCount: manifest.checks?.length ?? 0
      };
    } catch (err) {
      return {
        hostResident: true,
        valid: false,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  const { manifest, sha256, source } = loadManifest(parsed);

  if (parsed.operation === 'load') {
    const categories = [...new Set(manifest.catalog.map(e => e.category))].sort();
    return {
      hostResident: true,
      schema: manifest.schema,
      source,
      sha256,
      name: manifest.name,
      version: manifest.version,
      selectionPolicy: manifest.selectionPolicy ?? 'existing_first',
      categories,
      totalEntries: manifest.catalog.length,
      usableEntries: manifest.catalog.filter(e => e.usable !== false).length,
      checks: manifest.checks ?? [],
      limitations: manifest.limitations ?? []
    };
  }

  if (parsed.operation === 'find') {
    const tol = parsed.toleranceMm ?? 0.5;
    const policy = parsed.policy ?? manifest.selectionPolicy ?? 'existing_first';
    const q = parsed.query?.trim().toLowerCase() ?? null;
    const cat = parsed.category?.trim().toLowerCase() ?? null;

    let candidates = manifest.catalog.filter(e => parsed.includeUnusable || e.usable !== false);
    if (cat) candidates = candidates.filter(e => e.category.toLowerCase() === cat);
    if (q) {
      candidates = candidates.filter(e =>
        `${e.id} ${e.code ?? ''} ${e.familyName} ${e.typeName} ${e.notes ?? ''}`.toLowerCase().includes(q)
      );
    }

    const ranked = candidates.map(entry => {
      const dims = entry.nominalMm ?? entry.envelopeMm ?? null;
      const dimEval = parsed.dimsMm ? dimsMatch(dims, parsed.dimsMm, tol) : { exact: true, maxDiffMm: 0 };
      return { entry, exact: dimEval.exact, maxDiffMm: dimEval.maxDiffMm };
    });

    const filtered = policy === 'existing_only' && parsed.dimsMm
      ? ranked.filter(r => r.exact)
      : ranked.filter(r => !parsed.dimsMm || Number.isFinite(r.maxDiffMm));

    filtered.sort((a, b) => {
      if (a.exact !== b.exact) return a.exact ? -1 : 1;
      return a.maxDiffMm - b.maxDiffMm;
    });

    const matches = filtered.slice(0, 25).map(r => ({
      ...r.entry,
      exactDimensionMatch: r.exact,
      maxDimensionDiffMm: Number.isFinite(r.maxDiffMm) ? Math.round(r.maxDiffMm * 1000) / 1000 : null,
      dimensions: {
        nominalMm: r.entry.nominalMm ?? null,
        envelopeMm: r.entry.envelopeMm ?? null
      }
    }));

    return {
      hostResident: true,
      status: matches.length > 0 ? 'matched' : 'no_match',
      policy,
      toleranceMm: tol,
      matchCount: matches.length,
      canSuggestDuplicateType: policy === 'allow_create' && matches.length === 0,
      matches
    };
  }

  throw Object.assign(new Error(`Unsupported template kit operation '${parsed.operation}'.`), { code: 'invalid_template_kit' });
}
