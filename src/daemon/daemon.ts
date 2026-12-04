import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { loadConfig } from './config';
import { PtyManager } from './pty-manager';
import { IdleDetector } from './idle-detector';
import { OutputBuffer } from './output-buffer';
import { SessionStore } from './session-store';
import { QueuedPrompts } from './queued-prompts';
import { TransportServer, type ClientConnection } from './transport';
import {
  DaemonUpdater,
  parseArchLabel,
  readMarker,
  writeMarker,
  pruneOldInstalls,
  type UpdateMarker,
} from './updater';
import type { ClientMessage, DaemonUpdateMessage, SessionInfo } from '../shared/protocol';

/**
 * Read the shipped package.json version at runtime. In dev the daemon runs
 * from dist/daemon/daemon/daemon.js and the project root (3 levels up) holds
 * package.json. In prod the versioned install dir (switchboard-daemon-<v>-<arch>/)
 * holds a package.json copy — see scripts/build-daemon-tarball.sh. Falls back
 * to 'unknown' so a missing package.json never prevents the daemon from booting.
 */
function readDaemonVersion(): string {
  // From dist/daemon/daemon/daemon.js → ../../../package.json.
  const candidates = [
    path.resolve(__dirname, '..', '..', '..', 'package.json'),
    path.resolve(__dirname, '..', '..', 'package.json'),
  ];
  for (const p of candidates) {
    try {
      const pkg = JSON.parse(fs.readFileSync(p, 'utf-8'));
      if (typeof pkg.version === 'string') return pkg.version;
    } catch { /* try next */ }
  }
  return 'unknown';
}

export interface DaemonOptions {
  /** Override the verify timer duration; tests use a short value. */
  verifyTimerMs?: number;
  /** Override the install root; default follows ~/.local/share/switchboard. */
  installRoot?: string;
}

export class Daemon {
  private ptyManager: PtyManager;
  private idleDetector: IdleDetector;
  private buffers = new Map<string, OutputBuffer>();
  private spawnTimes = new Map<string, number>();
  private sessionStore: SessionStore;
  private queuedPrompts: QueuedPrompts;
  private transport: TransportServer;
  private config: ReturnType<typeof loadConfig>;
  private persistTimer: ReturnType<typeof setInterval> | null = null;
  private updater: DaemonUpdater;
  private version: string;
  private arch: string;
  /**
   * Set when a prior update was rolled back by the watchdog. Surfaced in
   * every auth:ok for this process's lifetime so the client can render the
   * amber on-rollback indicator. Cleared only by the next successful update.
   */
  private rollbackVersion?: string;
  private verifyTimer: ReturnType<typeof setTimeout> | null = null;
  private exiting = false;
  private readonly options: DaemonOptions;

  constructor(configPath?: string, options: DaemonOptions = {}) {
    this.config = loadConfig(configPath);
    this.options = options;
    this.version = readDaemonVersion();
    this.arch = parseArchLabel(process.platform, process.arch);

    const installRoot = options.installRoot
      ?? path.join(os.homedir(), '.local', 'share', 'switchboard');
    this.updater = new DaemonUpdater({
      switchboardHome: process.env.SWITCHBOARD_HOME || path.join(os.homedir(), '.switchboard'),
      installRoot,
      currentVersion: this.version,
      currentArch: this.arch,
    });
    this.updater.cleanupStaleLock();

    this.sessionStore = new SessionStore(this.config.sessionPersistPath);
    this.queuedPrompts = new QueuedPrompts(this.config.sessionPersistPath);

    // Idle detector fires status changes → broadcast to clients; fire queued prompts
    // on transition into needs-attention.
    this.idleDetector = new IdleDetector((sessionId, status) => {
      this.ptyManager.updateStatus(sessionId, status);
      this.transport.broadcast({
        type: 'session:status',
        sessionId,
        status,
      });

      if (status === 'needs-attention') {
        const queued = this.queuedPrompts.consume(sessionId);
        if (queued) {
          try {
            this.idleDetector.onInput(sessionId);
            this.ptyManager.write(sessionId, queued + '\r');
          } catch {
            // Session may have been closed before we got here
          }
          this.transport.broadcast({
            type: 'session:queue-updated',
            sessionId,
            text: null,
          });
        }
      }
    });

    // PTY manager
    this.ptyManager = new PtyManager();

    this.ptyManager.setOnData((sessionId, data) => {
      // Feed idle detector
      this.idleDetector.onOutput(sessionId, data);
      // Append to output buffer
      const buf = this.buffers.get(sessionId);
      if (buf) buf.append(data);
      // Stream to all connected clients
      this.transport.broadcast({
        type: 'session:data',
        sessionId,
        data,
      });
    });

    this.ptyManager.setOnExit((sessionId, exitCode) => {
      const spawnedAt = this.spawnTimes.get(sessionId);
      const durationMs = spawnedAt !== undefined ? Date.now() - spawnedAt : -1;
      this.spawnTimes.delete(sessionId);
      console.log(`[session:exit] id=${sessionId} code=${exitCode} durationMs=${durationMs}`);

      // Fast-fail: if the session exited within 2s with a non-zero code, the
      // spawned command almost certainly failed to launch (bad PATH, syntax
      // error, missing binary). Surface it as an error so the client shows
      // it in the banner, since the pane vanishes too fast to read.
      if (exitCode !== 0 && durationMs >= 0 && durationMs < 2000) {
        const buf = this.buffers.get(sessionId);
        const tail = buf ? buf.getAll().slice(-2000) : '';
        this.transport.broadcast({
          type: 'error',
          code: 'SESSION_EXITED_QUICKLY',
          message: tail
            ? `Session exited in ${durationMs}ms with code ${exitCode}: ${tail.trim()}`
            : `Session exited in ${durationMs}ms with code ${exitCode} (no output captured).`,
        });
      }

      this.idleDetector.removeSession(sessionId);
      this.queuedPrompts.removeSession(sessionId);
      this.transport.broadcast({
        type: 'session:closed',
        sessionId,
        exitCode,
      });
      // Keep buffer for a short period, then clean up
      setTimeout(() => {
        const buf = this.buffers.get(sessionId);
        if (buf) {
          buf.clear();
          this.buffers.delete(sessionId);
        }
      }, 5 * 60 * 1000); // 5 minutes
      this.persistSessions();
    });

    // Resolve any update marker from a prior install → rollback surfacing.
    this.resolveUpdateState();

    // Transport server (mTLS — server presents lab-CA-signed cert, requires
    // client cert also signed by the lab CA, extracts SAN FQDN as identity).
    const daemonId = randomUUID();
    this.transport = new TransportServer(
      {
        port: this.config.port,
        host: this.config.host,
        tls: {
          cert: this.config.tls.cert,
          key: this.config.tls.key,
          ca: this.config.tls.ca,
        },
        daemonId,
        hostname: os.hostname(),
        version: this.version,
        arch: this.arch,
        rollbackVersion: this.rollbackVersion,
      },
      (conn, msg) => this.handleMessage(conn, msg)
    );

    this.transport.setOnConnect((conn) => this.handleClientConnect(conn));
    this.transport.setOnDisconnect(() => {
      // No-op for now — sessions keep running
    });
  }

  async start(): Promise<void> {
    await this.transport.start();

    this.restoreSessions();

    // Periodic buffer persistence (every 60 seconds)
    this.persistTimer = setInterval(() => {
      for (const buf of this.buffers.values()) {
        buf.persistToDisk();
      }
    }, 60_000);

    console.log(`Switchboard daemon listening on ${this.config.host}:${this.config.port}`);
    console.log(`TLS cert dir: ${this.config.tls.dir}`);
    console.log(`inject-authorized clients: ${this.config.injectAllowedClients.length === 0 ? '(none)' : this.config.injectAllowedClients.join(', ')}`);
    console.log(`Daemon ready.`);
  }

  private restoreSessions(): void {
    const saved = this.sessionStore.load();
    if (saved.length === 0) return;
    let restored = 0;
    for (const s of saved) {
      try {
        const session = this.ptyManager.spawn({
          id: s.id,
          name: s.name,
          cwd: s.cwd,
          command: s.command,
        });
        this.idleDetector.addSession(session.id);
        const bufPath = `${this.config.sessionPersistPath.replace('sessions.json', '')}buffers/${session.id}.buf`;
        const buf = new OutputBuffer(this.config.scrollbackLimit, bufPath);
        this.buffers.set(session.id, buf);
        restored++;
      } catch (err) {
        console.warn(`Failed to restore session ${s.name} (${s.id}): ${err instanceof Error ? err.message : err}`);
      }
    }
    if (restored > 0) {
      console.log(`Restored ${restored} session${restored === 1 ? '' : 's'} from disk.`);
      this.persistSessions();
    }
  }

  async stop(): Promise<void> {
    if (this.persistTimer) {
      clearInterval(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.verifyTimer) {
      clearTimeout(this.verifyTimer);
      this.verifyTimer = null;
    }

    // Persist all buffers
    for (const buf of this.buffers.values()) {
      buf.persistToDisk();
    }

    this.ptyManager.closeAll();
    await this.transport.stop();
    console.log('Daemon stopped.');
  }

  /**
   * Called from the constructor. Inspects update-marker.json to decide:
   *  - status === 'reverted': we booted after a failed update. Surface
   *    marker.incoming as rollbackVersion on every auth:ok for this process.
   *  - status absent: we booted after a staged update and the watchdog did
   *    not revert us. Start a 60s timer that promotes the marker to
   *    status=verified and runs retention prune.
   *  - status === 'verified' or no marker: nothing to do.
   */
  private resolveUpdateState(): void {
    const marker = readMarker(this.getSwitchboardHome());
    if (!marker) return;

    if (marker.status === 'reverted') {
      this.rollbackVersion = marker.incoming;
      return;
    }

    if (marker.status === 'verified') {
      return;
    }

    // Unverified marker + we are running: schedule self-attestation.
    const ms = this.options.verifyTimerMs ?? 60_000;
    this.verifyTimer = setTimeout(() => this.verifyUpdate(marker), ms);
  }

  /**
   * Runs at T+verifyTimerMs after boot when an unverified marker was seen on
   * startup. Writes status=verified + verifiedAt and prunes older versioned
   * install dirs, keeping current's target and marker.previousDir.
   */
  private verifyUpdate(marker: UpdateMarker): void {
    if (this.exiting) return;
    const updated: UpdateMarker = {
      ...marker,
      status: 'verified',
      verifiedAt: new Date().toISOString(),
    };
    try {
      writeMarker(this.getSwitchboardHome(), updated);
      pruneOldInstalls(
        this.getInstallRoot(),
        this.getSwitchboardHome(),
        [marker.incomingDir, marker.previousDir],
      );
      console.log(`[update] verified ${marker.incoming}; pruned old installs`);
    } catch (err) {
      console.warn(`[update] verification failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  private getSwitchboardHome(): string {
    return process.env.SWITCHBOARD_HOME || path.join(os.homedir(), '.switchboard');
  }

  private getInstallRoot(): string {
    return this.options.installRoot
      ?? path.join(os.homedir(), '.local', 'share', 'switchboard');
  }

  /**
   * Visible for tests. Reflects the arch label the daemon reports on auth:ok.
   */
  getArch(): string {
    return this.arch;
  }

  getVersion(): string {
    return this.version;
  }

  getRollbackVersion(): string | undefined {
    return this.rollbackVersion;
  }

  private handleClientConnect(conn: ClientConnection): void {
    // Send session list with current queue state
    const sessions = this.ptyManager.getAll();
    this.transport.send(conn.id, {
      type: 'session:list',
      sessions,
      queuedPrompts: this.queuedPrompts.snapshot(),
    });

    // Replay buffers for each session
    for (const session of sessions) {
      const buf = this.buffers.get(session.id);
      if (!buf || buf.getLineCount() === 0) continue;

      this.transport.send(conn.id, {
        type: 'replay:begin',
        sessionId: session.id,
        totalBytes: buf.getTotalBytes(),
      });

      for (const chunk of buf.replayChunks(undefined, { sanitize: true })) {
        this.transport.send(conn.id, {
          type: 'replay:data',
          sessionId: session.id,
          data: chunk,
        });
      }

      this.transport.send(conn.id, {
        type: 'replay:end',
        sessionId: session.id,
      });
    }
  }

  private handleMessage(conn: ClientConnection, msg: ClientMessage): void {
    switch (msg.type) {
      case 'session:spawn':
        this.handleSpawn(conn, msg.name, msg.cwd, msg.command, msg.env);
        break;
      case 'session:input':
        this.handleInput(msg.sessionId, msg.data);
        break;
      case 'session:resize':
        this.handleResize(msg.sessionId, msg.cols, msg.rows);
        break;
      case 'session:close':
        this.handleClose(msg.sessionId);
        break;
      case 'session:rename':
        this.handleRename(msg.sessionId, msg.name);
        break;
      case 'session:list':
        this.transport.send(conn.id, {
          type: 'session:list',
          sessions: this.ptyManager.getAll(),
          queuedPrompts: this.queuedPrompts.snapshot(),
        });
        break;
      case 'session:queue-prompt':
        this.handleQueuePrompt(conn, msg.sessionId, msg.text);
        break;
      case 'session:clear-queue':
        this.handleClearQueue(msg.sessionId);
        break;
      case 'session:replay-request':
        this.handleReplayRequest(conn, msg.sessionId);
        break;
      case 'daemon:update':
        this.handleDaemonUpdate(conn, msg);
        break;
      default:
        this.transport.send(conn.id, {
          type: 'error',
          code: 'UNKNOWN_MESSAGE',
          message: `Unknown message type: ${(msg as { type: string }).type}`,
        });
    }
  }

  /**
   * Stage an incoming daemon:update, reply with staged or rejected, then —
   * on success — exit cleanly so systemd's Restart=always brings us back
   * from the new `current` symlink. See
   * sprints/fleet/28-daemon-self-update.md.
   */
  private async handleDaemonUpdate(conn: ClientConnection, msg: DaemonUpdateMessage): Promise<void> {
    console.log(`[daemon:update] from ${conn.clientIdentity}: target=${msg.targetVersion} arch=${msg.targetArch}`);
    const result = await this.updater.stageUpdate(msg);
    if (!result.ok) {
      console.warn(`[daemon:update] rejected: ${result.reason}${result.detail ? ` (${result.detail})` : ''}`);
      this.transport.send(conn.id, {
        type: 'daemon:update-rejected',
        reason: result.reason,
        detail: result.detail,
      });
      return;
    }

    this.transport.send(conn.id, {
      type: 'daemon:update-staged',
      version: result.version,
    });
    console.log(`[daemon:update] staged ${result.version}; exiting for systemd restart`);
    // Give the staged response a chance to flush before exit.
    this.exiting = true;
    setTimeout(() => {
      this.stop().finally(() => process.exit(0));
    }, 250);
  }

  private handleSpawn(
    conn: ClientConnection,
    name: string,
    cwd: string,
    command?: string,
    env?: Record<string, string>,
  ): void {
    // Fail loudly and cleanly when cwd doesn't exist on the target — node-pty's
    // behavior in that case has historically been to emit an unhandled event
    // that takes the daemon down. Validate first so we return a clear error.
    try {
      const st = fs.statSync(cwd);
      if (!st.isDirectory()) {
        this.transport.send(conn.id, {
          type: 'error',
          code: 'SPAWN_FAILED',
          message: `cwd is not a directory: ${cwd}`,
        });
        return;
      }
    } catch (err) {
      this.transport.send(conn.id, {
        type: 'error',
        code: 'SPAWN_FAILED',
        message: `cwd does not exist on this host: ${cwd}`,
      });
      return;
    }

    const envKeyCount = env ? Object.keys(env).length : 0;
    console.log(`[session:spawn] name=${JSON.stringify(name)} cwd=${cwd} command=${command ? JSON.stringify(command) : '(default shell)'}${envKeyCount > 0 ? ` env=${envKeyCount} keys` : ''}`);
    try {
      const session = this.ptyManager.spawn({ name, cwd, command, env });
      this.spawnTimes.set(session.id, Date.now());
      this.idleDetector.addSession(session.id);

      // Create output buffer
      const bufPath = `${this.config.sessionPersistPath.replace('sessions.json', '')}buffers/${session.id}.buf`;
      const buf = new OutputBuffer(this.config.scrollbackLimit, bufPath);
      this.buffers.set(session.id, buf);

      // Broadcast to all clients
      this.transport.broadcast({
        type: 'session:created',
        session,
      });

      this.persistSessions();
    } catch (err) {
      this.transport.send(conn.id, {
        type: 'error',
        code: 'SPAWN_FAILED',
        message: err instanceof Error ? err.message : 'Failed to spawn session',
      });
    }
  }

  private handleInput(sessionId: string, data: string): void {
    try {
      this.idleDetector.onInput(sessionId);
      this.ptyManager.write(sessionId, data);
    } catch {
      // Session may have been closed
    }
  }

  private handleResize(sessionId: string, cols: number, rows: number): void {
    try {
      this.ptyManager.resize(sessionId, cols, rows);
    } catch {
      // Ignore resize errors
    }
  }

  private handleClose(sessionId: string): void {
    try {
      this.idleDetector.removeSession(sessionId);
      this.ptyManager.close(sessionId);
      this.queuedPrompts.removeSession(sessionId);
      this.transport.broadcast({
        type: 'session:closed',
        sessionId,
      });
      const buf = this.buffers.get(sessionId);
      if (buf) {
        buf.clear();
        this.buffers.delete(sessionId);
      }
      this.persistSessions();
    } catch {
      // Session may already be closed
    }
  }

  private handleQueuePrompt(conn: ClientConnection, sessionId: string, text: string): void {
    const trimmed = text.trim();
    if (!trimmed) {
      this.transport.send(conn.id, {
        type: 'session:queue-rejected',
        sessionId,
        reason: 'Prompt is empty',
      });
      return;
    }
    const accepted = this.queuedPrompts.tryQueue(sessionId, trimmed);
    if (!accepted) {
      this.transport.send(conn.id, {
        type: 'session:queue-rejected',
        sessionId,
        reason: 'A prompt is already queued for this session',
      });
      return;
    }
    this.transport.broadcast({
      type: 'session:queue-updated',
      sessionId,
      text: trimmed,
    });
  }

  private handleReplayRequest(conn: ClientConnection, sessionId: string): void {
    if (!this.ptyManager.has(sessionId)) {
      this.transport.send(conn.id, {
        type: 'error',
        code: 'UNKNOWN_SESSION',
        message: `Replay requested for unknown session: ${sessionId}`,
      });
      return;
    }
    const buf = this.buffers.get(sessionId);
    const totalBytes = buf?.getTotalBytes() ?? 0;
    this.transport.send(conn.id, {
      type: 'replay:begin',
      sessionId,
      totalBytes,
    });
    if (buf && buf.getLineCount() > 0) {
      for (const chunk of buf.replayChunks(undefined, { sanitize: true })) {
        this.transport.send(conn.id, {
          type: 'replay:data',
          sessionId,
          data: chunk,
        });
      }
    }
    this.transport.send(conn.id, {
      type: 'replay:end',
      sessionId,
    });
  }

  private handleClearQueue(sessionId: string): void {
    if (!this.queuedPrompts.get(sessionId)) return;
    this.queuedPrompts.clear(sessionId);
    this.transport.broadcast({
      type: 'session:queue-updated',
      sessionId,
      text: null,
    });
  }

  private handleRename(sessionId: string, name: string): void {
    try {
      this.ptyManager.rename(sessionId, name);
      this.transport.broadcast({
        type: 'session:renamed',
        sessionId,
        name,
      });
      this.persistSessions();
    } catch {
      // Ignore
    }
  }

  private persistSessions(): void {
    const sessions = this.ptyManager.getAll();
    this.sessionStore.save(
      sessions.map((s) => ({ id: s.id, name: s.name, cwd: s.cwd, command: s.command }))
    );
  }
}

// --- CLI Entry Point ---

if (require.main === module) {
  // Safety net: log unhandled errors instead of silently exiting. node-pty
  // in particular can emit unexpected events for edge-case spawns; without
  // these handlers the daemon dies without leaving a trace.
  process.on('uncaughtException', (err) => {
    console.error('uncaughtException:', err instanceof Error ? err.stack : err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('unhandledRejection:', reason instanceof Error ? reason.stack : reason);
  });

  const daemon = new Daemon();

  process.on('SIGTERM', async () => {
    await daemon.stop();
    process.exit(0);
  });

  process.on('SIGINT', async () => {
    await daemon.stop();
    process.exit(0);
  });

  daemon.start().catch((err) => {
    console.error('Failed to start daemon:', err);
    process.exit(1);
  });
}
