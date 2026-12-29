import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createBridgeSession } from '../bridge.mjs';
import { parseTransportMode } from '../bridge-targets.mjs';

test('parseTransportMode validates modes and fails closed on unknown values', () => {
  assert.equal(parseTransportMode(undefined), 'pipe_preferred');
  assert.equal(parseTransportMode(''), 'pipe_preferred');
  assert.equal(parseTransportMode('pipe_only'), 'pipe_only');
  assert.equal(parseTransportMode('tcp_only'), 'tcp_only');
  assert.throws(() => parseTransportMode('insecure_http'), { code: 'invalid_transport_mode' });
});

test('bridge session prefers Windows Named Pipe when valid sibling pipe descriptor matches bridge registration', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows Named Pipe test runs on win32');
    return;
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'revit-pipe-bridge-'));
  const token = 'p'.repeat(48);
  const pid = 88421;
  const revitYear = 2027;
  const targetId = `revit-${revitYear}-${pid}`;
  const start = '2026-12-29T06:00:00.0000000Z';
  const startedUtc = '2026-12-29T06:00:05.0000000Z';
  const nonce = randomBytes(8).toString('hex');
  const pipeName = `revit-auto-${revitYear}-${pid}-${nonce}`;
  let tcpHits = 0;
  let pipeHits = 0;

  const makeHandler = (counter) => (socket) => {
    let buf = '';
    socket.on('data', chunk => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx < 0) return;
      const req = JSON.parse(buf.slice(0, idx));
      if (req.token !== token) {
        socket.end(JSON.stringify({ protocol: 'revit-auto-2027-v2', ok: false, error: { code: 'unauthorized', message: 'bad token' } }) + '\n');
        return;
      }
      counter();
      const result = req.method === 'revit.bridge.info'
        ? { protocol: 'revit-auto-2027-v2', version: '6.5.0', pid, revitVersion: String(revitYear), targetId, processStartUtc: start, features: ['multi-instance-bridge-v1', 'named-pipe-bridge-v1'] }
        : { active: true, via: counter === incPipe ? 'named_pipe' : 'tcp' };
      socket.end(JSON.stringify({ protocol: 'revit-auto-2027-v2', ok: true, result }) + '\n');
    });
  };
  const incTcp = () => { tcpHits++; };
  const incPipe = () => { pipeHits++; };

  const tcpServer = net.createServer(makeHandler(incTcp));
  const pipeServer = net.createServer(makeHandler(incPipe));
  const prevTransport = process.env.REVIT_AUTO_TRANSPORT;
  const prevConfig = process.env.REVIT_AI_CONFIG;
  delete process.env.REVIT_AI_CONFIG;

  try {
    await new Promise(resolve => tcpServer.listen(0, '127.0.0.1', resolve));
    await new Promise(resolve => pipeServer.listen(`\\\\.\\pipe\\${pipeName}`, resolve));

    const tcpPort = tcpServer.address().port;
    await fs.writeFile(path.join(dir, `bridge-${revitYear}-${pid}.json`), JSON.stringify({
      schemaVersion: 1, targetId, port: tcpPort, token, pid, processStartUtc: start, revitYear, startedUtc,
    }));
    await fs.writeFile(path.join(dir, `pipe-${revitYear}-${pid}.json`), JSON.stringify({
      schemaVersion: 1, targetId, pipeName, token, pid, processStartUtc: start, revitYear, startedUtc,
    }));

    // 1. Default pipe_preferred uses Named Pipe without touching TCP!
    process.env.REVIT_AUTO_TRANSPORT = 'pipe_preferred';
    const session = createBridgeSession(dir);
    const targets = await session.listRevitTargets();
    assert.equal(targets.targets.length, 1);
    assert.equal(targets.targets[0].transport, 'named_pipe');
    const ctx = await session.callRevit('revit.context.get', {});
    assert.equal(ctx.via, 'named_pipe');
    assert.ok(pipeHits >= 2);
    assert.equal(tcpHits, 0);

    // 2. tcp_only forces loopback TCP
    process.env.REVIT_AUTO_TRANSPORT = 'tcp_only';
    const sessionTcp = createBridgeSession(dir);
    const ctxTcp = await sessionTcp.callRevit('revit.context.get', {});
    assert.equal(ctxTcp.via, 'tcp');
    assert.ok(tcpHits >= 2);
  } finally {
    if (prevTransport === undefined) delete process.env.REVIT_AUTO_TRANSPORT;
    else process.env.REVIT_AUTO_TRANSPORT = prevTransport;
    if (prevConfig !== undefined) process.env.REVIT_AI_CONFIG = prevConfig;
    await new Promise(resolve => pipeServer.close(resolve));
    await new Promise(resolve => tcpServer.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});
