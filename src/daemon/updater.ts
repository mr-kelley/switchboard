/**
 * Daemon self-update staging module.
 *
 * Sprint 28: receives a base64-encoded tarball on the authenticated WSS,
 * verifies its SHA256, extracts it to a scratch directory, validates the
 * extracted tree (binary arch, required files), moves the validated tree
 * into the install root as a versioned directory, swaps the `current`
 * symlink atomically, writes an update marker, and returns. Boot-time
 * verification (60s self-attest timer + retention prune) lives in
 * daemon.ts.
 *
 * See `sprints/fleet/28-daemon-self-update.md` and
 * `specs/src/daemon/updater-spec.md`.
 */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type {
  DaemonUpdateMessage,
  DaemonUpdateRejectReason,
} from '../shared/protocol';

const execFileAsync = promisify(execFile);

export interface UpdaterOptions {
  /** The daemon's data dir — ~/.switchboard by default. Holds update-marker.json and updates/.lock. */
  switchboardHome: string;
  /** The install root — ~/.local/share/switchboard by default. Holds `current` + versioned dirs. */
  installRoot: string;
  /** The daemon's current running version (from package.json at startup). */
  currentVersion: string;
  /** The daemon's current running arch label (e.g. 'linux-arm64'). */
  currentArch: string;
}

export interface UpdateMarker {
  incoming: string;
  previous: string;
  previousDir: string;
  incomingDir: string;
  startedAt: string;
  attempts: number;
  status?: 'verified' | 'reverted';
  verifiedAt?: string;
  revertedAt?: string;
}

export type StageResult =
  | { ok: true; version: string }
  | { ok: false; reason: DaemonUpdateRejectReason; detail?: string };

/**
 * Map process.platform + process.arch to the arch label used in tarball
 * filenames and `targetArch` fields. Mirrors scripts/build-daemon-tarball.sh.
 */
export function parseArchLabel(platform: NodeJS.Platform, arch: string): string {
  if (platform !== 'linux') {
    return `${platform}-${arch}`;
  }
  switch (arch) {
    case 'x64': return 'linux-x64';
    case 'arm64': return 'linux-arm64';
    case 'arm': return 'linux-armv7l';
    default: return `linux-${arch}`;
  }
}

/**
 * ELF e_machine → arch label check. Reads the first 20 bytes of the file
 * and checks the ELF magic + e_machine field. Works for the three archs we
 * ship; returns false for anything we don't recognise or any non-ELF file.
 *
 * Rationale: we don't want to depend on the `file(1)` utility being
 * installed on every target. Checking the ELF header ourselves makes the
 * validator work on minimal server installs too.
 */
export function elfMatchesArch(filePath: string, archLabel: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    return false;
  }
  try {
    const buf = Buffer.alloc(20);
    const read = fs.readSync(fd, buf, 0, 20, 0);
    if (read < 20) return false;
    // ELF magic: 0x7f 'E' 'L' 'F'
    if (buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) {
      return false;
    }
    // e_machine is a 16-bit little-endian field at offset 18 for both
    // ELF32 and ELF64 (post the e_ident block).
    const eMachine = buf.readUInt16LE(18);
    switch (archLabel) {
      case 'linux-x64':     return eMachine === 0x3e; // EM_X86_64
      case 'linux-arm64':   return eMachine === 0xb7; // EM_AARCH64
      case 'linux-armv7l':  return eMachine === 0x28; // EM_ARM
      default:              return false;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Check whether the given pid is currently alive. kill(pid, 0) throws
 * ESRCH on a dead process and EPERM on a live one we don't own.
 */
function pidIsAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export class DaemonUpdater {
  private opts: UpdaterOptions;
  private lockFd: number | null = null;

  constructor(opts: UpdaterOptions) {
    this.opts = opts;
  }

  /** Paths derived from switchboardHome + installRoot. */
  private updatesDir(): string { return path.join(this.opts.switchboardHome, 'updates'); }
  private lockPath(): string { return path.join(this.updatesDir(), '.lock'); }
  private markerPath(): string { return path.join(this.opts.switchboardHome, 'update-marker.json'); }

  /**
   * Called from the daemon's startup. If a lockfile exists whose pid is
   * not alive, delete it — a prior updater crashed mid-stage.
   */
  cleanupStaleLock(): void {
    const lockPath = this.lockPath();
    if (!fs.existsSync(lockPath)) return;
    try {
      const raw = fs.readFileSync(lockPath, 'utf-8').trim();
      const pid = parseInt(raw, 10);
      if (!pidIsAlive(pid)) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // Unreadable lockfile is also stale — remove it.
      try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    }
  }

  /**
   * End-to-end stage of a daemon:update message. Returns ok:true once the
   * install tree has been swapped and the marker written; the caller
   * (daemon.ts) then exits cleanly and lets systemd Restart=always take it
   * from there. Returns ok:false on any rejection with a typed reason.
   */
  async stageUpdate(msg: DaemonUpdateMessage): Promise<StageResult> {
    // Step 0: acquire lock.
    const lockAcquired = this.acquireLock();
    if (!lockAcquired) {
      return { ok: false, reason: 'update-in-progress' };
    }

    try {
      // Step 2: same-version short-circuit.
      if (msg.targetVersion === this.opts.currentVersion) {
        return { ok: false, reason: 'same-version' };
      }

      // Step 3: arch match.
      if (msg.targetArch !== this.opts.currentArch) {
        return {
          ok: false,
          reason: 'wrong-arch',
          detail: `daemon arch is ${this.opts.currentArch}, payload targetArch is ${msg.targetArch}`,
        };
      }

      // Step 4: decode + sha256.
      let decoded: Buffer;
      try {
        decoded = Buffer.from(msg.tarball, 'base64');
      } catch {
        return { ok: false, reason: 'io-error', detail: 'base64 decode failed' };
      }
      const actualSha = createHash('sha256').update(decoded).digest('hex');
      if (actualSha !== msg.sha256) {
        return {
          ok: false,
          reason: 'checksum-mismatch',
          detail: `expected ${msg.sha256.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…`,
        };
      }

      // Step 5: extract to scratch.
      const incomingDir = `switchboard-daemon-${msg.targetVersion}-${msg.targetArch}`;
      const scratch = path.join(this.updatesDir(), incomingDir);
      try {
        if (fs.existsSync(scratch)) fs.rmSync(scratch, { recursive: true, force: true });
        fs.mkdirSync(scratch, { recursive: true });
        await this.extractTarball(decoded, scratch);
      } catch (err) {
        return {
          ok: false,
          reason: 'io-error',
          detail: `extract failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      // The tarball's top-level is the versioned dir; strip it so the scratch
      // dir itself contains bin/, dist/, node_modules/, ...
      const nestedTop = path.join(scratch, incomingDir);
      if (fs.existsSync(nestedTop) && fs.statSync(nestedTop).isDirectory()) {
        for (const entry of fs.readdirSync(nestedTop)) {
          fs.renameSync(path.join(nestedTop, entry), path.join(scratch, entry));
        }
        fs.rmdirSync(nestedTop);
      }

      // Step 6: validate.
      const validation = this.validateTree(scratch, msg.targetArch);
      if (!validation.ok) {
        return { ok: false, reason: 'malformed-tree', detail: validation.detail };
      }

      // Step 7: move into install root.
      try {
        fs.mkdirSync(this.opts.installRoot, { recursive: true });
      } catch { /* exists */ }
      const installed = path.join(this.opts.installRoot, incomingDir);
      if (fs.existsSync(installed)) {
        fs.rmSync(installed, { recursive: true, force: true });
      }
      try {
        fs.renameSync(scratch, installed);
      } catch (err) {
        // Cross-filesystem rename — fall back to copy+rm.
        try {
          fs.cpSync(scratch, installed, { recursive: true });
          fs.rmSync(scratch, { recursive: true, force: true });
        } catch (copyErr) {
          return {
            ok: false,
            reason: 'io-error',
            detail: `install move failed: ${copyErr instanceof Error ? copyErr.message : String(copyErr)}`,
          };
        }
      }

      // Step 8: migrate unversioned install if present.
      this.migrateInstallLayout();

      // Resolve the previous install (what current currently points at).
      const previousDir = this.readCurrentTarget() ?? `switchboard-daemon-${this.opts.currentVersion}-${this.opts.currentArch}`;

      // Step 9: write marker.
      const marker: UpdateMarker = {
        incoming: msg.targetVersion,
        previous: this.opts.currentVersion,
        previousDir,
        incomingDir,
        startedAt: new Date().toISOString(),
        attempts: 0,
      };
      fs.writeFileSync(this.markerPath(), JSON.stringify(marker, null, 2), 'utf-8');

      // Step 10: swap symlink atomically. rename(2) is atomic on POSIX.
      const currentPath = path.join(this.opts.installRoot, 'current');
      const stagingPath = path.join(this.opts.installRoot, 'current.new');
      try { fs.unlinkSync(stagingPath); } catch { /* ignore */ }
      fs.symlinkSync(incomingDir, stagingPath);
      fs.renameSync(stagingPath, currentPath);

      return { ok: true, version: msg.targetVersion };
    } finally {
      this.releaseLock();
    }
  }

  /**
   * Try to O_EXCL-create the lockfile holding our pid. Returns true on
   * success; false if another updater holds it (and its pid is alive).
   */
  private acquireLock(): boolean {
    try {
      fs.mkdirSync(this.updatesDir(), { recursive: true });
    } catch { /* exists */ }

    // Clean up a stale lock from a crashed prior attempt.
    this.cleanupStaleLock();

    try {
      this.lockFd = fs.openSync(this.lockPath(), 'wx');
      fs.writeSync(this.lockFd, String(process.pid));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw err;
    }
  }

  private releaseLock(): void {
    if (this.lockFd !== null) {
      try { fs.closeSync(this.lockFd); } catch { /* ignore */ }
      this.lockFd = null;
    }
    try { fs.unlinkSync(this.lockPath()); } catch { /* ignore */ }
  }

  /**
   * Shell out to `tar -xzf -` to extract a gzipped tarball from a Buffer.
   * Streams into tar's stdin. We depend on `tar` being available on every
   * Linux target, which is true for every distribution we care about.
   */
  private async extractTarball(bytes: Buffer, destDir: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      // Spawn tar directly so we can stream into stdin.
      const { spawn } = require('child_process') as typeof import('child_process');
      const tar = spawn('tar', ['-xzf', '-', '-C', destDir], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stderr = '';
      tar.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
      tar.on('error', reject);
      tar.on('close', (code: number) => {
        if (code === 0) resolve();
        else reject(new Error(`tar exited ${code}: ${stderr.trim()}`));
      });
      tar.stdin.end(bytes);
    });
  }

  /**
   * Check the extracted tree for the required files + correct arch on the
   * native binaries. Returns ok:true or ok:false with a human-readable detail.
   */
  private validateTree(root: string, targetArch: string): { ok: true } | { ok: false; detail: string } {
    const nodeBin = path.join(root, 'bin', 'node');
    const daemonJs = path.join(root, 'dist', 'daemon', 'daemon', 'daemon.js');
    const wsDir = path.join(root, 'node_modules', 'ws');
    const ptyNode = path.join(root, 'node_modules', 'node-pty', 'build', 'Release', 'pty.node');
    const watchdog = path.join(root, 'bin', 'switchboard-daemon-watchdog.sh');

    if (!fs.existsSync(nodeBin)) return { ok: false, detail: 'bin/node missing' };
    try {
      fs.accessSync(nodeBin, fs.constants.X_OK);
    } catch {
      return { ok: false, detail: 'bin/node not executable' };
    }
    if (!fs.existsSync(daemonJs)) return { ok: false, detail: 'dist/daemon/daemon/daemon.js missing' };
    if (!fs.existsSync(wsDir)) return { ok: false, detail: 'node_modules/ws missing' };
    if (!fs.existsSync(ptyNode)) return { ok: false, detail: 'node_modules/node-pty/build/Release/pty.node missing' };
    if (!fs.existsSync(watchdog)) return { ok: false, detail: 'bin/switchboard-daemon-watchdog.sh missing' };
    try {
      fs.accessSync(watchdog, fs.constants.X_OK);
    } catch {
      return { ok: false, detail: 'bin/switchboard-daemon-watchdog.sh not executable' };
    }
    if (!elfMatchesArch(nodeBin, targetArch)) {
      return { ok: false, detail: `bin/node is not ${targetArch}` };
    }
    if (!elfMatchesArch(ptyNode, targetArch)) {
      return { ok: false, detail: `pty.node is not ${targetArch}` };
    }
    return { ok: true };
  }

  /**
   * First-time migration from the pre-Sprint-28 install shape (unversioned
   * `switchboard-daemon/` with no `current` symlink) to the new shape.
   * Idempotent: a no-op when `current` already exists.
   */
  private migrateInstallLayout(): void {
    const currentPath = path.join(this.opts.installRoot, 'current');
    const legacy = path.join(this.opts.installRoot, 'switchboard-daemon');
    if (this.pathExistsOrSymlink(currentPath)) return;
    if (!fs.existsSync(legacy) || !fs.statSync(legacy).isDirectory()) return;

    const versioned = `switchboard-daemon-${this.opts.currentVersion}-${this.opts.currentArch}`;
    const versionedPath = path.join(this.opts.installRoot, versioned);
    if (!fs.existsSync(versionedPath)) {
      fs.renameSync(legacy, versionedPath);
    }
    const stagingPath = path.join(this.opts.installRoot, 'current.new');
    try { fs.unlinkSync(stagingPath); } catch { /* ignore */ }
    fs.symlinkSync(versioned, stagingPath);
    fs.renameSync(stagingPath, currentPath);
  }

  /** readlink the `current` symlink; returns the target basename or null. */
  private readCurrentTarget(): string | null {
    const currentPath = path.join(this.opts.installRoot, 'current');
    try {
      const target = fs.readlinkSync(currentPath);
      return path.basename(target);
    } catch {
      return null;
    }
  }

  /** lstat the path so symlinks (even dangling) are considered to exist. */
  private pathExistsOrSymlink(p: string): boolean {
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  }
}

// --- Marker helpers (used by daemon.ts for boot-time verification + retention) ---

export function readMarker(switchboardHome: string): UpdateMarker | null {
  const markerPath = path.join(switchboardHome, 'update-marker.json');
  if (!fs.existsSync(markerPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(markerPath, 'utf-8')) as UpdateMarker;
  } catch {
    return null;
  }
}

export function writeMarker(switchboardHome: string, marker: UpdateMarker): void {
  const markerPath = path.join(switchboardHome, 'update-marker.json');
  fs.writeFileSync(markerPath, JSON.stringify(marker, null, 2), 'utf-8');
}

export function clearMarker(switchboardHome: string): void {
  const markerPath = path.join(switchboardHome, 'update-marker.json');
  try { fs.unlinkSync(markerPath); } catch { /* ignore */ }
}

/**
 * Called after status: "verified" is written. Deletes any
 * switchboard-daemon-<v>-<arch>/ directory except `current`'s target and
 * the directly-previous dir recorded in the marker. Also empties the
 * updates/ scratch area.
 */
export function pruneOldInstalls(
  installRoot: string,
  switchboardHome: string,
  keepTargets: readonly string[],
): void {
  const keep = new Set(keepTargets);
  try {
    for (const name of fs.readdirSync(installRoot)) {
      if (!name.startsWith('switchboard-daemon-')) continue;
      if (keep.has(name)) continue;
      const full = path.join(installRoot, name);
      try {
        const stat = fs.lstatSync(full);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
          fs.rmSync(full, { recursive: true, force: true });
        }
      } catch { /* ignore */ }
    }
  } catch { /* installRoot missing is fine */ }

  // Also clean the scratch area — nothing in there should outlive a verified update.
  const updatesDir = path.join(switchboardHome, 'updates');
  try {
    for (const name of fs.readdirSync(updatesDir)) {
      if (name === '.lock') continue; // active lock (rare post-verify, but respect it)
      const full = path.join(updatesDir, name);
      try { fs.rmSync(full, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  } catch { /* updatesDir missing is fine */ }
}

// Re-export for convenience.
export { execFileAsync as __execFileAsyncForTesting };
