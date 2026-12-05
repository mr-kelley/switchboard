import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';

/**
 * Shell-level tests for scripts/switchboard-appimage-revert.sh. Sprint 29.
 *
 * Fires the script via bash against a tmp marker + two placeholder
 * "AppImage" files, asserts the on-disk result.
 *
 * `--watch` with a tiny verify window lets us test the deadline path
 * without a real 30-second pause; the tests seed the marker status
 * before firing so we drive each branch deterministically.
 */

const SCRIPT = path.resolve(__dirname, '..', '..', 'scripts', 'switchboard-appimage-revert.sh');

describe('switchboard-appimage-revert.sh', () => {
  let tmp: string;
  let markerPath: string;
  let appImagePath: string;
  let previousPath: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-appimage-revert-'));
    markerPath = path.join(tmp, 'pending-update.json');
    appImagePath = path.join(tmp, 'Switchboard.AppImage');
    previousPath = path.join(tmp, 'previous.AppImage');
    fs.writeFileSync(appImagePath, 'NEW-APPIMAGE-CONTENT');
    fs.writeFileSync(previousPath, 'OLD-APPIMAGE-CONTENT');
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function run(sub: string, extraEnv: Record<string, string> = {}): void {
    execFileSync('bash', [SCRIPT, sub], {
      env: {
        ...process.env,
        APPIMAGE: appImagePath,
        SWITCHBOARD_PENDING_MARKER: markerPath,
        SWITCHBOARD_PREVIOUS_APPIMAGE: previousPath,
        SWITCHBOARD_VERIFY_BY_MS: '100',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  function writeMarker(contents: Record<string, unknown>): void {
    fs.writeFileSync(markerPath, JSON.stringify(contents, null, 2));
  }

  function marker(): Record<string, unknown> {
    if (!fs.existsSync(markerPath)) return {};
    return JSON.parse(fs.readFileSync(markerPath, 'utf-8')) as Record<string, unknown>;
  }

  it('--revert restores previous AppImage over $APPIMAGE', () => {
    writeMarker({
      status: 'swap-completed',
      targetVersion: '0.5.0-rc.16',
      previousVersion: '0.5.0-rc.15',
      previousAppImagePath: appImagePath,
      stagedAt: '2026-12-05T00:00:00Z',
    });
    run('--revert');
    expect(fs.readFileSync(appImagePath, 'utf-8')).toBe('OLD-APPIMAGE-CONTENT');
    const m = marker();
    expect(m.status).toBe('reverted');
    expect(m.revertedAt).toBeTypeOf('string');
  });

  it('--revert without a previous file is a safe no-op', () => {
    fs.unlinkSync(previousPath);
    writeMarker({
      status: 'swap-completed',
      targetVersion: '0.5.0-rc.16',
      previousVersion: '0.5.0-rc.15',
      previousAppImagePath: appImagePath,
      stagedAt: '2026-12-05T00:00:00Z',
    });
    expect(() => run('--revert')).not.toThrow();
    expect(fs.readFileSync(appImagePath, 'utf-8')).toBe('NEW-APPIMAGE-CONTENT');
  });

  it('--watch exits without reverting when marker becomes verified in time', () => {
    writeMarker({
      status: 'verified',
      targetVersion: '0.5.0-rc.16',
      previousVersion: '0.5.0-rc.15',
      previousAppImagePath: appImagePath,
      stagedAt: '2026-12-05T00:00:00Z',
    });
    run('--watch');
    expect(fs.readFileSync(appImagePath, 'utf-8')).toBe('NEW-APPIMAGE-CONTENT');
    expect(marker().status).toBe('verified');
  });

  it('--watch reverts when marker still says swap-completed after the window', () => {
    writeMarker({
      status: 'swap-completed',
      targetVersion: '0.5.0-rc.16',
      previousVersion: '0.5.0-rc.15',
      previousAppImagePath: appImagePath,
      stagedAt: '2026-12-05T00:00:00Z',
    });
    run('--watch');
    expect(fs.readFileSync(appImagePath, 'utf-8')).toBe('OLD-APPIMAGE-CONTENT');
    expect(marker().status).toBe('reverted');
  });

  it('corrupt marker JSON does not throw', () => {
    fs.writeFileSync(markerPath, 'not json at all');
    expect(() => run('--watch')).not.toThrow();
    expect(() => run('--revert')).not.toThrow();
  });

  it('exits 0 on an unknown subcommand', () => {
    expect(() => execFileSync('bash', [SCRIPT, 'bogus'], {
      env: {
        ...process.env,
        APPIMAGE: appImagePath,
        SWITCHBOARD_PENDING_MARKER: markerPath,
        SWITCHBOARD_PREVIOUS_APPIMAGE: previousPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })).not.toThrow();
  });
});
