import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import {
  DaemonUpdater,
  elfMatchesArch,
  parseArchLabel,
  readMarker,
  pruneOldInstalls,
} from '../../src/daemon/updater';
import type { DaemonUpdateMessage } from '../../src/shared/protocol';

/**
 * Build a fake daemon tarball on disk and return { bytes, sha256 }.
 * Shells out to `tar` so we get a real gzip with the shape the updater
 * expects: top-level versioned dir with bin/, dist/, node_modules/.
 */
function buildFakeTarball(
  version: string,
  arch: string,
  opts: {
    includeWatchdog?: boolean;
    nodeElfBytes?: Buffer;
    ptyElfBytes?: Buffer;
    /** Set false to omit required files for malformed-tree tests. */
    includeDaemonJs?: boolean;
    includeWs?: boolean;
    includePty?: boolean;
    includeNodeBin?: boolean;
  } = {},
): { bytes: Buffer; sha256: string; dirName: string } {
  const {
    includeWatchdog = true,
    nodeElfBytes,
    ptyElfBytes,
    includeDaemonJs = true,
    includeWs = true,
    includePty = true,
    includeNodeBin = true,
  } = opts;
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-fake-tgz-'));
  try {
    const dirName = `switchboard-daemon-${version}-${arch}`;
    const root = path.join(stage, dirName);
    fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(root, 'dist', 'daemon', 'daemon'), { recursive: true });
    fs.mkdirSync(path.join(root, 'node_modules', 'ws'), { recursive: true });
    fs.mkdirSync(path.join(root, 'node_modules', 'node-pty', 'build', 'Release'), { recursive: true });

    // node binary — write ELF bytes for the target arch (or an override).
    if (includeNodeBin) {
      const buf = nodeElfBytes ?? makeElfHeader(arch);
      fs.writeFileSync(path.join(root, 'bin', 'node'), buf);
      fs.chmodSync(path.join(root, 'bin', 'node'), 0o755);
    }
    if (includeWatchdog) {
      fs.writeFileSync(path.join(root, 'bin', 'switchboard-daemon-watchdog.sh'), '#!/bin/bash\nexit 0\n');
      fs.chmodSync(path.join(root, 'bin', 'switchboard-daemon-watchdog.sh'), 0o755);
    }
    if (includeDaemonJs) {
      fs.writeFileSync(path.join(root, 'dist', 'daemon', 'daemon', 'daemon.js'), '// stub\n');
    }
    if (includeWs) {
      fs.writeFileSync(path.join(root, 'node_modules', 'ws', 'index.js'), '// stub\n');
    }
    if (includePty) {
      const buf = ptyElfBytes ?? makeElfHeader(arch);
      fs.writeFileSync(path.join(root, 'node_modules', 'node-pty', 'build', 'Release', 'pty.node'), buf);
    }

    const out = path.join(stage, 'bundle.tar.gz');
    execFileSync('tar', ['-czf', out, '-C', stage, dirName]);
    const bytes = fs.readFileSync(out);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return { bytes, sha256, dirName };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/** Build a minimal ELF header that will match the given arch label. */
function makeElfHeader(arch: string): Buffer {
  const buf = Buffer.alloc(64);
  // ELF magic
  buf[0] = 0x7f; buf[1] = 0x45; buf[2] = 0x4c; buf[3] = 0x46;
  buf[4] = 2; // ELF64
  buf[5] = 1; // little endian
  buf[6] = 1; // ELF version
  // e_type (2 bytes) at 16, e_machine (2 bytes) at 18
  let eMachine: number;
  switch (arch) {
    case 'linux-x64': eMachine = 0x3e; break;
    case 'linux-arm64': eMachine = 0xb7; break;
    case 'linux-armv7l': eMachine = 0x28; break;
    default: eMachine = 0;
  }
  buf.writeUInt16LE(eMachine, 18);
  return buf;
}

function mkUpdater(tmpDir: string, overrides: Partial<ConstructorParameters<typeof DaemonUpdater>[0]> = {}) {
  const switchboardHome = path.join(tmpDir, 'home');
  const installRoot = path.join(tmpDir, 'install');
  fs.mkdirSync(switchboardHome, { recursive: true });
  fs.mkdirSync(installRoot, { recursive: true });
  return {
    updater: new DaemonUpdater({
      switchboardHome,
      installRoot,
      currentVersion: '0.5.0-rc.15',
      currentArch: 'linux-x64',
      ...overrides,
    }),
    switchboardHome,
    installRoot,
  };
}

function makeMessage(bytes: Buffer, sha256: string, version: string, arch: string): DaemonUpdateMessage {
  return {
    type: 'daemon:update',
    seq: 1,
    tarball: bytes.toString('base64'),
    sha256,
    targetVersion: version,
    targetArch: arch,
  };
}

describe('updater (Sprint 28)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-updater-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('parseArchLabel', () => {
    it('maps Linux arches to the shipped labels', () => {
      expect(parseArchLabel('linux', 'x64')).toBe('linux-x64');
      expect(parseArchLabel('linux', 'arm64')).toBe('linux-arm64');
      expect(parseArchLabel('linux', 'arm')).toBe('linux-armv7l');
    });

    it('falls through for non-Linux platforms', () => {
      expect(parseArchLabel('darwin', 'arm64')).toBe('darwin-arm64');
    });
  });

  describe('elfMatchesArch', () => {
    it('matches ELF64 x86-64 → linux-x64', () => {
      const p = path.join(tmpDir, 'bin');
      fs.writeFileSync(p, makeElfHeader('linux-x64'));
      expect(elfMatchesArch(p, 'linux-x64')).toBe(true);
      expect(elfMatchesArch(p, 'linux-arm64')).toBe(false);
    });

    it('matches ELF arm64 → linux-arm64', () => {
      const p = path.join(tmpDir, 'bin');
      fs.writeFileSync(p, makeElfHeader('linux-arm64'));
      expect(elfMatchesArch(p, 'linux-arm64')).toBe(true);
    });

    it('returns false for non-ELF files', () => {
      const p = path.join(tmpDir, 'bin');
      fs.writeFileSync(p, 'not an elf at all even though it is many bytes long enough');
      expect(elfMatchesArch(p, 'linux-x64')).toBe(false);
    });

    it('returns false for a missing file', () => {
      expect(elfMatchesArch(path.join(tmpDir, 'nope'), 'linux-x64')).toBe(false);
    });
  });

  describe('stageUpdate — happy path', () => {
    it('extracts, validates, swaps symlink, and writes marker', async () => {
      const { updater, switchboardHome, installRoot } = mkUpdater(tmpDir);
      // Seed an existing install so current points somewhere plausible.
      const currentDir = 'switchboard-daemon-0.5.0-rc.15-linux-x64';
      fs.mkdirSync(path.join(installRoot, currentDir), { recursive: true });
      fs.symlinkSync(currentDir, path.join(installRoot, 'current'));

      const { bytes, sha256 } = buildFakeTarball('0.5.0-rc.16', 'linux-x64');
      const result = await updater.stageUpdate(makeMessage(bytes, sha256, '0.5.0-rc.16', 'linux-x64'));

      expect(result).toEqual({ ok: true, version: '0.5.0-rc.16' });
      expect(fs.readlinkSync(path.join(installRoot, 'current'))).toBe('switchboard-daemon-0.5.0-rc.16-linux-x64');
      expect(fs.existsSync(path.join(installRoot, 'switchboard-daemon-0.5.0-rc.16-linux-x64', 'bin', 'node'))).toBe(true);

      const marker = readMarker(switchboardHome);
      expect(marker?.incoming).toBe('0.5.0-rc.16');
      expect(marker?.previous).toBe('0.5.0-rc.15');
      expect(marker?.previousDir).toBe(currentDir);
      expect(marker?.attempts).toBe(0);
      expect(marker?.status).toBeUndefined();
    });

    it('releases the lock on success so a second stage can proceed', async () => {
      const { updater, installRoot } = mkUpdater(tmpDir);
      fs.mkdirSync(path.join(installRoot, 'switchboard-daemon-0.5.0-rc.15-linux-x64'), { recursive: true });
      fs.symlinkSync('switchboard-daemon-0.5.0-rc.15-linux-x64', path.join(installRoot, 'current'));
      const { bytes: b1, sha256: s1 } = buildFakeTarball('0.5.0-rc.16', 'linux-x64');
      const r1 = await updater.stageUpdate(makeMessage(b1, s1, '0.5.0-rc.16', 'linux-x64'));
      expect(r1.ok).toBe(true);

      // Should be able to stage another one (updater itself moves forward from rc.15 → rc.16; we
      // simulate a fresh updater whose currentVersion is still 15 for simplicity).
      const { bytes: b2, sha256: s2 } = buildFakeTarball('0.5.0-rc.17', 'linux-x64');
      const r2 = await updater.stageUpdate(makeMessage(b2, s2, '0.5.0-rc.17', 'linux-x64'));
      expect(r2.ok).toBe(true);
    });
  });

  describe('stageUpdate — rejections', () => {
    it('rejects same-version', async () => {
      const { updater } = mkUpdater(tmpDir);
      const { bytes, sha256 } = buildFakeTarball('0.5.0-rc.15', 'linux-x64');
      const result = await updater.stageUpdate(makeMessage(bytes, sha256, '0.5.0-rc.15', 'linux-x64'));
      expect(result).toEqual({ ok: false, reason: 'same-version' });
    });

    it('rejects wrong-arch', async () => {
      const { updater } = mkUpdater(tmpDir);
      const { bytes, sha256 } = buildFakeTarball('0.5.0-rc.16', 'linux-arm64');
      const result = await updater.stageUpdate(makeMessage(bytes, sha256, '0.5.0-rc.16', 'linux-arm64'));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe('wrong-arch');
    });

    it('rejects checksum-mismatch', async () => {
      const { updater } = mkUpdater(tmpDir);
      const { bytes } = buildFakeTarball('0.5.0-rc.16', 'linux-x64');
      const result = await updater.stageUpdate(makeMessage(bytes, 'a'.repeat(64), '0.5.0-rc.16', 'linux-x64'));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe('checksum-mismatch');
    });

    it('rejects malformed-tree (missing daemon.js)', async () => {
      const { updater } = mkUpdater(tmpDir);
      const { bytes, sha256 } = buildFakeTarball('0.5.0-rc.16', 'linux-x64', { includeDaemonJs: false });
      const result = await updater.stageUpdate(makeMessage(bytes, sha256, '0.5.0-rc.16', 'linux-x64'));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('malformed-tree');
        expect(result.detail).toContain('daemon.js');
      }
    });

    it('rejects malformed-tree (missing watchdog)', async () => {
      const { updater } = mkUpdater(tmpDir);
      const { bytes, sha256 } = buildFakeTarball('0.5.0-rc.16', 'linux-x64', { includeWatchdog: false });
      const result = await updater.stageUpdate(makeMessage(bytes, sha256, '0.5.0-rc.16', 'linux-x64'));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe('malformed-tree');
    });

    it('rejects malformed-tree (wrong-arch ELF in bundle)', async () => {
      const { updater } = mkUpdater(tmpDir);
      // Build an arm64 bundle but label it x64 — the daemon's targetArch
      // check passes (x64 == x64) but the ELF validation catches it.
      const { bytes, sha256 } = buildFakeTarball('0.5.0-rc.16', 'linux-x64', {
        nodeElfBytes: makeElfHeader('linux-arm64'),
      });
      const result = await updater.stageUpdate(makeMessage(bytes, sha256, '0.5.0-rc.16', 'linux-x64'));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('malformed-tree');
        expect(result.detail).toContain('node is not linux-x64');
      }
    });
  });

  describe('stageUpdate — lock', () => {
    it('rejects update-in-progress when another lock is held by a live pid', async () => {
      const { updater, switchboardHome } = mkUpdater(tmpDir);
      const updatesDir = path.join(switchboardHome, 'updates');
      fs.mkdirSync(updatesDir, { recursive: true });
      fs.writeFileSync(path.join(updatesDir, '.lock'), String(process.pid));

      const { bytes, sha256 } = buildFakeTarball('0.5.0-rc.16', 'linux-x64');
      const result = await updater.stageUpdate(makeMessage(bytes, sha256, '0.5.0-rc.16', 'linux-x64'));
      expect(result).toEqual({ ok: false, reason: 'update-in-progress' });
    });

    it('releases the lock on rejection', async () => {
      const { updater, switchboardHome } = mkUpdater(tmpDir);
      const { bytes, sha256 } = buildFakeTarball('0.5.0-rc.15', 'linux-x64');
      // Same-version → rejection, but lock should be released.
      await updater.stageUpdate(makeMessage(bytes, sha256, '0.5.0-rc.15', 'linux-x64'));
      expect(fs.existsSync(path.join(switchboardHome, 'updates', '.lock'))).toBe(false);
    });

    it('cleans up a stale lock (dead pid) on startup', () => {
      const { updater, switchboardHome } = mkUpdater(tmpDir);
      const updatesDir = path.join(switchboardHome, 'updates');
      fs.mkdirSync(updatesDir, { recursive: true });
      // Pick a pid that is almost certainly not alive.
      fs.writeFileSync(path.join(updatesDir, '.lock'), '2147483646');
      updater.cleanupStaleLock();
      expect(fs.existsSync(path.join(updatesDir, '.lock'))).toBe(false);
    });

    it('leaves an active lock alone during cleanup', () => {
      const { updater, switchboardHome } = mkUpdater(tmpDir);
      const updatesDir = path.join(switchboardHome, 'updates');
      fs.mkdirSync(updatesDir, { recursive: true });
      fs.writeFileSync(path.join(updatesDir, '.lock'), String(process.pid));
      updater.cleanupStaleLock();
      expect(fs.existsSync(path.join(updatesDir, '.lock'))).toBe(true);
    });
  });

  describe('migrate install layout', () => {
    it('renames unversioned switchboard-daemon/ into a versioned dir and creates current symlink', async () => {
      const { updater, installRoot } = mkUpdater(tmpDir);
      // Seed the pre-Sprint-28 shape: unversioned dir, no current symlink.
      fs.mkdirSync(path.join(installRoot, 'switchboard-daemon'), { recursive: true });
      fs.writeFileSync(path.join(installRoot, 'switchboard-daemon', 'placeholder'), 'x');

      const { bytes, sha256 } = buildFakeTarball('0.5.0-rc.16', 'linux-x64');
      const result = await updater.stageUpdate(makeMessage(bytes, sha256, '0.5.0-rc.16', 'linux-x64'));
      expect(result.ok).toBe(true);

      // The legacy unversioned dir was moved into a versioned one.
      expect(fs.existsSync(path.join(installRoot, 'switchboard-daemon'))).toBe(false);
      expect(fs.existsSync(path.join(installRoot, 'switchboard-daemon-0.5.0-rc.15-linux-x64', 'placeholder'))).toBe(true);
      // current now points at the new version.
      expect(fs.readlinkSync(path.join(installRoot, 'current'))).toBe('switchboard-daemon-0.5.0-rc.16-linux-x64');
    });
  });

  describe('pruneOldInstalls', () => {
    it('keeps only the named targets and empties the updates scratch dir', () => {
      const switchboardHome = path.join(tmpDir, 'home');
      const installRoot = path.join(tmpDir, 'install');
      fs.mkdirSync(installRoot, { recursive: true });
      fs.mkdirSync(path.join(switchboardHome, 'updates', 'leftover'), { recursive: true });
      fs.mkdirSync(path.join(installRoot, 'switchboard-daemon-0.5.0-rc.14-linux-x64'));
      fs.mkdirSync(path.join(installRoot, 'switchboard-daemon-0.5.0-rc.15-linux-x64'));
      fs.mkdirSync(path.join(installRoot, 'switchboard-daemon-0.5.0-rc.16-linux-x64'));
      fs.symlinkSync('switchboard-daemon-0.5.0-rc.16-linux-x64', path.join(installRoot, 'current'));

      pruneOldInstalls(
        installRoot,
        switchboardHome,
        ['switchboard-daemon-0.5.0-rc.16-linux-x64', 'switchboard-daemon-0.5.0-rc.15-linux-x64'],
      );

      expect(fs.existsSync(path.join(installRoot, 'switchboard-daemon-0.5.0-rc.14-linux-x64'))).toBe(false);
      expect(fs.existsSync(path.join(installRoot, 'switchboard-daemon-0.5.0-rc.15-linux-x64'))).toBe(true);
      expect(fs.existsSync(path.join(installRoot, 'switchboard-daemon-0.5.0-rc.16-linux-x64'))).toBe(true);
      // scratch dir emptied
      expect(fs.existsSync(path.join(switchboardHome, 'updates', 'leftover'))).toBe(false);
      // current symlink preserved
      expect(fs.existsSync(path.join(installRoot, 'current'))).toBe(true);
    });
  });
});
