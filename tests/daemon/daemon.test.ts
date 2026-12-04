import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { WebSocket } from 'ws';
import { Daemon } from '../../src/daemon/daemon';
import { parseArchLabel } from '../../src/daemon/updater';
import {
  deserializeMessage,
  type AuthOkMessage,
  type DaemonMessage,
  type DaemonUpdateMessage,
  type DaemonUpdateRejectedMessage,
} from '../../src/shared/protocol';

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'tls');
function pem(name: string): string {
  return fs.readFileSync(path.join(FIXTURES, name), 'utf-8');
}

describe('Daemon (integration, mTLS)', () => {
  let tmpDir: string;
  let daemon: Daemon;
  let port: number;
  const savedHome = process.env.SWITCHBOARD_HOME;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-daemon-'));
    port = 31000 + Math.floor(Math.random() * 10000);
    process.env.SWITCHBOARD_HOME = tmpDir;

    // Seed the tls dir at the well-known path (tmpDir/tls).
    const tlsDir = path.join(tmpDir, 'tls');
    fs.mkdirSync(tlsDir, { recursive: true });
    fs.copyFileSync(path.join(FIXTURES, 'server.crt'), path.join(tlsDir, 'server.crt'));
    fs.copyFileSync(path.join(FIXTURES, 'server.key'), path.join(tlsDir, 'server.key'));
    fs.copyFileSync(path.join(FIXTURES, 'ca.crt'), path.join(tlsDir, 'ca.crt'));

    // Write config with our test port.
    const cfgPath = path.join(tmpDir, 'daemon.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ port, host: '127.0.0.1' }));

    daemon = new Daemon(cfgPath);
    await daemon.start();
  }, 15000);

  afterAll(async () => {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (savedHome === undefined) delete process.env.SWITCHBOARD_HOME;
    else process.env.SWITCHBOARD_HOME = savedHome;
  });

  function connectAndReady(): Promise<{ ws: WebSocket; messages: DaemonMessage[] }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`wss://127.0.0.1:${port}`, {
        cert: pem('client.crt'),
        key: pem('client.key'),
        ca: pem('ca.crt'),
      });
      const messages: DaemonMessage[] = [];
      ws.on('message', (data) => {
        const msg = deserializeMessage(data.toString()) as DaemonMessage;
        messages.push(msg);
        // The daemon sends auth:ok then session:list on connect.
        if (msg.type === 'session:list') {
          resolve({ ws, messages });
        }
      });
      ws.on('error', reject);
    });
  }

  function waitForMessage(ws: WebSocket, type: string, timeout = 5000): Promise<DaemonMessage> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${type}`)), timeout);
      const handler = (data: Buffer): void => {
        const msg = deserializeMessage(data.toString()) as DaemonMessage;
        if (msg.type === type) {
          clearTimeout(timer);
          ws.removeListener('message', handler);
          resolve(msg);
        }
      };
      ws.on('message', handler);
    });
  }

  it('accepts an authorized client and returns empty session list', async () => {
    const { ws, messages } = await connectAndReady();
    expect(messages[0].type).toBe('auth:ok');
    expect(messages[1].type).toBe('session:list');
    expect((messages[1] as { sessions: unknown[] }).sessions).toEqual([]);
    ws.close();
  });

  it('spawns a session and streams output', async () => {
    const { ws } = await connectAndReady();

    const createdPromise = waitForMessage(ws, 'session:created');
    ws.send(JSON.stringify({
      type: 'session:spawn',
      seq: 2,
      name: 'test-session',
      cwd: os.tmpdir(),
    }));

    const created = await createdPromise;
    const sessionId = (created as { session: { id: string; name: string } }).session.id;
    expect(sessionId).toBeDefined();

    await waitForMessage(ws, 'session:data');

    const closedPromise = waitForMessage(ws, 'session:closed');
    ws.send(JSON.stringify({ type: 'session:close', seq: 3, sessionId }));
    await closedPromise;
    ws.close();
  }, 10000);

  it('returns UNKNOWN_SESSION on replay-request for a bogus id', async () => {
    const { ws } = await connectAndReady();
    const errorPromise = waitForMessage(ws, 'error');
    ws.send(JSON.stringify({ type: 'session:replay-request', seq: 2, sessionId: 'nonexistent-id' }));
    const err = await errorPromise;
    expect((err as { code: string }).code).toBe('UNKNOWN_SESSION');
    ws.close();
  }, 10000);

  it('auth:ok carries arch for Sprint 28 forward-compat', async () => {
    const { ws, messages } = await connectAndReady();
    const authOk = messages[0] as AuthOkMessage;
    expect(authOk.type).toBe('auth:ok');
    expect(authOk.arch).toBe(parseArchLabel(process.platform, process.arch));
    ws.close();
  });
});

/**
 * Sprint 28 — a separate daemon instance (fresh switchboardHome/installRoot
 * per test) so we can exercise update marker + rollback surfacing without
 * disturbing the shared instance above.
 */
describe('Daemon — Sprint 28 self-update', () => {
  const FIXTURES = path.join(__dirname, '..', 'fixtures', 'tls');

  let tmpDir: string;
  let daemon: Daemon;
  let port: number;
  const savedHome = process.env.SWITCHBOARD_HOME;

  async function startDaemon(options: { verifyTimerMs?: number; marker?: unknown } = {}): Promise<void> {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-daemon-s28-'));
    port = 31000 + Math.floor(Math.random() * 10000);
    process.env.SWITCHBOARD_HOME = tmpDir;

    const tlsDir = path.join(tmpDir, 'tls');
    fs.mkdirSync(tlsDir, { recursive: true });
    for (const f of ['server.crt', 'server.key', 'ca.crt']) {
      fs.copyFileSync(path.join(FIXTURES, f), path.join(tlsDir, f));
    }
    const cfgPath = path.join(tmpDir, 'daemon.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ port, host: '127.0.0.1' }));
    if (options.marker !== undefined) {
      fs.writeFileSync(path.join(tmpDir, 'update-marker.json'), JSON.stringify(options.marker));
    }
    const installRoot = path.join(tmpDir, 'install');
    fs.mkdirSync(installRoot, { recursive: true });
    daemon = new Daemon(cfgPath, { verifyTimerMs: options.verifyTimerMs, installRoot });
    await daemon.start();
  }

  afterEach(async () => {
    if (daemon) await daemon.stop();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    if (savedHome === undefined) delete process.env.SWITCHBOARD_HOME;
    else process.env.SWITCHBOARD_HOME = savedHome;
  });

  function pem(name: string): string {
    return fs.readFileSync(path.join(FIXTURES, name), 'utf-8');
  }

  function connect(): Promise<{ ws: WebSocket; authOk: AuthOkMessage }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`wss://127.0.0.1:${port}`, {
        cert: pem('client.crt'),
        key: pem('client.key'),
        ca: pem('ca.crt'),
      });
      ws.on('message', (data) => {
        const msg = deserializeMessage(data.toString()) as DaemonMessage;
        if (msg.type === 'auth:ok') resolve({ ws, authOk: msg as AuthOkMessage });
      });
      ws.on('error', reject);
    });
  }

  function waitForMessage(ws: WebSocket, type: string, timeout = 5000): Promise<DaemonMessage> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${type}`)), timeout);
      const handler = (data: Buffer): void => {
        const msg = deserializeMessage(data.toString()) as DaemonMessage;
        if (msg.type === type) {
          clearTimeout(timer);
          ws.removeListener('message', handler);
          resolve(msg);
        }
      };
      ws.on('message', handler);
    });
  }

  it('surfaces rollbackVersion on auth:ok when marker status is reverted', async () => {
    await startDaemon({
      marker: {
        incoming: '0.5.0-rc.16',
        previous: '0.5.0-rc.15',
        previousDir: 'switchboard-daemon-0.5.0-rc.15-linux-x64',
        incomingDir: 'switchboard-daemon-0.5.0-rc.16-linux-x64',
        startedAt: new Date().toISOString(),
        attempts: 2,
        status: 'reverted',
        revertedAt: new Date().toISOString(),
      },
    });
    const { ws, authOk } = await connect();
    expect(authOk.rollbackVersion).toBe('0.5.0-rc.16');
    ws.close();
  });

  it('does not surface rollbackVersion when marker status is verified', async () => {
    await startDaemon({
      marker: {
        incoming: '0.5.0-rc.16',
        previous: '0.5.0-rc.15',
        previousDir: 'switchboard-daemon-0.5.0-rc.15-linux-x64',
        incomingDir: 'switchboard-daemon-0.5.0-rc.16-linux-x64',
        startedAt: new Date().toISOString(),
        attempts: 0,
        status: 'verified',
      },
    });
    const { ws, authOk } = await connect();
    expect(authOk.rollbackVersion).toBeUndefined();
    ws.close();
  });

  it('self-attests an unverified marker on the verify timer', async () => {
    await startDaemon({
      verifyTimerMs: 50,
      marker: {
        incoming: '0.5.0-rc.16',
        previous: '0.5.0-rc.15',
        previousDir: 'switchboard-daemon-0.5.0-rc.15-linux-x64',
        incomingDir: 'switchboard-daemon-0.5.0-rc.16-linux-x64',
        startedAt: new Date().toISOString(),
        attempts: 1,
      },
    });
    // Wait for the verify timer to fire.
    await new Promise((r) => setTimeout(r, 200));
    const marker = JSON.parse(fs.readFileSync(path.join(tmpDir, 'update-marker.json'), 'utf-8'));
    expect(marker.status).toBe('verified');
    expect(marker.verifiedAt).toBeTypeOf('string');
  });

  it('rejects a daemon:update with same-version', async () => {
    await startDaemon();
    const { ws } = await connect();
    const bytes = Buffer.from('ignored');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const msg: DaemonUpdateMessage = {
      type: 'daemon:update',
      seq: 10,
      tarball: bytes.toString('base64'),
      sha256,
      targetVersion: daemon.getVersion(),
      targetArch: daemon.getArch(),
    };
    const rejected = waitForMessage(ws, 'daemon:update-rejected') as Promise<DaemonUpdateRejectedMessage>;
    ws.send(JSON.stringify(msg));
    const r = await rejected;
    expect(r.reason).toBe('same-version');
    ws.close();
  });

  it('rejects a daemon:update with wrong-arch', async () => {
    await startDaemon();
    const { ws } = await connect();
    const wrongArch = daemon.getArch() === 'linux-x64' ? 'linux-arm64' : 'linux-x64';
    const bytes = Buffer.from('ignored');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const msg: DaemonUpdateMessage = {
      type: 'daemon:update',
      seq: 10,
      tarball: bytes.toString('base64'),
      sha256,
      targetVersion: '99.99.99',
      targetArch: wrongArch,
    };
    const rejected = waitForMessage(ws, 'daemon:update-rejected') as Promise<DaemonUpdateRejectedMessage>;
    ws.send(JSON.stringify(msg));
    const r = await rejected;
    expect(r.reason).toBe('wrong-arch');
    ws.close();
  });
});

