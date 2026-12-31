// Centralized MCP tool metadata (titles, honest readOnly/destructive hints, and deterministic sorting).
// Original implementation for revit-auto (Apache-2.0).

const ABBREVIATION_SUFFIX = /(?:^|[^A-Za-z])(?:e\.g|i\.e|etc|vs|approx)\.$/i;
const MAX_TITLE_LENGTH = 60;

/** Explicit human-readable titles for key workflows; others derive from the first description clause. */
export const TITLE_OVERRIDES = Object.freeze({
  'revit.context.get': 'Get Active Revit Context',
  'revit.bridge.health': 'Check Bridge Runtime Health',
  'revit.collision.check': 'Check Collisions & Clearance',
  'revit.cad.completeness_diff': 'Compare CAD Scope vs Model',
  'revit.cad.preflight': 'Run Read-Only CAD Preflight',
  'revit.cad.model_review': 'Review Concrete Model vs CAD',
  'revit.audit.run': 'Run Model Quality Audit',
  'revit.plan.create': 'Preview Model Write Plan',
  'revit.plan.confirm': 'Commit Approved Write Plan',
  'revit.plan.cancel': 'Cancel Pending Write Plan',
  'revit.plan.get': 'Get Write Plan Status',
  'revit.import.preview': 'Preview Table or CAD Import',
  'revit.import.commit': 'Commit Approved Import Plan',
  'revit.boq.extract': 'Extract BOQ Quantities',
  'revit.boq.export': 'Export BOQ Workbook',
  'revit.delivery.readiness': 'Evaluate Delivery Readiness',
  'revit.ifc.inspect': 'Inspect IFC STEP File',
  'revit.ifc.validate_ids': 'Validate IFC Against IDS',
  'revit.pdf.qa': 'Check Vector PDF Quality',
  'revit.toolsets': 'Manage Visible Tool Groups',
  'revit.describe_tool': 'Inspect Tool Input Schema',
  'revit.call_tool': 'Invoke Named Tool via Facade',
  'revit.target.list': 'List Local Revit Instances',
  'revit.target.switch': 'Switch Target Revit Instance',
  'revit.geometry.inspect': 'Inspect Relations & Solid Geometry',
  'revit.geometry.support_top_faces': 'Verify Native Horizontal Support Faces',
  'revit.gb.code_check': 'Check Chinese GB Building Codes',
  'revit.excel.table': 'Read/Write Excel Workbook (No COM)',
  'revit.model.snapshot_diff': 'Compare Model Snapshots & Trends',
});

/**
 * Exact destructiveHint overrides for non-read-only tools where the legacy `!readOnly` default
 * overstated risk (e.g. preview-only or metadata-only tools). Lifecycle write tools keep their
 * explicit destructiveHint=true contract expected by document-lifecycle tests.
 */
export const DESTRUCTIVE_OVERRIDES = Object.freeze({
  'revit.plan.create': false,
  'revit.plan.cancel': false,
  'revit.import.preview': false,
  'revit.modeling.kickoff.request': false,
  'revit.cad.preflight': false,
  'revit.cad.preflight_window': false,
  'revit.toolsets': false,
  'revit.target.switch': false,
  'revit.repair_memory': false,
  'revit.bcf.exchange': false,
  'revit.excel.table': false,
  'revit.model.snapshot_diff': false,
  'revit.workshared.relinquish': false,
});

/** Non-read-only tools that genuinely mutate, overwrite, delete, or commit persistent state. */
export const DESTRUCTIVE_ALLOWLIST = new Set([
  'revit.plan.confirm',
  'revit.import.commit',
  'revit.workflow.run',
  'revit.call_tool',
  'revit.export.families',
  'revit.lifecycle.prepare',
  'revit.lifecycle.save_once',
  'revit.lifecycle.post_exit_once',
  'revit.lifecycle.open_saved_copy_once',
  'revit.lifecycle.stop',
  'revit.lifecycle.checkpoint_prepare',
  'revit.lifecycle.checkpoint_save_once',
  'revit.lifecycle.checkpoint_preference_set',
]);

function firstClause(description) {
  const text = String(description ?? '').trim();
  if (!text) return '';
  const re = /[。！？!?]|\.(?=\s|$)/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    if (match[0] === '.') {
      const prefix = text.slice(0, match.index + 1);
      if (ABBREVIATION_SUFFIX.test(prefix)) continue;
    }
    return text.slice(0, match.index).trim();
  }
  return text;
}

function toTitleCase(logicalName) {
  return String(logicalName ?? '')
    .split(/[._-]+/)
    .filter(Boolean)
    .map(word => word[0].toUpperCase() + word.slice(1))
    .join(' ');
}

export function deriveToolTitle(logicalName, description) {
  if (Object.hasOwn(TITLE_OVERRIDES, logicalName)) return TITLE_OVERRIDES[logicalName];
  const clause = firstClause(description);
  if (!clause) return toTitleCase(logicalName);
  if (clause.length <= MAX_TITLE_LENGTH) return clause;
  const sliced = clause.slice(0, MAX_TITLE_LENGTH - 1);
  const wordEnd = sliced.lastIndexOf(' ');
  return (wordEnd > 24 ? sliced.slice(0, wordEnd) : sliced).trimEnd() + '…';
}

export function resolveToolAnnotations(logicalName, { readOnly = true, idempotent = readOnly, destructive } = {}) {
  const ro = Boolean(readOnly);
  let dest;
  if (ro) {
    if (destructive === true) {
      throw Object.assign(
        new Error(`Read-only tool "${logicalName}" cannot declare destructiveHint=true.`),
        { code: 'invalid_tool_annotations' },
      );
    }
    dest = false;
  } else if (destructive !== undefined) {
    dest = Boolean(destructive);
  } else if (Object.hasOwn(DESTRUCTIVE_OVERRIDES, logicalName)) {
    dest = DESTRUCTIVE_OVERRIDES[logicalName];
  } else if (DESTRUCTIVE_ALLOWLIST.has(logicalName)) {
    dest = true;
  } else {
    dest = true;
  }
  return {
    title: undefined,
    readOnlyHint: ro,
    destructiveHint: dest,
    idempotentHint: Boolean(idempotent),
    openWorldHint: false,
  };
}

export function buildToolAnnotations(logicalName, description, flags = {}) {
  const title = deriveToolTitle(logicalName, description);
  const hints = resolveToolAnnotations(logicalName, flags);
  return {
    title,
    annotations: {
      title,
      readOnlyHint: hints.readOnlyHint,
      destructiveHint: hints.destructiveHint,
      idempotentHint: hints.idempotentHint,
      openWorldHint: hints.openWorldHint,
    },
  };
}

/** Locale-independent codepoint comparator for deterministic `tools/list` ordering. */
export function compareToolNames(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sortToolsDeterministically(entries) {
  return [...entries].sort((a, b) => compareToolNames(a.exposedName ?? a.name, b.exposedName ?? b.name));
}
