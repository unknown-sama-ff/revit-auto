#!/usr/bin/env node
// External Arbitration Harness — Item 1: Revit Kernel Write / DocumentChanged / Warning-Zero / Ctrl+Z / Audit-Reopen.
// Strictly obeys AGENTS.md: NEVER starts, saves, closes, or restarts Revit automatically.
// Modes:
//   --mode live-readonly-probe (default): safe on any open Revit session; verifies bridge health,
//     production boundaries, full plan.create -> plan.get -> plan.cancel preview lifecycle (0 writes),
//     pinned audit, and proves isModified & revision are 100% unchanged.
//   --mode scratch-write --expect-path <absolute.rvt> --expect-identity <current>: ONLY in work/kernel-arbitration-scratch; commits 1 minimal
//     wall, verifies DocumentChanged 100% reconciliation & 0 persistent warning delta, saves state.
//   --mode verify-undo: after user presses Ctrl+Z once in Revit, verifies 0 element residue & 0 warning delta.
//   --mode verify-audit: after user Save -> Close -> Restart -> Audit Reopen, verifies 0 audit/warning regressions.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { callRevit, listRevitTargets, switchRevitTarget } from '../mcp/bridge.mjs';
import { check as assertCheck, guardWrite, inspectWall, processPin, scratchFile, verifyRun } from './revit-kernel-arbitration-checks.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const stateFile = path.join(repoRoot, 'work', 'kernel-arbitration-state.json');

const io = {
  fs, call: callRevit, now: Date.now,
  root: path.join(repoRoot, 'work', 'kernel-arbitration-scratch'),
  localAppData: process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
};

function parseArgs(argv) {
  const opts = { mode: 'live-readonly-probe', target: null, expectIdentity: null, expectPath: null, kickoffChat: false, xMm: 200000, yMm: 200000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mode') opts.mode = argv[++i];
    else if (a === '--target') opts.target = argv[++i];
    else if (a === '--expect-identity') opts.expectIdentity = argv[++i];
    else if (a === '--expect-path') opts.expectPath = argv[++i];
    else if (a === '--kickoff-chat') opts.kickoffChat = true;
    else if (a === '--x-mm') opts.xMm = Number(argv[++i]);
    else if (a === '--y-mm') opts.yMm = Number(argv[++i]);
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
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
    const wallTypes = await callRevit('revit.type.resolve', { category: 'OST_Walls', limit: 5 });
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
      '1. Manually save a disposable non-workshared .rvt directly in ' + io.root + ' and re-run this read-only probe for its identity.',
      '2. Run: node tools/verify-revit-kernel-arbitration.mjs --mode scratch-write --expect-path "<full scratch file path>" --expect-identity "<scratch identity>"',
      '3. Press Ctrl+Z ONCE in Revit, then run: node tools/verify-revit-kernel-arbitration.mjs --mode verify-undo',
      '4. Re-run step 2, manually Save in Revit, Close & Restart Revit, reopen with Audit checked, then run: node tools/verify-revit-kernel-arbitration.mjs --mode verify-audit',
    ],
  };
}

async function runScratchWrite(opts) {
  const checks = [];
  if (!opts.expectPath || !opts.expectIdentity) throw new Error('scratch-write requires --expect-path and --expect-identity.');
  const targetId = await selectActiveTarget(opts.target);
  const { ctx: beforeCtx, doc: beforeDoc, levelId, wallTypeId, wallTypeName } = await findFirstWallSpec();
  const pin = processPin(checks, await callRevit('revit.bridge.info', {}), targetId, beforeCtx, io.now());
  const docPath = await scratchFile(checks, fs, io.root, opts.expectPath, beforeDoc, opts.expectIdentity);
  const guardedCall = (method, params) => guardWrite(checks, io, opts, beforeDoc, () => callRevit(method, params));
  assertCheck(checks, 'scratch_level_and_walltype_available', Number.isSafeInteger(levelId) && levelId > 0 && Number.isSafeInteger(wallTypeId) && wallTypeId > 0, { levelId, wallTypeId, wallTypeName });

  let modelingKickoffId = null;
  let modelingScope = null;
  if (opts.kickoffChat) {
    const mode = beforeCtx.modelingMode || 'precision';
    modelingScope = `Revit kernel arbitration scratch write on ${path.basename(docPath)}`;
    const kickoff = await guardedCall('revit.modeling.kickoff.request', {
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

  assertCheck(checks, 'scratch_baseline_warnings', Number.isSafeInteger(auditBefore.warningCount) && auditBefore.warningCount >= 0, auditBefore.warningCount);
  const plan = await guardedCall('revit.plan.create', {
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
  assertCheck(checks, 'scratch_plan_created', plan.status === 'pending' && typeof plan.planId === 'string' && plan.planId.trim(), { planId: plan.planId });

  const receipt = await guardedCall('revit.plan.confirm', { planId: plan.planId });
  assertCheck(checks, 'confirm_committed', receipt.status === 'committed' && receipt.planId === plan.planId, { status: receipt.status, planId: receipt.planId });
  assertCheck(checks, 'confirm_created_exact_one', Array.isArray(receipt.createdElementIds) && receipt.createdElementIds.length === 1, receipt.createdElementIds);
  assertCheck(checks, 'side_effect_reconciliation_100pct',
    receipt.sideEffectReconciliation?.passed === true &&
    receipt.sideEffectReconciliation?.undeclaredDeletedCount === 0 &&
    receipt.sideEffectReconciliation?.persistentWarningDelta === 0,
    receipt.sideEffectReconciliation);
  assertCheck(checks, 'confirm_never_autosaved', receipt.saved === false, { saved: receipt.saved });

  const after = await callRevit('revit.context.get', {});
  const afterDoc = after.document || {};
  await scratchFile(checks, fs, io.root, docPath, afterDoc, opts.expectIdentity);
  assertCheck(checks, 'post_write_revision', afterDoc.revision > beforeDoc.revision, afterDoc.revision);
  const createdElementUniqueId = await inspectWall(checks, callRevit, receipt.createdElementIds[0]);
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
    ...pin,
    createdElementUniqueId,
    documentTitle: beforeDoc.title,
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

async function runVerification(opts) {
  const checks = [];
  const undo = opts.mode === 'verify-undo';
  const state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
  const targetId = await selectActiveTarget(opts.target || (undo ? state.targetId : null));
  const result = await verifyRun(checks, io, state, targetId, undo);
  return { mode: opts.mode, verdict: 'PASS', targetId, ...result, checks };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let result;
  if (opts.mode === 'live-readonly-probe') result = await runLiveReadOnlyProbe(opts);
  else if (opts.mode === 'scratch-write') result = await runScratchWrite(opts);
  else if (opts.mode === 'verify-undo' || opts.mode === 'verify-audit') result = await runVerification(opts);
  else throw new Error(`Unsupported mode: ${opts.mode}`);
  console.log(JSON.stringify(result, null, 2));
}

main().catch(err => {
  console.error(JSON.stringify({ verdict: 'FAIL', error: err.message, code: err.code ?? null, details: err.details ?? null }, null, 2));
  process.exit(1);
});
