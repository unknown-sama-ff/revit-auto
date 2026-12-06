import { familyLoadOperations } from './family-load.mjs';

const rules = {
  concreteBeam: [-2001320, /(?:rectangular.*concrete.*beam|concrete.*rectangular.*beam|矩形.*混凝土.*梁|混凝土.*矩形.*梁)/iu],
  concreteColumn: [-2001330, /(?:rectangular.*concrete.*column|concrete.*rectangular.*column|矩形.*混凝土.*柱|混凝土.*矩形.*柱)/iu],
  doubleDoor: [-2000023, /(?:double[ -]?(?:leaf|door)|双扇)/iu],
  isolatedFoundation: [-2001300, /(?:isolated[ -]?(?:foundation|footing)|pile[ -]?cap|独立基础|承台)/iu]
};

/** Match only native-approved catalog keys; never emit an arbitrary RFA path. */
export function planCadFamilyAutoload({ enabled = false, missing = [], catalog } = {}) {
  const needs = Array.from(new Set(missing));
  const missingResult = (reason) => ({ operations: [], unresolved: needs.map(kind => ({ kind, reason })) });
  if (!enabled) return missingResult('disabled');
  if (!Array.isArray(catalog?.assets) || typeof catalog.catalogSha256 !== 'string') return missingResult('unverified_library');

  const requests = new Map();
  const unresolved = [];
  for (const kind of needs) {
    const rule = Object.hasOwn(rules, kind) ? rules[kind] : undefined;
    const matches = rule ? catalog.assets.filter(asset => asset?.expectedCategoryId === rule[0] &&
      rule[1].test([asset.familyKey, asset.expectedFamilyName, asset.relativePath].filter(Boolean).join(' '))) : [];
    if (matches.length !== 1) {
      unresolved.push({ kind, reason: matches.length ? 'ambiguous_asset' : 'missing_asset' });
    } else {
      requests.set(matches[0].familyKey, { familyKey: matches[0].familyKey, conflictPolicy: 'reject', overwriteTypeParameters: false });
    }
  }
  if (!requests.size) return { operations: [], unresolved };
  try {
    return { operations: familyLoadOperations({ families: [...requests.values()] }, catalog.assets, catalog.catalogSha256), unresolved };
  } catch {
    return missingResult('invalid_library');
  }
}
