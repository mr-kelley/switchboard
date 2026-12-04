import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';

/**
 * Shell-level tests for scripts/switchboard-daemon-watchdog.sh. Sprint 28.
 *
 * Fires the script via bash against a tmp SWITCHBOARD_HOME + INSTALL_ROOT,
 * seeded with a chosen marker + symlink state, and asserts the on-disk
 * result of each subcommand.
 */

const SCRIPT = path.resolve(__dirname, '..', '..', 'scripts', 'switchboard-daemon-watchdog.sh');

describe('switchboard-daemon-watchdog.sh', () => {
  let tmp: string;
  let home: string;
  let installRoot: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-watchdog-'));
    home = path.join(tmp, 'home');
    installRoot = path.join(tmp, 'install');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(installRoot, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function run(sub: 'pre-start' | 'post-stop', env: Record<string, string> = {}): void {
    execFileSync('bash', [SCRIPT, sub], {
      env: {
        ...process.env,
        SWITCHBOARD_HOME: home,
        INSTALL_ROOT: installRoot,
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  function marker(): Record<string, unknown> {
    const p = path.join(home, 'update-marker.json');
    if (!fs.existsSync(p)) return {} as Record<string, unknown>;
    return JSON.parse(fs.readFileSync(p, 'utf-8')) as Record<string, unknown>;
  }

  function writeMarker(contents: Record<string, unknown>): void {
    fs.writeFileSync(path.join(home, 'update-marker.json'), JSON.stringify(contents, null, 2));
  }

  it('pre-start is a no-op when no marker exists', () => {
    run('pre-start');
    expect(fs.existsSync(path.join(home, 'update-marker.json'))).toBe(false);
  });

  it('pre-start increments attempts from 0 to 1', () => {
    writeMarker({
      incoming: '0.5.0-rc.16',
      previous: '0.5.0-rc.15',
      previousDir: 'switchboard-daemon-0.5.0-rc.15-linux-x64',
      incomingDir: 'switchboard-daemon-0.5.0-rc.16-linux-x64',
      startedAt: '2026-12-04T00:00:00Z',
      attempts: 0,
    });
    run('pre-start');
    expect(marker().attempts).toBe(1);
    expect(marker().status).toBeUndefined();
  });

  it('pre-start reverts current symlink when attempts >= 2', () => {
    fs.mkdirSync(path.join(installRoot, 'switchboard-daemon-0.5.0-rc.15-linux-x64'), { recursive: true });
    fs.mkdirSync(path.join(installRoot, 'switchboard-daemon-0.5.0-rc.16-linux-x64'), { recursive: true });
    fs.symlinkSync('switchboard-daemon-0.5.0-rc.16-linux-x64', path.join(installRoot, 'current'));
    writeMarker({
      incoming: '0.5.0-rc.16',
      previous: '0.5.0-rc.15',
      previousDir: 'switchboard-daemon-0.5.0-rc.15-linux-x64',
      incomingDir: 'switchboard-daemon-0.5.0-rc.16-linux-x64',
      startedAt: '2026-12-04T00:00:00Z',
      attempts: 2,
    });
    run('pre-start');
    expect(fs.readlinkSync(path.join(installRoot, 'current'))).toBe('switchboard-daemon-0.5.0-rc.15-linux-x64');
    const m = marker();
    expect(m.status).toBe('reverted');
    expect(m.revertedAt).toBeTypeOf('string');
  });

  it('pre-start is a no-op when marker already has a status', () => {
    writeMarker({
      incoming: '0.5.0-rc.16',
      previous: '0.5.0-rc.15',
      previousDir: 'switchboard-daemon-0.5.0-rc.15-linux-x64',
      incomingDir: 'switchboard-daemon-0.5.0-rc.16-linux-x64',
      startedAt: '2026-12-04T00:00:00Z',
      attempts: 1,
      status: 'verified',
    });
    run('pre-start');
    // attempts unchanged.
    expect(marker().attempts).toBe(1);
    expect(marker().status).toBe('verified');
  });

  it('post-stop never mutates the marker', () => {
    const seed = {
      incoming: '0.5.0-rc.16',
      previous: '0.5.0-rc.15',
      previousDir: 'switchboard-daemon-0.5.0-rc.15-linux-x64',
      incomingDir: 'switchboard-daemon-0.5.0-rc.16-linux-x64',
      startedAt: '2026-12-04T00:00:00Z',
      attempts: 1,
    };
    writeMarker(seed);
    run('post-stop', { SERVICE_RESULT: 'success', EXIT_STATUS: '0' });
    expect(marker()).toEqual(seed);
  });

  it('corrupt marker JSON does not throw (defensive trap)', () => {
    fs.writeFileSync(path.join(home, 'update-marker.json'), 'not json at all');
    expect(() => run('pre-start')).not.toThrow();
    expect(() => run('post-stop')).not.toThrow();
  });

  it('exits 0 on an unknown subcommand', () => {
    expect(() => execFileSync('bash', [SCRIPT, 'bogus'], {
      env: { ...process.env, SWITCHBOARD_HOME: home, INSTALL_ROOT: installRoot },
      stdio: ['ignore', 'pipe', 'pipe'],
    })).not.toThrow();
  });
});
