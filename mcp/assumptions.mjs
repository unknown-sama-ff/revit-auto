// Standardized explicit assumption disclosure for revit-auto MCP replies.
// Emits hasAssumptions/assumptions only when at least one assumption was made.

export function createAssumption({ what, why, override, scope } = {}) {
  if (typeof what !== 'string' || !what.trim())
    throw Object.assign(new Error('Assumption requires a non-empty "what" description.'), { code: 'invalid_assumption' });
  if (typeof why !== 'string' || !why.trim())
    throw Object.assign(new Error('Assumption requires a non-empty "why" rationale.'), { code: 'invalid_assumption' });
  if (typeof override !== 'string' || !override.trim())
    throw Object.assign(new Error('Assumption requires a non-empty "override" parameter or action hint.'), { code: 'invalid_assumption' });
  return {
    flag: 'ASSUMPTION',
    what: what.trim(),
    why: why.trim(),
    override: override.trim(),
    ...(typeof scope === 'string' && scope.trim() ? { scope: scope.trim() } : {})
  };
}

export function attachAssumptions(payload, assumptions = []) {
  const valid = Array.isArray(assumptions)
    ? assumptions.filter(Boolean).map(a => (a.flag === 'ASSUMPTION' ? a : createAssumption(a)))
    : [];
  if (valid.length === 0) return payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { result: payload, hasAssumptions: true, assumptions: valid };
  }
  return {
    ...payload,
    hasAssumptions: true,
    assumptions: valid
  };
}
