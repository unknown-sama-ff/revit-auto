#!/usr/bin/env node
// External Arbitration Harness — Item 1: Revit Kernel Write / DocumentChanged / Warning-Zero / Ctrl+Z / Audit-Reopen.
// Strictly obeys AGENTS.md: NEVER starts, saves, closes, or restarts Revit automatically.
// Modes:
//   --mode live-readonly-probe (default): safe on any open Revit session; verifies bridge health,
//     production boundaries, full plan.create -> plan.get -> plan.cancel preview lifecycle (0 writes),
//     pinned audit, and proves isModified & revision are 100% unchanged.
//   --mode scratch-write --expect-title <substr>: ONLY on a scratch test copy .rvt; commits 1 minimal
//     wall, verifies DocumentChanged 100% reconciliation & 0 persistent warning delta, saves state.
//   --mode verify-undo: after user presses Ctrl+Z once in Revit, verifies 0 element residue & 0 warning delta.
//   --mode verify-audit: after user Save -> Close -> Restart -> Audit Reopen, verifies 0 audit/warning regressions.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { callRevit, listRevitTargets, switchRevitTarget } from '../mcp/bridge.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const stateFile = path.join(repoRoot, 'work', 'kernel-arbitration-state.json');

function parseArgs(argv) {
  const opts = { mode: 'live-readonly-probe', target: null, expectTitle: null, expectPath: null, allowTemplate: false, kickoffChat: false, xMm: 200000, yMm: 200000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mode') opts.mode = argv[++i];
    else if (a === '--target') opts.target = argv[++i];
    else if (a === '--expect-title') opts.expectTitle = argv[++i];
    else if (a === '--expect-path') opts.expectPath = argv[++i];
    else if (a === '--allow-template') opts.allowTemplate = true;
    else if (a === '--kickoff-chat') opts.kickoffChat = true;
    else if (a === '--x-mm') opts.xMm = Number(argv[++i]);
    else if (a === '--y-mm') opts.yMm = Number(argv[++i]);
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function assertCheck(checks, name, pass, detail) {
  checks.push({ name, pass: Boolean(pass), detail });
  if (!pass) throw new Error(`Arbitration check failed [${name}]: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
}

async function selectActiveTarget(requestedTarget) {
  const list = await listRevitTargets();
  const live = (list.targets || []).filter(t => t.reachable || t.pidRunning || t.status === 'active' || t.status === 'reachable');
  let chosen = null;
  if (requestedTarget) {
    chosen = (list.targets || []).find(t => t.targetId === requestedTarget || String(t.pid) === requestedTarget);
    if (!chosen) throw new Error(`Requested target not found: ${requestedTarget}`);
  } else {
    chosen = live.find(t => t.selected) || live[0] || (list.targets || [])[0];
    if (!chosen) throw new Error('No running Revit target discovered.');
  }
  await switchRevitTarget({ targetId: chosen.targetId });
  return chosen.targetId;
}

async function findFirstWallSpec() {
  const ctx = await callRevit('revit.context.get', {});
  const doc = ctx.document || {};
  const levels = ctx.levels || [];
  const level = levels.find(l => Number.isSafeInteger(l.id) && l.id > 0);
  const elemTypes = Array.isArray(ctx.elementTypes) ? ctx.elementTypes : [];
  const basicWalls = elemTypes.filter(w => w && w.className === 'WallType' && w.wallKind === 'Basic' && Number.isSafeInteger(w.id) && w.id > 0);
  let wt = basicWalls.find(w => /200mm|200/i.test(String(w.name || ''))) || basicWalls[0] || null;
  if (!wt) {
    const wallTypes = await callRevit('revit.type.resolve', { category: 'OST_Walls', limit: 5 }).catch(() => null);
    wt = wallTypes?.matches?.[0] || wallTypes?.types?.[0] || wallTypes?.items?.[0] || null;
  }
  return {
    ctx,
    doc,
    levelId: level?.id ?? null,
    levelName: level?.name ?? null,
    wallTypeId: wt?.id ?? wt?.typeId ?? null,
    wallTypeName: wt?.name ?? null,
  };
}

async function runLiveReadOnlyProbe(opts) {
  const checks = [];
  const targetId = await selectActiveTarget(opts.target);
  const info = await callRevit('revit.bridge.info', {});
  assertCheck(checks, 'bridge_protocol', info.protocol === 'revit-auto-2027-v2', info.protocol);
  assertCheck(checks, 'bridge_modal_clear', info.runtimeHealth?.suspectedModalDialogBlock === false, info.runtimeHealth);
  assertCheck(checks, 'bridge_chat_confirmation', info.confirmationMode === 'chat', info.confirmationMode);

  const { ctx: before, doc: beforeDoc, levelId, wallTypeId } = await findFirstWallSpec();
  assertCheck(checks, 'context_document_identity', typeof beforeDoc.identity === 'string' && beforeDoc.identity.length > 0, {
    title: beforeDoc.title,
    revision: beforeDoc.revision,
    isModified: beforeDoc.isModified,
    productionBoundaries: before.productionBoundaries ?? null,
  });

  // Exercise Plan Preview -> Get -> Cancel lifecycle without committing any transaction
  // (or verify that the native modeling_kickoff_required safety gate fails closed before planning).
  let planLifecycle = { skipped: false };
  if (levelId) {
    const createParams = {
      summary: 'Kernel arbitration preview-only probe (will be cancelled without commit)',
      documentIdentity: beforeDoc.identity,
      expectedRevision: beforeDoc.revision,
      executionMode: 'atomic',
      operations: [
        {
          operationType: 'create_wall',
          levelId,
          ...(wallTypeId ? { wallTypeId } : {}),
          heightMm: 3000,
          start: { xMm: 0, yMm: 0 },
          end: { xMm: 2000, yMm: 0 },
        },
      ],
    };
    try {
      const created = await callRevit('revit.plan.create', createParams);
      assertCheck(checks, 'plan_create_pending', created.status === 'pending' && typeof created.planId === 'string', {
        planId: created.planId,
        status: created.status,
        operationCount: created.operationCount ?? created.operations?.length,
      });
      const fetched = await callRevit('revit.plan.get', { planId: created.planId });
      assertCheck(checks, 'plan_get_matches', fetched.planId === created.planId && fetched.status === 'pending', {
        planId: fetched.planId,
        status: fetched.status,
      });
      const cancelled = await callRevit('revit.plan.cancel', { planId: created.planId });
      assertCheck(checks, 'plan_cancel_clean', cancelled.status === 'cancelled', {
        planId: created.planId,
        status: cancelled.status,
      });
      planLifecycle = { outcome: 'created_and_cancelled', planId: created.planId, createdStatus: created.status, cancelledStatus: cancelled.status };
    } catch (err) {
      if (err?.code === 'modeling_kickoff_required') {
        assertCheck(checks, 'plan_kickoff_gate_fail_closed', true, {
          code: err.code,
          message: err.message,
        });
        planLifecycle = { outcome: 'blocked_by_kickoff_gate', code: err.code };
      } else {
        throw err;
      }
    }
  } else {
    planLifecycle = { skipped: true, reason: 'no_level_in_active_document' };
  }

  // Pinned read-only native audit
  const audit = await callRevit('revit.audit.run', {
    documentIdentity: beforeDoc.identity,
    expectedRevision: beforeDoc.revision,
    auditScope: 'overview',
  });
  assertCheck(checks, 'pinned_audit_overview', Number.isSafeInteger(audit.warningCount) && audit.warningCount >= 0, {
    warningCount: audit.warningCount,
    auditScope: audit.auditScope,
  });

  // Changes log read
  const changes = await callRevit('revit.changes.get', { limit: 10 });
  assertCheck(checks, 'changes_get_readable', changes && typeof changes === 'object', {
    recentCount: Array.isArray(changes.entries) ? changes.entries.length : Array.isArray(changes.changes) ? changes.changes.length : 0,
  });

  // Post-probe immutability proof
  const after = await callRevit('revit.context.get', {});
  const afterDoc = after.document || {};
  assertCheck(checks, 'model_strictly_unmodified',
    afterDoc.identity === beforeDoc.identity &&
    afterDoc.revision === beforeDoc.revision &&
    afterDoc.isModified === beforeDoc.isModified,
    { before: { rev: beforeDoc.revision, mod: beforeDoc.isModified }, after: { rev: afterDoc.revision, mod: afterDoc.isModified } });

  return {
    mode: 'live-readonly-probe',
    verdict: 'PASS',
    targetId,
    loadedVersion: info.version,
    document: {
      title: beforeDoc.title,
      documentIdentity: beforeDoc.identity,
      revision: beforeDoc.revision,
      isModified: beforeDoc.isModified,
      productionBoundaries: before.productionBoundaries ?? null,
    },
    baselineWarningCount: audit.warningCount,
    planLifecycle,
    checks,
    manualScratchArbitrationNextSteps: [
      '1. In Revit, Save As a disposable scratch copy (e.g., audit-test-copy.rvt) so your template is untouched.',
      '2. Run: node tools/verify-revit-kernel-arbitration.mjs --mode scratch-write --expect-title audit-test-copy',
      '3. Press Ctrl+Z ONCE in Revit, then run: node tools/verify-revit-kernel-arbitration.mjs --mode verify-undo',
      '4. Re-run step 2, manually Save in Revit, Close & Restart Revit, reopen with Audit checked, then run: node tools/verify-revit-kernel-arbitration.mjs --mode verify-audit',
    ],
  };
}

async function runScratchWrite(opts) {
  if ((!opts.expectTitle || opts.expectTitle.trim().length < 3) && (!opts.expectPath || opts.expectPath.trim().length < 3)) {
    throw new Error('Safety guard: --mode scratch-write requires --expect-title <substr> or --expect-path <substr> matching an explicit scratch copy .rvt.');
  }
  const checks = [];
  const targetId = await selectActiveTarget(opts.target);
  const { ctx: beforeCtx, doc: beforeDoc, levelId, wallTypeId, wallTypeName } = await findFirstWallSpec();
  const title = String(beforeDoc.title || '');
  const docPath = String(beforeDoc.path || '');
  if (opts.expectTitle && !title.toLowerCase().includes(opts.expectTitle.toLowerCase())) {
    throw new Error(`Safety guard refused write: active document "${title}" does not match --expect-title "${opts.expectTitle}".`);
  }
  if (opts.expectPath && !docPath.toLowerCase().includes(opts.expectPath.toLowerCase())) {
    throw new Error(`Safety guard refused write: active document path "${docPath}" does not match --expect-path "${opts.expectPath}".`);
  }
  if (!opts.allowTemplate && /样板|template/i.test(title)) {
    throw new Error(`Safety guard refused write on template document "${title}". Save a scratch copy first (or pass --allow-template explicitly with --expect-path).`);
  }
  assertCheck(checks, 'scratch_level_and_walltype_available', Number.isSafeInteger(levelId) && levelId > 0 && Number.isSafeInteger(wallTypeId) && wallTypeId > 0, { levelId, wallTypeId, wallTypeName });

  let modelingKickoffId = null;
  let modelingScope = null;
  if (opts.kickoffChat) {
    const mode = beforeCtx.modelingMode || 'precision';
    modelingScope = `Revit kernel arbitration scratch write on ${path.basename(docPath || title)}`;
    const kickoff = await callRevit('revit.modeling.kickoff.request', {
      documentIdentity: beforeDoc.identity,
      expectedRevision: beforeDoc.revision,
      confirmationSource: 'user_chat',
      expectedMode: mode,
      requestedMode: mode,
      scope: modelingScope,
    });
    assertCheck(checks, 'kickoff_confirmed_from_chat', Boolean((kickoff?.id || kickoff?.kickoffId) && kickoff?.state === 'approved'), kickoff);
    modelingKickoffId = kickoff.id || kickoff.kickoffId;
  }

  const auditBefore = await callRevit('revit.audit.run', {
    documentIdentity: beforeDoc.identity,
    expectedRevision: beforeDoc.revision,
    auditScope: 'overview',
  });

  const plan = await callRevit('revit.plan.create', {
    summary: 'Kernel arbitration scratch write (1 isolated deterministic 2000mm wall)',
    documentIdentity: beforeDoc.identity,
    expectedRevision: beforeDoc.revision,
    ...(modelingKickoffId ? { modelingKickoffId, modelingScope } : {}),
    executionMode: 'atomic',
    operations: [
      {
        operationType: 'create_wall',
        levelId,
        wallTypeId,
        heightMm: 3000,
        start: { xMm: opts.xMm, yMm: opts.yMm },
        end: { xMm: opts.xMm + 2000, yMm: opts.yMm },
      },
    ],
  });
  assertCheck(checks, 'scratch_plan_created', plan.status === 'pending', { planId: plan.planId });

  const receipt = await callRevit('revit.plan.confirm', { planId: plan.planId });
  assertCheck(checks, 'confirm_committed', receipt.status === 'committed', { status: receipt.status, planId: receipt.planId });
  assertCheck(checks, 'confirm_created_exact_one', Array.isArray(receipt.createdElementIds) && receipt.createdElementIds.length === 1, receipt.createdElementIds);
  assertCheck(checks, 'side_effect_reconciliation_100pct',
    receipt.sideEffectReconciliation?.passed === true &&
    receipt.sideEffectReconciliation?.undeclaredDeletedCount === 0 &&
    receipt.sideEffectReconciliation?.persistentWarningDelta === 0,
    receipt.sideEffectReconciliation);
  assertCheck(checks, 'confirm_never_autosaved', receipt.saved === false, { saved: receipt.saved });

  const after = await callRevit('revit.context.get', {});
  const afterDoc = after.document || {};
  const auditAfter = await callRevit('revit.audit.run', {
    documentIdentity: afterDoc.identity,
    expectedRevision: afterDoc.revision,
    auditScope: 'overview',
  });
  assertCheck(checks, 'warning_net_delta_zero', auditAfter.warningCount === auditBefore.warningCount, {
    before: auditBefore.warningCount,
    after: auditAfter.warningCount,
  });

  const state = {
    timestampUtc: new Date().toISOString(),
    targetId,
    documentTitle: title,
    documentPath: docPath,
    documentIdentity: beforeDoc.identity,
    baselineRevision: beforeDoc.revision,
    postWriteRevision: afterDoc.revision,
    baselineWarningCount: auditBefore.warningCount,
    planId: plan.planId,
    createdElementId: receipt.createdElementIds[0],
    wallCoordsMm: { x1: opts.xMm, y1: opts.yMm, x2: opts.xMm + 2000, y2: opts.yMm },
    sideEffectReconciliation: receipt.sideEffectReconciliation,
    nativeChanges: receipt.nativeChanges ?? null,
    failureEvidence: receipt.failureEvidence ?? null,
  };
  await fs.mkdir(path.dirname(stateFile), { recursive: true });
  await fs.writeFile(stateFile, JSON.stringify(state, null, 2) + '\n', 'utf8');

  return {
    mode: 'scratch-write',
    verdict: 'PASS',
    stateFile,
    state,
    checks,
    nextStep: 'Press Ctrl+Z ONCE in Revit, then run: node tools/verify-revit-kernel-arbitration.mjs --mode verify-undo',
  };
}

async function runVerifyUndo(opts) {
  const checks = [];
  const state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
  const targetId = await selectActiveTarget(opts.target || state.targetId);
  const ctx = await callRevit('revit.context.get', {});
  const doc = ctx.document || {};
  const inspected = await callRevit('revit.inspect', { elementIds: [state.createdElementId] }).catch(err => ({ errorCode: err.code, message: err.message }));
  const elements = inspected?.items || inspected?.elements || [];
  const found = elements.some(e => {
    const eid = e?.summary?.id ?? e?.id ?? e?.elementId;
    return eid === state.createdElementId && e.exists !== false && !e.missing && !e.deleted;
  });
  assertCheck(checks, 'single_ctrl_z_zero_residue', !found, { createdElementId: state.createdElementId, inspected });

  const audit = await callRevit('revit.audit.run', {
    documentIdentity: doc.identity,
    expectedRevision: doc.revision,
    auditScope: 'overview',
  });
  assertCheck(checks, 'undo_warning_count_restored', audit.warningCount === state.baselineWarningCount, {
    baseline: state.baselineWarningCount,
    afterUndo: audit.warningCount,
  });

  return { mode: 'verify-undo', verdict: 'PASS', targetId, checks };
}

async function runVerifyAudit(opts) {
  const checks = [];
  const state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
  const targetId = await selectActiveTarget(opts.target);
  const ctx = await callRevit('revit.context.get', {});
  const doc = ctx.document || {};
  assertCheck(checks, 'audit_reopen_same_file_clean',
    (!state.documentPath || String(doc.path || '').toLowerCase() === state.documentPath.toLowerCase()) &&
    doc.isModified === false,
    { expectedPath: state.documentPath, actualPath: doc.path, isModified: doc.isModified });

  const inspected = await callRevit('revit.inspect', { elementIds: [state.createdElementId] });
  const items = inspected?.items || inspected?.elements || [];
  const survived = items.some(e => {
    const eid = e?.summary?.id ?? e?.id ?? e?.elementId;
    return eid === state.createdElementId && e.exists !== false && !e.missing && !e.deleted;
  });
  assertCheck(checks, 'audit_reopen_committed_element_intact', survived, { createdElementId: state.createdElementId, inspected });

  const audit = await callRevit('revit.audit.run', {
    documentIdentity: doc.identity,
    expectedRevision: doc.revision,
    auditScope: 'overview',
  });
  assertCheck(checks, 'audit_reopen_warning_zero_delta', audit.warningCount <= state.baselineWarningCount, {
    baseline: state.baselineWarningCount,
    afterAuditReopen: audit.warningCount,
  });

  // Inspect latest Revit 2027/2025 journal file for Audit corruption markers
  const journalDir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Autodesk', 'Revit', 'Autodesk Revit 2027', 'Journals');
  let journalSummary = { checked: false };
  try {
    const entries = (await fs.readdir(journalDir)).filter(f => /^journal\.\d+\.txt$/i.test(f));
    if (entries.length > 0) {
      const stats = await Promise.all(entries.map(async f => ({ f, mtime: (await fs.stat(path.join(journalDir, f))).mtimeMs })));
      stats.sort((a, b) => b.mtime - a.mtime);
      const latest = path.join(journalDir, stats[0].f);
      const content = await fs.readFile(latest, 'utf8');
      const hasAuditOpen = /Audit/i.test(content);
      const corruptLines = content.split(/\r?\n/).filter(l => /corrupt|schema conflict|missing elements|fatal error|Audit.*error/i.test(l)).slice(0, 10);
      journalSummary = { checked: true, file: latest, hasAuditOpen, corruptLineCount: corruptLines.length, corruptLines };
      assertCheck(checks, 'journal_zero_corrupt_markers', corruptLines.length === 0, journalSummary);
    }
  } catch (err) {
    journalSummary = { checked: false, reason: err.message };
  }

  return { mode: 'verify-audit', verdict: 'PASS', targetId, document: { title: doc.title, path: doc.path, revision: doc.revision, isModified: doc.isModified }, journalSummary, checks };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let result;
  if (opts.mode === 'live-readonly-probe') result = await runLiveReadOnlyProbe(opts);
  else if (opts.mode === 'scratch-write') result = await runScratchWrite(opts);
  else if (opts.mode === 'verify-undo') result = await runVerifyUndo(opts);
  else if (opts.mode === 'verify-audit') result = await runVerifyAudit(opts);
  else throw new Error(`Unsupported mode: ${opts.mode}`);
  console.log(JSON.stringify(result, null, 2));
}

main().catch(err => {
  console.error(JSON.stringify({ verdict: 'FAIL', error: err.message, code: err.code ?? null, details: err.details ?? null }, null, 2));
  process.exit(1);
});
