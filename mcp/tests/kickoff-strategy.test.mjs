import test from 'node:test';
import assert from 'node:assert/strict';
import { decorateKickoffStrategy as status, kickoffStrategyPreset } from '../execution-authorization.mjs';

const standard = { state: 'approved', strategyPreset: 'standard_coordination' };
const bend = { action: 'local_clear_offset', bareHeadroomMm: 2200, hardCollisionCount: 0 };
test('legacy status is unchanged; strict/expired strategies cannot auto-release', () => {
  const legacy = { state: 'approved' };
  assert.equal(status(legacy), legacy);
  for (const receipt of [legacy, { ...standard, state: 'expired' },
    { ...standard, strategyPreset: 'strict_cad_only' }]) {
    assert.equal(status(receipt, bend).gateDecision.status, 'hold');
  }
  assert.equal(kickoffStrategyPreset.safeParse('unrecognized').success, false);
});
test('red lines take precedence even when the coordination action is otherwise eligible', () => {
  for (const reason of status(standard).strategy.redLines) {
    assert.deepEqual(status(standard, { ...bend, redFlags: [reason] }).gateDecision,
      { tier: 1, status: 'await_operator_approval', reasons: [reason] });
    assert.equal(status(standard, { action: reason }).gateDecision.tier, 1);
  }
});
test('standard preset allows only evidence-backed coordination, without write authorization', () => {
  assert.equal(status(standard, bend).gateDecision.status, 'proceed_pending_final_review');
  for (const issue of [{ bareHeadroomMm: 2199 }, { hardCollisionCount: 1 }, { bareHeadroomMm: undefined }])
    assert.equal(status(standard, { ...bend, ...issue }).gateDecision.status, 'hold');
  for (const input of [
    { action: 'standard_sprinkler_sizing' }, { action: 'standard_hydrant_sizing' },
    { action: 'same_system_tray_size', sameSystemConfirmed: true },
    { action: 'nonbearing_brick_penetration_registration', nonbearingBrickConfirmed: true, registryOnly: true },
  ]) {
    const receipt = status(standard, input);
    assert.equal(receipt.gateDecision.status, 'proceed_pending_final_review');
    assert.equal(receipt.strategy.doesNotGrantWritePermission, true);
  }
  assert.equal(status(standard, { action: 'same_system_tray_size' }).gateDecision.status, 'hold');
  assert.equal(status(standard, { action: 'nonbearing_brick_penetration_registration', nonbearingBrickConfirmed: true }).gateDecision.status, 'hold');
});
