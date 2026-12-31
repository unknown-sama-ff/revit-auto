// Opt-in experimental tool gate (default off, case-insensitive blocklist, strict allowlist).
// Original implementation for revit-auto (Apache-2.0).

export const EXPERIMENTAL_ENV = 'REVIT_AUTO_EXPERIMENTAL';
export const EXPERIMENTAL_TITLE_PREFIX = '[实验性] ';
export const EXPERIMENTAL_DESCRIPTION_PREFIX =
  '【实验性：尚未在 Revit 实机完整验收，需设置 REVIT_AUTO_EXPERIMENTAL=1 后启用】';
export const EXPERIMENTAL_META_KEY = 'revit-auto/experimental';

/**
 * Logical tool names quarantined behind REVIT_AUTO_EXPERIMENTAL=1.
 * Promote a tool back to the stable surface only after verified live-Revit acceptance.
 * Add names using dot notation (e.g. 'revit.example.beta').
 */
export const EXPERIMENTAL_TOOL_NAMES = Object.freeze(["revit.diagnostic.wall_end_topology"]);

function canonical(name) {
  return String(name ?? '').trim().toLowerCase().replaceAll('.', '_');
}

const experimentalCanonicalSet = new Set(EXPERIMENTAL_TOOL_NAMES.map(canonical));

export function isExperimentalEnabled(env = process.env) {
  return env?.[EXPERIMENTAL_ENV] === '1';
}

export function isExperimentalTool(name, experimentalList = experimentalCanonicalSet) {
  const set = experimentalList instanceof Set
    ? experimentalList
    : new Set([...experimentalList].map(canonical));
  return set.has(canonical(name));
}

/**
 * Returns true when a tool call must be refused before reaching the bridge or dispatcher.
 * Matching is intentionally case-insensitive and dot/underscore-insensitive so aliases
 * or casing variants cannot bypass the gate.
 */
export function isExperimentalToolBlocked(name, env = process.env, experimentalList = experimentalCanonicalSet) {
  if (isExperimentalEnabled(env)) return false;
  return isExperimentalTool(name, experimentalList);
}

export function assertNoExperimentalOverlap(stableNames, experimentalNames = EXPERIMENTAL_TOOL_NAMES) {
  const stableSet = new Set([...stableNames].map(canonical));
  const overlaps = [...experimentalNames].filter(n => stableSet.has(canonical(n)));
  if (overlaps.length > 0) {
    throw Object.assign(
      new Error(`Experimental tools overlap with stable tools: ${overlaps.join(', ')}`),
      { code: 'experimental_tool_overlap' },
    );
  }
}

export function decorateExperimentalConfig(config) {
  const baseTitle = String(config?.title ?? '');
  const title = baseTitle.startsWith(EXPERIMENTAL_TITLE_PREFIX)
    ? baseTitle
    : `${EXPERIMENTAL_TITLE_PREFIX}${baseTitle}`;
  const baseDescription = String(config?.description ?? '');
  const description = baseDescription.startsWith(EXPERIMENTAL_DESCRIPTION_PREFIX)
    ? baseDescription
    : `${EXPERIMENTAL_DESCRIPTION_PREFIX} ${baseDescription}`;
  return {
    ...config,
    title,
    description,
    annotations: {
      ...(config?.annotations ?? {}),
      title,
    },
    _meta: {
      ...(config?._meta ?? {}),
      [EXPERIMENTAL_META_KEY]: true,
    },
  };
}
