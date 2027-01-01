import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createBridgeSession, payloadContainsCredential } from '../bridge.mjs';

const PROTOCOL = 'revit-auto-2027-v2';
const TOKEN = 'synthetic-credential-token-for-bridge-scan-0123456789abcdef';

async function withLoopbackBridge(t, responder) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-cred-scan-'));
  const previousConfig = process.env.REVIT_AI_CONFIG;
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      const nl = buffer.indexOf('\n');
      if (nl < 0) return;
      const request = JSON.parse(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
      assert.equal(request.token, TOKEN);
      if (request.method === 'revit.bridge.info') {
        socket.end(JSON.stringify({
          protocol: PROTOCOL,
          ok: true,
          result: { protocol: PROTOCOL, confirmationMode: 'chat', features: [] }
        }) + '\n');
        return;
      }
      responder(request, socket);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const configPath = path.join(dir, 'bridge.json');
  await fs.writeFile(configPath, JSON.stringify({ port: server.address().port, token: TOKEN }));
  process.env.REVIT_AI_CONFIG = configPath;
  t.after(async () => {
    if (previousConfig === undefined) delete process.env.REVIT_AI_CONFIG;
    else process.env.REVIT_AI_CONFIG = previousConfig;
    for (const s of sockets) s.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  });
  return createBridgeSession(dir);
}

test('empty or non-string token fails closed', () => {
  for (const invalidToken of ['', null, undefined, 0, 123, false, {}, []]) {
    assert.equal(payloadContainsCredential({ protocol: PROTOCOL, ok: true, result: {} }, invalidToken), true);
    assert.equal(payloadContainsCredential(null, invalidToken), true);
    assert.equal(payloadContainsCredential('safe', invalidToken), true);
  }
});

test('unicode-escaped token in bridge wire JSON is caught after JSON.parse', async t => {
  const escapedToken = '\\u0073' + TOKEN.slice(1); // 's' -> \u0073
  const rawWire = `{"protocol":"${PROTOCOL}","ok":true,"result":{"detail":"leaked:${escapedToken}"}}`;
  assert.equal(rawWire.includes(TOKEN), false, 'raw wire intentionally hides literal token via \\u00XX');
  assert.equal(payloadContainsCredential(JSON.parse(rawWire), TOKEN), true);

  const session = await withLoopbackBridge(t, (_request, socket) => {
    socket.end(rawWire + '\n');
  });
  await assert.rejects(session.callRevit('revit.context.get'), error => {
    assert.equal(error.code, 'invalid_bridge_response');
    assert.match(error.message, /Credential-bearing bridge response refused/);
    assert.equal(JSON.stringify(error).includes(TOKEN), false);
    return true;
  });
});

test('token hidden in an object key is caught both directly and over bridge transport', async t => {
  assert.equal(payloadContainsCredential({ [TOKEN]: 1 }, TOKEN), true);
  assert.equal(payloadContainsCredential({ nested: { [`pre-${TOKEN}-post`]: false } }, TOKEN), true);

  const nullProto = Object.create(null);
  nullProto[`key-${TOKEN}`] = 'ok';
  assert.equal(payloadContainsCredential({ wrapper: nullProto }, TOKEN), true);

  const session = await withLoopbackBridge(t, (_request, socket) => {
    socket.end(JSON.stringify({
      protocol: PROTOCOL,
      ok: true,
      result: { metadata: { [`echo_${TOKEN}`]: 42 } }
    }) + '\n');
  });
  await assert.rejects(session.callRevit('revit.context.get'), error => {
    assert.equal(error.code, 'invalid_bridge_response');
    assert.match(error.message, /Credential-bearing bridge response refused/);
    return true;
  });
});

test('token in a root-level string payload is caught both directly and over bridge transport', async t => {
  assert.equal(payloadContainsCredential(TOKEN, TOKEN), true);
  assert.equal(payloadContainsCredential(`prefix-${TOKEN}-suffix`, TOKEN), true);
  assert.equal(payloadContainsCredential('harmless-root-string', TOKEN), false);

  const session = await withLoopbackBridge(t, (_request, socket) => {
    socket.end(JSON.stringify(`root-echo:${TOKEN}`) + '\n');
  });
  await assert.rejects(session.callRevit('revit.context.get'), error => {
    assert.equal(error.code, 'invalid_bridge_response');
    assert.match(error.message, /Credential-bearing bridge response refused/);
    return true;
  });
});

test('5,000-level deeply nested arrays and objects scan iteratively without stack overflow', () => {
  const depth = 5000;

  let deepCleanArray = ['clean-leaf'];
  let deepLeakArray = [`leaf-${TOKEN}`];
  for (let i = 0; i < depth; i++) {
    deepCleanArray = [deepCleanArray];
    deepLeakArray = [deepLeakArray];
  }
  assert.equal(payloadContainsCredential(deepCleanArray, TOKEN), false);
  assert.equal(payloadContainsCredential(deepLeakArray, TOKEN), true);

  let deepCleanObj = { leaf: 'clean' };
  let deepLeakKeyObj = { [`key-${TOKEN}`]: 1 };
  for (let i = 0; i < depth; i++) {
    deepCleanObj = { next: deepCleanObj };
    deepLeakKeyObj = { next: deepLeakKeyObj };
  }
  assert.equal(payloadContainsCredential(deepCleanObj, TOKEN), false);
  assert.equal(payloadContainsCredential(deepLeakKeyObj, TOKEN), true);
});

test('short-token primitive parity, special characters, __proto__ keys, and native rejections', async t => {
  // Short-token primitive parity (token.length <= 24)
  assert.equal(payloadContainsCredential({ count: 987654321 }, '7654'), true);
  assert.equal(payloadContainsCredential({ ok: false }, 'als'), true);
  assert.equal(payloadContainsCredential({ value: null }, 'null'), true);
  assert.equal(payloadContainsCredential(123456, '2345'), true);
  assert.equal(payloadContainsCredential(true, 'tru'), true);
  assert.equal(payloadContainsCredential(null, 'null'), true);
  assert.equal(payloadContainsCredential({ count: 987654321, ok: false, value: null }, 'missing'), false);

  // Real-length tokens (>= 40 chars) skip primitive stringification and still match strings/keys
  assert.equal(payloadContainsCredential({ count: 987654321, ok: false, value: null, list: [1, true, null, 'ok'] }, TOKEN), false);

  // Special JSON characters in token (quotes and backslashes)
  const specialToken = 'tok"with\\escapes-and-enough-length-0123456789abcdef';
  const parsedSpecial = JSON.parse(JSON.stringify({ nested: { note: `x-${specialToken}-y` } }));
  assert.equal(payloadContainsCredential(parsedSpecial, specialToken), true);

  // Own "__proto__" key from JSON.parse is scanned
  const protoPayload = JSON.parse(`{"__proto__":"${TOKEN}"}`);
  assert.equal(payloadContainsCredential(protoPayload, TOKEN), true);

  // Inherited prototype properties are ignored (matching JSON.stringify)
  const inherited = Object.create({ secret: TOKEN });
  inherited.safe = 'ok';
  assert.equal(payloadContainsCredential(inherited, TOKEN), false);

  // Native rejection echoing token is refused as credential-bearing
  const session = await withLoopbackBridge(t, (_request, socket) => {
    socket.end(JSON.stringify({
      protocol: PROTOCOL,
      ok: false,
      error: { code: 'native_error', message: `rejected with ${TOKEN}` }
    }) + '\n');
  });
  await assert.rejects(session.callRevit('revit.context.get'), error => {
    assert.equal(error.code, 'invalid_bridge_response');
    assert.match(error.message, /Credential-bearing bridge response refused/);
    return true;
  });
});
