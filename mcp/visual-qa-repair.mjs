import fs from 'node:fs/promises';
import path from 'node:path';
import { validateOperations } from './workflows.mjs';
import { newDeliveryDirectory } from './local-files.mjs';

export {inspectVisualQaRegion} from './view-region-inspect.mjs';
export const VISUAL_QA_CHECKLIST = [
  { id: 'floating_elements', label: '检查是否存在浮空柱、悬空梁、未落底墙或标高错层' },
  { id: 'wall_column_joins', label: '检查柱/梁与填充墙、楼板与非承重墙交接处是否存在几何重叠或未扣减' },
  { id: 'openings_and_envelope', label: '检查门窗洞口是否穿墙/错位、屋顶与女儿墙压顶是否封闭完整' },
  { id: 'mep_and_analytical', label: '检查机电未连接端口、系统平衡告警及结构分析节点悬空端点' },
  { id: 'annotation_legibility', label: '检查平面/立面/剖面图文字标注、标高轴号是否存在重叠或被裁切' }
];

/**
 * Collect a read-only Visual QA evidence bundle under `exports/`:
 * exports PNG snapshots of selected views + runs native geometry/analytical/MEP audits
 * and writes `visual-qa-manifest.json` for multimodal VLM inspection.
 */
export async function collectVisualQaBundle({
  callRevit,
  documentIdentity,
  expectedRevision,
  viewIds = [],
  outputDirectory,
  includeAnalyticalAudit = true,
  includeMepBalance = true,
  pixelSize = 1600
}, signal) {
  if (!Array.isArray(viewIds) || viewIds.length === 0 || viewIds.length > 16) {
    throw new Error('collectVisualQaBundle requires 1..16 explicit viewIds.');
  }
  const safeDir = await newDeliveryDirectory(outputDirectory);
  await fs.mkdir(safeDir, { recursive: true });

  const exportedViews = await callRevit('revit.view.export_images', {
    documentIdentity,
    expectedRevision,
    viewIds,
    pixelSize
  }, signal);

  const geometryAudit = await callRevit('revit.audit.run', {
    documentIdentity,
    expectedRevision
  }, signal, {preferredAuditScope:'overview'});

  const analyticalAudit = includeAnalyticalAudit
    ? await callRevit('revit.structural.analytical_audit', { documentIdentity, expectedRevision }, signal)
    : null;

  const mepBalance = includeMepBalance
    ? await callRevit('revit.mep.system_balance', { documentIdentity, expectedRevision }, signal)
    : null;

  const manifest = {
    schema: 'revit-auto-visual-qa-bundle-v1',
    createdAtUtc: new Date().toISOString(),
    documentIdentity,
    expectedRevision,
    outputDirectory: safeDir,
    checklist: VISUAL_QA_CHECKLIST,
    exportedViews,
    audits: {
      geometryWarningCount: geometryAudit?.warningSummary?.totalWarnings ?? null,
      analyticalAudit,
      mepBalance
    }
  };

  const manifestPath = path.join(safeDir, 'visual-qa-manifest.json');
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return { manifestPath, manifest };
}

/**
 * Compile multimodal VLM visual inspection findings (or geometry audit defects) into a
 * 100% `validateOperations()`-checked controlled repair plan. Never writes or saves automatically.
 */
export function buildVisualRepairPlan({
  findings = [],
  documentIdentity,
  expectedRevision,
  summary = 'Visual QA auto-repair candidate plan'
} = {}) {
  if (!Array.isArray(findings) || findings.length === 0) {
    throw new Error('buildVisualRepairPlan requires at least one finding.');
  }

  const operations = [];
  const manualReviewItems = [];
  let idx = 0;
  const nextId = (prefix) => `${prefix}_${++idx}`;

  for (const finding of findings) {
    const kind = String(finding?.kind ?? '').trim();
    switch (kind) {
      case 'floating_element': {
        operations.push({
          operationType: 'set_parameter',
          id: nextId('fix_float'),
          elementId: finding.elementId,
          parameter: finding.parameter ?? 'Base Offset',
          value: finding.targetOffsetMm ?? 0
        });
        break;
      }
      case 'overlap_wall_join': {
        operations.push({
          operationType: 'switch_join_order',
          id: nextId('fix_join'),
          firstElementId: finding.cuttingElementId ?? finding.firstElementId,
          secondElementId: finding.cutElementId ?? finding.secondElementId,
          autoJoinIfNeeded: true
        });
        break;
      }
      case 'missing_wall_sweep': {
        operations.push({
          operationType: 'create_wall_sweep',
          id: nextId('fix_sweep'),
          ...(finding.wallId !== undefined ? { wallId: finding.wallId } : { wallIds: finding.wallIds }),
          sweepType: finding.sweepType ?? 'Sweep',
          orientation: finding.orientation ?? 'Horizontal',
          wallSide: finding.wallSide ?? 'Exterior',
          distanceMm: finding.distanceMm ?? 0,
          fromTop: finding.fromTop ?? true
        });
        break;
      }
      case 'highlight_defect_in_view': {
        operations.push({
          operationType: 'set_view_filter_override',
          id: nextId('fix_filter'),
          viewId: finding.viewId,
          filterName: finding.filterName ?? 'AI_Visual_QA_Highlight',
          categories: finding.categories ?? ['OST_Walls'],
          surfaceColor: finding.surfaceColor ?? { r: 230, g: 60, b: 60 },
          cutColor: finding.cutColor ?? { r: 230, g: 60, b: 60 }
        });
        break;
      }
      case 'wrong_opening_type': {
        operations.push({
          operationType: 'change_hosted_opening_type',
          elementId: finding.elementId,
          typeId: finding.typeId ?? finding.symbolId
        });
        break;
      }
      case 'orphan_delete': {
        operations.push({
          operationType: 'delete_element',
          id: nextId('fix_orphan'),
          elementId: finding.elementId
        });
        break;
      }
      case 'parameter_fix': {
        operations.push({
          operationType: 'set_parameter',
          id: nextId('fix_param'),
          elementId: finding.elementId,
          parameter: finding.parameter,
          value: finding.value
        });
        break;
      }
      default: {
        manualReviewItems.push({
          kind: kind || 'unknown',
          reason: 'Finding requires human engineering judgment and has no deterministic auto-repair rule.',
          finding
        });
        break;
      }
    }
  }

  if (operations.length > 0) {
    validateOperations(operations);
  }

  return {
    summary,
    documentIdentity: documentIdentity ?? null,
    expectedRevision: expectedRevision ?? null,
    autoRepairCount: operations.length,
    manualReviewCount: manualReviewItems.length,
    operations,
    manualReviewItems
  };
}
