import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  computeCallFingerprint,
  createRepairMemoryStore,
  normalizeFailureShape
} from '../repair-memory.mjs';

function maxStatMsCeil(filePath) {
  const st = fs.statSync(filePath, { bigint: true });
  const maxNs = st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs;
  return Number((maxNs + 999_999n) / 1_000_000n);
}

function makeEntry(overrides = {}) {
  const toolName = overrides.toolName ?? 'revit_plan_create';
  const errorCode = overrides.errorCode ?? 'wall_fail';
  const message = overrides.normalizedMessage ?? 'Synthetic failure';
  const shape = normalizeFailureShape(toolName, errorCode, message);
  return {
    shapeKey: shape.shapeKey,
    toolName: shape.toolName,
    errorCode: shape.errorCode,
    normalizedMessage: shape.normalizedMessage,
    occurrences: 1,
    firstSeenUtc: '2026-12-01T00:00:00.000Z',
    lastSeenUtc: '2026-12-15T00:00:00.000Z',
    callFingerprints: [],
    remedies: [],
    quarantined: false,
    quarantineReason: null,
    quarantineAuthor: null,
    ...overrides
  };
}

async function writeMemoryFile(filePath, entries) {
  await fsp.writeFile(
    filePath,
    JSON.stringify({ schemaVersion: 1, updatedAtUtc: '2026-12-15T00:00:00.000Z', entries }, null, 2),
    'utf8'
  );
}

function createUntouchedArgsProxy() {
  return new Proxy({}, {
    ownKeys() {
      throw new Error('checkQuarantine must not traverse args when quarantinedByFingerprint is empty');
    },
    get() {
      throw new Error('checkQuarantine must not read args when quarantinedByFingerprint is empty');
    }
  });
}

test('checkQuarantine short-circuits missing file and aged non-quarantined files without SHA-256 or argument traversal', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'revit-rm-fastpath-'));
  try {
    const missingPath = path.join(dir, 'does-not-exist.json');
    const missingStore = createRepairMemoryStore(missingPath);

    const existsSpy = t.mock.method(fs, 'existsSync');
    const hashSpy = t.mock.method(crypto, 'createHash');
    const readSpy = t.mock.method(fs, 'readFileSync');

    const untouchedArgs = createUntouchedArgsProxy();
    assert.equal(missingStore.checkQuarantine('revit_plan_create', untouchedArgs), null);
    assert.equal(missingStore.checkQuarantine('revit_plan_create', untouchedArgs), null);
    assert.equal(existsSpy.mock.callCount(), 0, 'readEntriesUnsafe must not call fs.existsSync');
    assert.equal(readSpy.mock.callCount(), 0, 'missing file should not be read');
    assert.equal(hashSpy.mock.callCount(), 0, 'missing file must skip SHA-256 fingerprinting');

    // Aged file with 50 non-quarantined entries + 1 quarantined entry with empty callFingerprints
    const agedPath = path.join(dir, 'aged-no-quarantine.json');
    const entries = Array.from({ length: 50 }, (_, i) =>
      makeEntry({
        errorCode: `err_${i}`,
        callFingerprints: [computeCallFingerprint('revit_plan_create', { op: i })],
        quarantined: false
      })
    );
    entries.push(makeEntry({
      errorCode: 'quarantined_without_fp',
      callFingerprints: [],
      quarantined: true,
      quarantineReason: 'No call fingerprints recorded',
      quarantineAuthor: 'lead'
    }));
    await writeMemoryFile(agedPath, entries);

    const baseMs = maxStatMsCeil(agedPath);
    t.mock.method(Date, 'now', () => baseMs + 5000);
    existsSpy.mock.resetCalls();
    hashSpy.mock.resetCalls();
    readSpy.mock.resetCalls();

    const agedStore = createRepairMemoryStore(agedPath);
    for (let i = 0; i < 5; i += 1) {
      assert.equal(agedStore.checkQuarantine('revit_plan_create', untouchedArgs), null);
    }
    assert.equal(existsSpy.mock.callCount(), 0, 'must use single statSync instead of existsSync');
    assert.equal(readSpy.mock.callCount(), 1, 'aged file should only be read from disk once');
    assert.equal(hashSpy.mock.callCount(), 0, '0 quarantined fingerprints must skip SHA-256 and arg traversal');

    // resetCache clears stat key + index and forces a reload on next check
    agedStore.resetCache();
    assert.equal(agedStore.checkQuarantine('revit_plan_create', untouchedArgs), null);
    assert.equal(readSpy.mock.callCount(), 2, 'resetCache must force re-read on next check');
    assert.equal(hashSpy.mock.callCount(), 0);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('checkQuarantine resolves quarantined entries in O(1) via Map and preserves exact first-match semantics', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'revit-rm-map-'));
  try {
    const filePath = path.join(dir, 'quarantined.json');
    const sharedArgs = { operations: [{ operationType: 'delete_element', elementId: 100 }] };
    const firstOnlyArgs = { operations: [{ operationType: 'create_wall', heightMm: 3000 }] };
    const secondOnlyArgs = { operations: [{ operationType: 'create_column', widthMm: 400 }] };
    const truthyOnlyArgs = { operations: [{ operationType: 'place_door', mark: 'D1' }] };
    const nonStringArgs = { operations: [{ operationType: 'create_floor', offsetMm: 0 }] };

    const fpShared = computeCallFingerprint('revit_plan_create', sharedArgs);
    const fpFirstOnly = computeCallFingerprint('revit_plan_create', firstOnlyArgs);
    const fpSecondOnly = computeCallFingerprint('revit_plan_create', secondOnlyArgs);
    const fpTruthyOnly = computeCallFingerprint('revit_plan_create', truthyOnlyArgs);
    const fpNonString = computeCallFingerprint('revit_plan_create', nonStringArgs);

    const entries = [
      makeEntry({
        shapeKey: '000000000000000000000000',
        quarantined: false,
        quarantineReason: 'Not quarantined',
        callFingerprints: [fpShared]
      }),
      makeEntry({
        shapeKey: '111111111111111111111111',
        quarantined: true,
        quarantineReason: 'First quarantined match',
        quarantineAuthor: 'lead-a',
        callFingerprints: [fpShared, fpFirstOnly],
        remedies: [
          { text: 'Unvalidated first remedy', validated: false },
          { text: 'Validated remedy from first match', validated: true }
        ]
      }),
      makeEntry({
        shapeKey: '222222222222222222222222',
        quarantined: true,
        quarantineReason: 'Second quarantined match',
        quarantineAuthor: 'lead-b',
        callFingerprints: [fpShared, fpSecondOnly],
        remedies: [
          { text: 'Fallback unvalidated remedy', validated: false }
        ]
      }),
      null,
      makeEntry({
        shapeKey: '333333333333333333333333',
        quarantined: 'true',
        quarantineReason: 'Truthy non-boolean must be ignored',
        callFingerprints: [fpTruthyOnly]
      }),
      makeEntry({
        shapeKey: '444444444444444444444444',
        quarantined: true,
        quarantineReason: 'Skip non-string fingerprints',
        quarantineAuthor: 'lead-c',
        callFingerprints: [123, null, {}, fpNonString]
      })
    ];
    await writeMemoryFile(filePath, entries);

    const baseMs = maxStatMsCeil(filePath);
    t.mock.method(Date, 'now', () => baseMs + 5000);
    const readSpy = t.mock.method(fs, 'readFileSync');
    const mapGetSpy = t.mock.method(Map.prototype, 'get');
    const statSpy = t.mock.method(fs, 'statSync');
    const hashSpy = t.mock.method(crypto, 'createHash');

    const store = createRepairMemoryStore(filePath);

    // Self-tool bypasses before statSync and hashing
    assert.equal(store.checkQuarantine('revit_repair_memory', sharedArgs), null);
    assert.equal(store.checkQuarantine('revit.repair_memory', sharedArgs), null);
    assert.equal(statSpy.mock.callCount(), 0);
    assert.equal(hashSpy.mock.callCount(), 0);

    // Shared fingerprint must match entry 1 (first quarantined entry), not entry 0 or entry 2
    const hitShared = store.checkQuarantine('revit_plan_create', sharedArgs);
    assert.equal(hitShared?.code, 'call_quarantined');
    assert.equal(hitShared?.shapeKey, '111111111111111111111111');
    assert.equal(hitShared?.reason, 'First quarantined match');
    assert.equal(hitShared?.author, 'lead-a');
    assert.equal(hitShared?.callFingerprint, fpShared);
    assert.equal(hitShared?.remedy, 'Validated remedy from first match');

    // Other fingerprints resolve to their exact entries
    const hitFirst = store.checkQuarantine('revit_plan_create', firstOnlyArgs);
    assert.equal(hitFirst?.shapeKey, '111111111111111111111111');

    const hitSecond = store.checkQuarantine('revit_plan_create', secondOnlyArgs);
    assert.equal(hitSecond?.shapeKey, '222222222222222222222222');
    assert.equal(hitSecond?.remedy, 'Fallback unvalidated remedy');

    // Strict boolean quarantined === true check
    assert.equal(store.checkQuarantine('revit_plan_create', truthyOnlyArgs), null);

    // Valid string fingerprint after non-string array elements still matches
    const hitNonString = store.checkQuarantine('revit_plan_create', nonStringArgs);
    assert.equal(hitNonString?.shapeKey, '444444444444444444444444');

    // Unmatched call returns null
    assert.equal(store.checkQuarantine('revit_context_get', { includeViews: true }), null);

    assert.equal(readSpy.mock.callCount(), 1, 'aged file should only be parsed once');
    assert.ok(mapGetSpy.mock.callCount() >= 6, 'expected O(1) Map.get lookups for quarantine checks');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('deleting, corrupting, or writing non-array entries immediately clears stale cached quarantines', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'revit-rm-stale-'));
  try {
    const filePath = path.join(dir, 'repair-memory.json');
    const args = { operations: [{ operationType: 'delete_element', elementId: 777 }] };
    const fp = computeCallFingerprint('revit_plan_create', args);
    const quarantinedEntry = makeEntry({
      shapeKey: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      quarantined: true,
      quarantineReason: 'Known crash',
      quarantineAuthor: 'bim-lead',
      callFingerprints: [fp]
    });

    let fakeNowMs = Date.now() + 10_000;
    t.mock.method(Date, 'now', () => fakeNowMs);
    const readSpy = t.mock.method(fs, 'readFileSync');

    const store = createRepairMemoryStore(filePath);

    async function seedAgedQuarantine() {
      await writeMemoryFile(filePath, [quarantinedEntry]);
      fakeNowMs = maxStatMsCeil(filePath) + 5000;
      const blocked = store.checkQuarantine('revit_plan_create', args);
      assert.equal(blocked?.code, 'call_quarantined');
      // Repeat call hits aged cache
      const beforeReads = readSpy.mock.callCount();
      assert.equal(store.checkQuarantine('revit_plan_create', args)?.code, 'call_quarantined');
      assert.equal(readSpy.mock.callCount(), beforeReads);
    }

    // 1. Deleting a cached file must immediately clear stale quarantine entries
    await seedAgedQuarantine();
    await fsp.rm(filePath);
    assert.equal(store.checkQuarantine('revit_plan_create', args), null);
    assert.equal(store.handle({ operation: 'list' }).total, 0);

    // 2. Corrupt JSON must immediately clear stale quarantine entries (even when aged >2s)
    await seedAgedQuarantine();
    await fsp.writeFile(filePath, '{corrupt json', 'utf8');
    fakeNowMs = maxStatMsCeil(filePath) + 5000;
    assert.equal(store.checkQuarantine('revit_plan_create', args), null);
    assert.equal(store.handle({ operation: 'list' }).total, 0);

    // 3. Valid JSON with non-array entries must immediately clear stale quarantine entries
    await seedAgedQuarantine();
    await fsp.writeFile(filePath, JSON.stringify({ schemaVersion: 1, entries: { not: 'an-array' } }), 'utf8');
    fakeNowMs = maxStatMsCeil(filePath) + 5000;
    assert.equal(store.checkQuarantine('revit_plan_create', args), null);
    assert.equal(store.handle({ operation: 'list' }).total, 0);

    // 4. Valid JSON null root must immediately clear stale quarantine entries
    await seedAgedQuarantine();
    await fsp.writeFile(filePath, 'null', 'utf8');
    fakeNowMs = maxStatMsCeil(filePath) + 5000;
    assert.equal(store.checkQuarantine('revit_plan_create', args), null);

    // 5. Replacing file with a directory must fail open and clear stale quarantine entries
    await seedAgedQuarantine();
    await fsp.rm(filePath);
    await fsp.mkdir(filePath);
    fakeNowMs = maxStatMsCeil(filePath) + 5000;
    assert.equal(store.checkQuarantine('revit_plan_create', args), null);
    assert.equal(store.handle({ operation: 'list' }).total, 0);

    // 6. Restoring a valid file after failure immediately works again
    await fsp.rm(filePath, { recursive: true, force: true });
    await seedAgedQuarantine();
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('2s racy-stat window, future timestamps, and saveEntries never cache unsafe same-tick writes', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'revit-rm-racy-'));
  try {
    const filePath = path.join(dir, 'repair-memory.json');
    const args = { operations: [{ operationType: 'delete_element', elementId: 42 }] };
    const fp = computeCallFingerprint('revit_plan_create', args);
    const store = createRepairMemoryStore(filePath);

    // 1. Same-tick external edits with identical byte length (real clock, <2s racy window)
    const baseJson = JSON.stringify({
      schemaVersion: 1,
      updatedAtUtc: '2026-12-15T00:00:00.000Z',
      entries: [makeEntry({
        shapeKey: 'bbbbbbbbbbbbbbbbbbbbbbbb',
        quarantined: false,
        quarantineReason: 'Same-tick test',
        quarantineAuthor: 'lead',
        callFingerprints: [fp]
      })]
    });
    const quarantinedJson = baseJson.replace('"quarantined":false', '"quarantined":true ');
    assert.equal(Buffer.byteLength(baseJson), Buffer.byteLength(quarantinedJson));

    await fsp.writeFile(filePath, baseJson, 'utf8');
    assert.equal(store.checkQuarantine('revit_plan_create', args), null);

    await fsp.writeFile(filePath, quarantinedJson, 'utf8');
    assert.equal(store.checkQuarantine('revit_plan_create', args)?.code, 'call_quarantined');

    await fsp.writeFile(filePath, baseJson, 'utf8');
    assert.equal(store.checkQuarantine('revit_plan_create', args), null);

    // 2. saveEntries() must NOT set cacheStatKey for 0ms-old writes
    const obs = store.handle({
      operation: 'observe',
      toolName: 'revit_plan_create',
      errorCode: 'racy_save',
      message: 'Failed during saveEntries test',
      callFingerprint: fp
    });
    store.handle({
      operation: 'quarantine',
      shapeKey: obs.entry.shapeKey,
      reason: 'Local quarantine via saveEntries',
      author: 'lead'
    });
    assert.equal(store.checkQuarantine('revit_plan_create', args)?.code, 'call_quarantined');

    // Immediately overwrite externally on the same tick with released state
    const onDisk = JSON.parse(await fsp.readFile(filePath, 'utf8'));
    onDisk.entries.forEach(e => { e.quarantined = false; });
    await fsp.writeFile(filePath, JSON.stringify(onDisk, null, 2), 'utf8');
    assert.equal(store.checkQuarantine('revit_plan_create', args), null);

    // 3. Controlled Date.now() boundary checks (aged >2s, 1.999s, future timestamp, exact 2.000s)
    await writeMemoryFile(filePath, [makeEntry({
      shapeKey: 'cccccccccccccccccccccccc',
      quarantined: true,
      quarantineReason: 'Boundary check',
      quarantineAuthor: 'lead',
      callFingerprints: [fp]
    })]);
    const baseMs = maxStatMsCeil(filePath);
    let fakeNowMs = baseMs + 5000;
    t.mock.method(Date, 'now', () => fakeNowMs);
    const readSpy = t.mock.method(fs, 'readFileSync');

    assert.equal(store.checkQuarantine('revit_plan_create', args)?.code, 'call_quarantined');
    assert.equal(store.checkQuarantine('revit_plan_create', args)?.code, 'call_quarantined');
    assert.equal(readSpy.mock.callCount(), 1, 'aged (>2s) file should hit stat cache');

    // 1.999s old (<2s window) must bypass cache and clear cacheStatKey
    fakeNowMs = baseMs + 1999;
    assert.equal(store.checkQuarantine('revit_plan_create', args)?.code, 'call_quarantined');
    assert.equal(store.checkQuarantine('revit_plan_create', args)?.code, 'call_quarantined');
    assert.equal(readSpy.mock.callCount(), 3, 'calls within <2s window must never hit cache');

    // Future mtime/ctime (clock skew) must bypass cache
    fakeNowMs = baseMs - 5000;
    assert.equal(store.checkQuarantine('revit_plan_create', args)?.code, 'call_quarantined');
    assert.equal(store.checkQuarantine('revit_plan_create', args)?.code, 'call_quarantined');
    assert.equal(readSpy.mock.callCount(), 5, 'future timestamps must bypass cache');

    // Exact >= 2.000s boundary becomes cacheable again
    fakeNowMs = baseMs + 2000;
    assert.equal(store.checkQuarantine('revit_plan_create', args)?.code, 'call_quarantined');
    assert.equal(store.checkQuarantine('revit_plan_create', args)?.code, 'call_quarantined');
    assert.equal(readSpy.mock.callCount(), 6, 'exact 2s boundary should cache after first read');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
