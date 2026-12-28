import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EXPERIMENTAL_ENV,
  EXPERIMENTAL_META_KEY,
  EXPERIMENTAL_TITLE_PREFIX,
  EXPERIMENTAL_DESCRIPTION_PREFIX,
  isExperimentalEnabled,
  isExperimentalToolBlocked,
  assertNoExperimentalOverlap,
  decorateExperimentalConfig,
} from '../experimental-gate.mjs';

test('experimental gate defaults off and blocks case and separator variants', () => {
  const sample = ['revit.beta.feature'];
  assert.equal(isExperimentalEnabled({}), false);
  assert.equal(isExperimentalEnabled({ [EXPERIMENTAL_ENV]: 'true' }), false);
  assert.equal(isExperimentalEnabled({ [EXPERIMENTAL_ENV]: '1' }), true);

  assert.equal(isExperimentalToolBlocked('revit.beta.feature', {}, sample), true);
  assert.equal(isExperimentalToolBlocked('REVIT_BETA_FEATURE', {}, sample), true);
  assert.equal(isExperimentalToolBlocked('Revit.Beta_Feature', {}, sample), true);
  assert.equal(isExperimentalToolBlocked('revit.beta.feature', { [EXPERIMENTAL_ENV]: '0' }, sample), true);
  assert.equal(isExperimentalToolBlocked('revit.beta.feature', { [EXPERIMENTAL_ENV]: '1' }, sample), false);
  assert.equal(isExperimentalToolBlocked('revit.context.get', {}, sample), false);
});

test('experimental overlap assertion fails closed on dot/underscore collisions', () => {
  assert.throws(
    () => assertNoExperimentalOverlap(['revit.context.get'], ['REVIT_CONTEXT_GET']),
    { code: 'experimental_tool_overlap' },
  );
  assert.doesNotThrow(() => assertNoExperimentalOverlap(['revit.context.get'], ['revit.beta.feature']));
});

test('decorateExperimentalConfig prefixes title/description and attaches meta idempotently', () => {
  const once = decorateExperimentalConfig({
    title: 'Beta Action',
    description: 'Try new workflow.',
    annotations: { readOnlyHint: true, destructiveHint: false },
  });
  assert.equal(once.title, `${EXPERIMENTAL_TITLE_PREFIX}Beta Action`);
  assert.equal(once.annotations.title, once.title);
  assert(once.description.startsWith(EXPERIMENTAL_DESCRIPTION_PREFIX));
  assert.equal(once._meta[EXPERIMENTAL_META_KEY], true);

  const twice = decorateExperimentalConfig(once);
  assert.equal(twice.title, once.title);
  assert.equal(twice.description, once.description);
});
