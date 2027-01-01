import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ENTERPRISE_POLICY_SCHEMA,
  parseEnterprisePolicy,
  loadEnterprisePolicy,
  evaluateEnterprisePolicy
} from '../enterprise-policy.mjs';

function makeRawPolicy(settings = {}, overrides = {}) {
  return {
    schema: ENTERPRISE_POLICY_SCHEMA,
    policyId: 'corp-test-policy',
    version: '1.0.0',
    settings: {
      permissionProfile: 'safe_write',
      mcpPaused: false,
      ...settings
    },
    ...overrides
  };
}

function maxStatMsCeil(filePath) {
  const st = fs.statSync(filePath, { bigint: true });
  const maxNs = st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs;
  return Number((maxNs + 999_999n) / 1_000_000n);
}

test('loadEnterprisePolicy caches aged (>2s) policy files without re-reading disk and preserves clean frozen shape', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'revit-ep-aged-'));
  try {
    const policyPath = path.join(dir, 'enterprise-policy.json');
    const raw = makeRawPolicy({
      deniedTools: ['revit.export.dwg'],
      allowedTools: ['revit.search', 'revit.export.dwg']
    });
    await fsp.writeFile(policyPath, JSON.stringify(raw), 'utf8');

    const baseMs = maxStatMsCeil(policyPath);
    t.mock.method(Date, 'now', () => baseMs + 5000);
    const readSpy = t.mock.method(fs, 'readFileSync');

    const p1 = loadEnterprisePolicy(policyPath);
    const p2 = loadEnterprisePolicy(policyPath);
    const p3 = loadEnterprisePolicy(path.join(dir, '.', 'enterprise-policy.json'));

    assert.equal(readSpy.mock.callCount(), 1, 'Aged policy should only be read from disk once');
    assert.equal(p1, p2, 'Cached policy should return identical frozen object reference');
    assert.equal(p1, p3, 'Normalized path alias should hit the same cache entry');

    assert.equal(Object.isFrozen(p1), true);
    assert.equal(Object.isFrozen(p1.settings), true);
    assert.equal(Object.isFrozen(p1.settings.deniedTools), true);
    assert.equal(Object.isFrozen(p1.settings.allowedTools), true);

    assert.deepStrictEqual(p1, raw, 'Returned policy must preserve exact shape with no extra enumerable properties');
    assert.deepEqual(Object.getOwnPropertyNames(p1).sort(), ['policyId', 'schema', 'settings', 'version']);
    assert.deepEqual(Object.getOwnPropertySymbols(p1), []);
    assert.deepEqual(Object.getOwnPropertyNames(p1.settings).sort(), ['allowedTools', 'deniedTools', 'mcpPaused', 'permissionProfile']);
    assert.deepEqual(Object.getOwnPropertySymbols(p1.settings), []);

    // Calling parseEnterprisePolicy must not freeze the caller's input object
    const parsedDirect = parseEnterprisePolicy(raw);
    assert.equal(Object.isFrozen(raw), false);
    assert.equal(Object.isFrozen(raw.settings), false);
    assert.equal(Object.isFrozen(parsedDirect), true);
    assert.deepStrictEqual(parsedDirect, raw);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('loadEnterprisePolicy bypasses cache during the 2s racy window and for future timestamps', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'revit-ep-racy-'));
  try {
    const policyPath = path.join(dir, 'enterprise-policy.json');

    // Same-tick edits with real clock (within <2s racy window) must take effect immediately
    const unpausedJson = JSON.stringify(makeRawPolicy({ mcpPaused: false, deniedTools: ['revit.export.ifc'] }));
    const pausedJson = JSON.stringify(makeRawPolicy({ mcpPaused: true, deniedTools: ['revit.export.dwg'] }));
    await fsp.writeFile(policyPath, unpausedJson, 'utf8');
    const pLive1 = loadEnterprisePolicy(policyPath);
    assert.equal(pLive1.settings.mcpPaused, false);
    assert.equal(evaluateEnterprisePolicy(pLive1, 'revit_search').allowed, true);
    assert.equal(evaluateEnterprisePolicy(pLive1, 'revit_export_dwg').allowed, true);

    await fsp.writeFile(policyPath, pausedJson, 'utf8');
    const pLive2 = loadEnterprisePolicy(policyPath);
    assert.equal(pLive2.settings.mcpPaused, true);
    assert.equal(evaluateEnterprisePolicy(pLive2, 'revit_search').code, 'enterprise_policy_paused');

    await fsp.writeFile(policyPath, JSON.stringify(makeRawPolicy({ mcpPaused: false, deniedTools: ['revit.export.dwg'] })), 'utf8');
    const pLive3 = loadEnterprisePolicy(policyPath);
    assert.equal(pLive3.settings.mcpPaused, false);
    assert.equal(evaluateEnterprisePolicy(pLive3, 'revit_export_dwg').code, 'enterprise_policy_denied');

    // Boundary checks with controlled Date.now
    const baseMs = maxStatMsCeil(policyPath);
    let fakeNowMs = baseMs + 5000;
    t.mock.method(Date, 'now', () => fakeNowMs);
    const readSpy = t.mock.method(fs, 'readFileSync');

    const aged1 = loadEnterprisePolicy(policyPath);
    const aged2 = loadEnterprisePolicy(policyPath);
    assert.equal(aged1, aged2);
    assert.equal(readSpy.mock.callCount(), 1);

    // 1.999s old (< 2s window) must bypass and evict
    fakeNowMs = baseMs + 1999;
    const recent = loadEnterprisePolicy(policyPath);
    assert.equal(readSpy.mock.callCount(), 2);
    assert.notEqual(recent, aged1);

    // Future file timestamp (clock skew: mtime/ctime > now) must bypass
    fakeNowMs = baseMs - 5000;
    const future = loadEnterprisePolicy(policyPath);
    assert.equal(readSpy.mock.callCount(), 3);
    assert.notEqual(future, aged1);

    // Exact >= 2s boundary becomes cacheable again
    fakeNowMs = baseMs + 2000;
    const boundary1 = loadEnterprisePolicy(policyPath);
    const boundary2 = loadEnterprisePolicy(policyPath);
    assert.equal(readSpy.mock.callCount(), 4);
    assert.equal(boundary1, boundary2);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('loadEnterprisePolicy fails closed on file deletion, JSON/schema corruption, and symlink target edits', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'revit-ep-failclosed-'));
  try {
    const deletePath = path.join(dir, 'delete-me.json');
    await fsp.writeFile(deletePath, JSON.stringify(makeRawPolicy()), 'utf8');

    let fakeNowMs = maxStatMsCeil(deletePath) + 5000;
    t.mock.method(Date, 'now', () => fakeNowMs);

    assert.equal(loadEnterprisePolicy(null), null);
    assert.equal(loadEnterprisePolicy(path.join(dir, 'never-existed.json')), null);

    // Populate cache for deletePath
    const cachedBeforeDelete = loadEnterprisePolicy(deletePath);
    assert.equal(cachedBeforeDelete.policyId, 'corp-test-policy');
    assert.equal(loadEnterprisePolicy(deletePath), cachedBeforeDelete);

    // Delete file -> immediately evicts cache and returns null
    await fsp.rm(deletePath);
    assert.equal(loadEnterprisePolicy(deletePath), null);

    // Corrupt a previously cached aged file with invalid JSON
    const corruptJsonPath = path.join(dir, 'corrupt-json.json');
    await fsp.writeFile(corruptJsonPath, JSON.stringify(makeRawPolicy()), 'utf8');
    fakeNowMs = maxStatMsCeil(corruptJsonPath) + 5000;
    const valid1 = loadEnterprisePolicy(corruptJsonPath);
    assert.equal(loadEnterprisePolicy(corruptJsonPath), valid1);

    await fsp.writeFile(corruptJsonPath, '{not valid json', 'utf8');
    fakeNowMs = maxStatMsCeil(corruptJsonPath) + 5000;
    assert.throws(() => loadEnterprisePolicy(corruptJsonPath), SyntaxError);
    // Still fails closed on repeated call
    assert.throws(() => loadEnterprisePolicy(corruptJsonPath), SyntaxError);

    // Corrupt a previously cached aged file with invalid Zod schema & invalid toolProfile
    const badSchemaPath = path.join(dir, 'bad-schema.json');
    await fsp.writeFile(badSchemaPath, JSON.stringify(makeRawPolicy()), 'utf8');
    fakeNowMs = maxStatMsCeil(badSchemaPath) + 5000;
    const valid2 = loadEnterprisePolicy(badSchemaPath);
    assert.equal(loadEnterprisePolicy(badSchemaPath), valid2);

    await fsp.writeFile(badSchemaPath, JSON.stringify({ schema: 'wrong/1', policyId: 'x', version: '1', settings: {} }), 'utf8');
    fakeNowMs = maxStatMsCeil(badSchemaPath) + 5000;
    assert.throws(() => loadEnterprisePolicy(badSchemaPath));

    await fsp.writeFile(badSchemaPath, JSON.stringify(makeRawPolicy({ toolProfile: 'nonexistent_profile_xyz' })), 'utf8');
    fakeNowMs = maxStatMsCeil(badSchemaPath) + 5000;
    assert.throws(() => loadEnterprisePolicy(badSchemaPath), { code: 'invalid_enterprise_policy' });

    // Symlink safety: fs.statSync follows symlinks so target edits and target deletion are detected
    const targetPath = path.join(dir, 'target-policy.json');
    const linkPath = path.join(dir, 'link-policy.json');
    await fsp.writeFile(targetPath, JSON.stringify(makeRawPolicy({ mcpPaused: false })), 'utf8');
    let symlinkCreated = false;
    try {
      await fsp.symlink(targetPath, linkPath);
      symlinkCreated = true;
    } catch (err) {
      if (err.code !== 'EPERM' && err.code !== 'ENOTSUP') throw err;
    }
    if (symlinkCreated) {
      fakeNowMs = maxStatMsCeil(targetPath) + 5000;
      const sym1 = loadEnterprisePolicy(linkPath);
      assert.equal(sym1.settings.mcpPaused, false);
      assert.equal(loadEnterprisePolicy(linkPath), sym1);

      // Modify target directly -> loading through symlink immediately sees mcpPaused: true
      await fsp.writeFile(targetPath, JSON.stringify(makeRawPolicy({ mcpPaused: true })), 'utf8');
      fakeNowMs = maxStatMsCeil(targetPath) + 5000;
      const sym2 = loadEnterprisePolicy(linkPath);
      assert.equal(sym2.settings.mcpPaused, true);
      assert.notEqual(sym2, sym1);

      // Remove symlink target -> dangling symlink fails closed as null
      await fsp.rm(targetPath);
      assert.equal(loadEnterprisePolicy(linkPath), null);
    }
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('loadEnterprisePolicy bounds the stat cache to 16 paths with FIFO eviction', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'revit-ep-fifo-'));
  try {
    const paths = [];
    for (let i = 0; i < 17; i += 1) {
      const p = path.join(dir, `policy-${String(i).padStart(2, '0')}.json`);
      await fsp.writeFile(p, JSON.stringify(makeRawPolicy({}, { policyId: `corp-${i}` })), 'utf8');
      paths.push(p);
    }

    const baseMs = maxStatMsCeil(paths[16]);
    t.mock.method(Date, 'now', () => baseMs + 5000);
    const readSpy = t.mock.method(fs, 'readFileSync');

    // Fill cache with 16 distinct paths (indices 0..15)
    const firstRefs = paths.slice(0, 16).map(p => loadEnterprisePolicy(p));
    assert.equal(readSpy.mock.callCount(), 16);

    // Path 0 is still cached before 17th entry arrives
    assert.equal(loadEnterprisePolicy(paths[0]), firstRefs[0]);
    assert.equal(readSpy.mock.callCount(), 16);

    // Loading 17th distinct path evicts oldest (path 0) via FIFO
    const p16 = loadEnterprisePolicy(paths[16]);
    assert.equal(p16.policyId, 'corp-16');
    assert.equal(readSpy.mock.callCount(), 17);

    // Path 1 is still cached
    assert.equal(loadEnterprisePolicy(paths[1]), firstRefs[1]);
    assert.equal(readSpy.mock.callCount(), 17);

    // Path 0 was evicted and must re-read from disk
    const p0Reloaded = loadEnterprisePolicy(paths[0]);
    assert.equal(readSpy.mock.callCount(), 18);
    assert.notEqual(p0Reloaded, firstRefs[0]);
    assert.equal(p0Reloaded.policyId, 'corp-0');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('evaluateEnterprisePolicy matches normalized . vs _ tool names in O(1) via WeakMap Sets and falls back safely for mutated plain objects', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'revit-ep-eval-'));
  try {
    const deniedTools = Array.from({ length: 300 }, (_, i) =>
      i % 2 === 0 ? `revit.denied.tool_${i}` : `revit_denied_tool_${i}`
    );
    const allowedTools = Array.from({ length: 300 }, (_, i) =>
      i % 2 === 0 ? `revit.allowed.tool_${i}` : `revit_allowed_tool_${i}`
    );
    const raw = makeRawPolicy({ deniedTools, allowedTools });
    const policyPath = path.join(dir, 'policy-300.json');
    await fsp.writeFile(policyPath, JSON.stringify(raw), 'utf8');

    const baseMs = maxStatMsCeil(policyPath);
    t.mock.method(Date, 'now', () => baseMs + 5000);

    const fromLoad = loadEnterprisePolicy(policyPath);
    const fromParse = parseEnterprisePolicy(raw);

    const setHasSpy = t.mock.method(Set.prototype, 'has');

    for (const policy of [fromLoad, fromParse]) {
      setHasSpy.mock.resetCalls();

      // Dot and underscore inputs normalize identically
      assert.equal(evaluateEnterprisePolicy(policy, 'revit_denied_tool_0').code, 'enterprise_policy_denied');
      assert.equal(evaluateEnterprisePolicy(policy, 'revit.denied.tool_0').code, 'enterprise_policy_denied');
      assert.equal(evaluateEnterprisePolicy(policy, 'revit.denied.tool_299').code, 'enterprise_policy_denied');

      assert.equal(evaluateEnterprisePolicy(policy, 'revit_allowed_tool_0').allowed, true);
      assert.equal(evaluateEnterprisePolicy(policy, 'revit.allowed.tool_0').allowed, true);
      assert.equal(evaluateEnterprisePolicy(policy, 'revit.allowed.tool_299').allowed, true);
      assert.equal(evaluateEnterprisePolicy(policy, 'revit_allowed_tool_299').allowed, true);

      assert.equal(evaluateEnterprisePolicy(policy, 'revit.unlisted.tool').code, 'enterprise_policy_not_allowed');
      assert.equal(evaluateEnterprisePolicy(policy, 'revit_unlisted_tool').code, 'enterprise_policy_not_allowed');

      // O(1) Set.has lookups were actually executed via the WeakMap-cached Sets
      assert.ok(setHasSpy.mock.callCount() >= 9, 'Expected WeakMap Set.has fast path to be used');
    }

    // Non-frozen plain object fallback must respect in-place mutations
    const plain = {
      schema: ENTERPRISE_POLICY_SCHEMA,
      policyId: 'plain-mutable',
      version: '1.0.0',
      settings: {
        deniedTools: ['revit.export.dwg'],
        allowedTools: ['revit.search', 'revit.export.dwg']
      }
    };
    assert.equal(evaluateEnterprisePolicy(plain, 'revit_search').allowed, true);
    assert.equal(evaluateEnterprisePolicy(plain, 'revit_export_dwg').code, 'enterprise_policy_denied');
    assert.equal(evaluateEnterprisePolicy(plain, 'revit_plan_confirm').code, 'enterprise_policy_not_allowed');

    // Mutate arrays in-place (push + element overwrite)
    plain.settings.deniedTools.push('revit.search');
    plain.settings.allowedTools[0] = 'revit.plan.confirm';
    assert.equal(evaluateEnterprisePolicy(plain, 'revit_search').code, 'enterprise_policy_denied');
    assert.equal(evaluateEnterprisePolicy(plain, 'revit_plan_confirm').allowed, true);

    // Frozen object with dynamic getter must not be falsely cached in WeakMap
    let dynamicDenied = ['revit.export.dwg'];
    const getterSettings = Object.freeze(Object.defineProperty({}, 'deniedTools', {
      enumerable: true,
      get() { return dynamicDenied; }
    }));
    const getterPolicy = Object.freeze({ policyId: 'getter-policy', settings: getterSettings });
    assert.equal(evaluateEnterprisePolicy(getterPolicy, 'revit_export_dwg').code, 'enterprise_policy_denied');
    dynamicDenied = ['revit.plan.confirm'];
    assert.equal(evaluateEnterprisePolicy(getterPolicy, 'revit_export_dwg').allowed, true);
    assert.equal(evaluateEnterprisePolicy(getterPolicy, 'revit_plan_confirm').code, 'enterprise_policy_denied');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
