import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { ClientUpdater, __test_internals } from '../../src/main/client-updater';
import type { AssetInfo, ReleaseInfo } from '../../src/shared/release-types';
import type { GithubReleasesClient } from '../../src/main/github-releases-client';

vi.mock('electron', () => ({
  app: {
    getVersion: () => '0.5.0-rc.15',
    getAppPath: () => '/nonexistent',
    quit: vi.fn(),
  },
}));

function fakeRelease(version: string, assetName: string, digest?: string, size = 100): ReleaseInfo {
  const asset: AssetInfo = {
    name: assetName,
    size,
    contentType: 'application/x-executable',
    downloadUrl: `https://example.com/${assetName}`,
    digest,
  };
  return { tag: `v${version}`, version, publishedAt: '2026-12-05T00:00:00Z', assets: [asset] };
}

function makeReleasesStub(release: ReleaseInfo): GithubReleasesClient {
  return {
    latest: async () => release,
    listSince: async () => [release],
    releaseByTag: async () => release,
    clearCache: () => undefined,
  };
}

describe('ClientUpdater', () => {
  let tmp: string;
  let cacheDir: string;
  let appImagePath: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-client-updater-'));
    cacheDir = path.join(tmp, 'cache');
    appImagePath = path.join(tmp, 'Switchboard.AppImage');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(appImagePath, 'OLD-APPIMAGE', { mode: 0o755 });
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe('isSelfUpdateable', () => {
    it('returns false when appImagePath is unset', () => {
      const u = new ClientUpdater({ appImagePath: undefined, cacheDir });
      expect(u.isSelfUpdateable()).toBe(false);
    });

    it('returns true for a writable AppImage path', () => {
      const u = new ClientUpdater({ appImagePath, cacheDir });
      expect(u.isSelfUpdateable()).toBe(true);
    });

    it('returns false when the AppImage is not writable', () => {
      fs.chmodSync(appImagePath, 0o444);
      const u = new ClientUpdater({ appImagePath, cacheDir });
      expect(u.isSelfUpdateable()).toBe(false);
    });
  });

  describe('resolveAvailable', () => {
    it('returns null when not self-updateable', async () => {
      const u = new ClientUpdater({ appImagePath: undefined, cacheDir, currentVersion: '0.5.0-rc.15' });
      const release = fakeRelease('0.5.0-rc.16', 'Switchboard-0.5.0-rc.16.AppImage');
      u.setReleasesClient(makeReleasesStub(release));
      expect(await u.resolveAvailable()).toBeNull();
    });

    it('returns null when latest is not newer', async () => {
      const u = new ClientUpdater({ appImagePath, cacheDir, currentVersion: '0.5.0-rc.17', currentArch: 'x64' });
      u.setReleasesClient(makeReleasesStub(fakeRelease('0.5.0-rc.16', 'Switchboard-0.5.0-rc.16.AppImage')));
      expect(await u.resolveAvailable()).toBeNull();
    });

    it('returns the release when a newer version has a matching asset', async () => {
      const u = new ClientUpdater({ appImagePath, cacheDir, currentVersion: '0.5.0-rc.15', currentArch: 'x64' });
      u.setReleasesClient(makeReleasesStub(fakeRelease('0.5.0-rc.16', 'Switchboard-0.5.0-rc.16.AppImage')));
      const avail = await u.resolveAvailable();
      expect(avail?.release.version).toBe('0.5.0-rc.16');
      expect(avail?.asset.name).toBe('Switchboard-0.5.0-rc.16.AppImage');
    });

    it('returns null when no AppImage asset matches the current arch', async () => {
      const u = new ClientUpdater({ appImagePath, cacheDir, currentVersion: '0.5.0-rc.15', currentArch: 'arm64' });
      u.setReleasesClient(makeReleasesStub(fakeRelease('0.5.0-rc.16', 'Switchboard-0.5.0-rc.16.AppImage')));
      expect(await u.resolveAvailable()).toBeNull();
    });

    it('matches arm64 asset for arm64 arch', async () => {
      const u = new ClientUpdater({ appImagePath, cacheDir, currentVersion: '0.5.0-rc.15', currentArch: 'arm64' });
      u.setReleasesClient(makeReleasesStub(fakeRelease('0.5.0-rc.16', 'Switchboard-0.5.0-rc.16-arm64.AppImage')));
      const avail = await u.resolveAvailable();
      expect(avail?.asset.name).toBe('Switchboard-0.5.0-rc.16-arm64.AppImage');
    });
  });

  describe('triggerUpdate', () => {
    it('downloads, verifies checksum, writes marker, performs swap, and relaunches', async () => {
      const body = Buffer.from('NEW-APPIMAGE-CONTENT');
      const digest = crypto.createHash('sha256').update(body).digest('hex');
      const release = fakeRelease('0.5.0-rc.16', 'Switchboard-0.5.0-rc.16.AppImage', `sha256:${digest}`, body.length);

      const fetchImpl = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        body: { getReader: () => {
          let sent = false;
          return {
            read: async () => sent ? { done: true, value: undefined } : (sent = true, { done: false, value: body }),
          };
        } },
      });
      const relaunch = vi.fn();
      const spawnWatchdog = vi.fn(() => null);

      const u = new ClientUpdater({
        appImagePath, cacheDir,
        currentVersion: '0.5.0-rc.15', currentArch: 'x64',
        releasesClient: makeReleasesStub(release),
        fetchImpl: fetchImpl as unknown as typeof fetch,
        relaunchAppImage: relaunch,
        spawnWatchdog,
      });

      await u.triggerUpdate();

      expect(fs.readFileSync(appImagePath, 'utf-8')).toBe('NEW-APPIMAGE-CONTENT');
      expect(fs.existsSync(path.join(cacheDir, 'previous.AppImage'))).toBe(true);
      expect(fs.readFileSync(path.join(cacheDir, 'previous.AppImage'), 'utf-8')).toBe('OLD-APPIMAGE');
      const marker = JSON.parse(fs.readFileSync(path.join(cacheDir, 'pending-update.json'), 'utf-8'));
      expect(marker.status).toBe('swap-completed');
      expect(marker.targetVersion).toBe('0.5.0-rc.16');
      expect(marker.previousVersion).toBe('0.5.0-rc.15');
      expect(relaunch).toHaveBeenCalledWith(appImagePath, []);
      expect(spawnWatchdog).toHaveBeenCalled();
    });

    it('rejects when the downloaded SHA256 does not match the asset digest', async () => {
      const body = Buffer.from('NEW-APPIMAGE-CONTENT');
      const wrongDigest = 'sha256:' + 'a'.repeat(64);
      const release = fakeRelease('0.5.0-rc.16', 'Switchboard-0.5.0-rc.16.AppImage', wrongDigest, body.length);

      const fetchImpl = vi.fn().mockResolvedValue({
        ok: true, status: 200,
        body: { getReader: () => {
          let sent = false;
          return {
            read: async () => sent ? { done: true, value: undefined } : (sent = true, { done: false, value: body }),
          };
        } },
      });

      const u = new ClientUpdater({
        appImagePath, cacheDir,
        currentVersion: '0.5.0-rc.15', currentArch: 'x64',
        releasesClient: makeReleasesStub(release),
        fetchImpl: fetchImpl as unknown as typeof fetch,
        relaunchAppImage: vi.fn(),
        spawnWatchdog: vi.fn(() => null),
      });

      await expect(u.triggerUpdate()).rejects.toThrow(/SHA256/);
      expect(fs.existsSync(path.join(cacheDir, 'pending-update.json'))).toBe(false);
      expect(fs.readFileSync(appImagePath, 'utf-8')).toBe('OLD-APPIMAGE');
    });

    it('rejects when self-updateable is false', async () => {
      const u = new ClientUpdater({ appImagePath: undefined, cacheDir, currentVersion: '0.5.0-rc.15' });
      await expect(u.triggerUpdate()).rejects.toThrow(/self-update/i);
    });

    it('rejects a release that is not newer than currentVersion', async () => {
      const u = new ClientUpdater({
        appImagePath, cacheDir,
        currentVersion: '0.5.0-rc.16', currentArch: 'x64',
        releasesClient: makeReleasesStub(fakeRelease('0.5.0-rc.16', 'Switchboard-0.5.0-rc.16.AppImage')),
      });
      await expect(u.triggerUpdate()).rejects.toThrow(/not newer/);
    });

    it('rejects when no AppImage asset matches the current arch', async () => {
      const u = new ClientUpdater({
        appImagePath, cacheDir,
        currentVersion: '0.5.0-rc.15', currentArch: 'arm64',
        releasesClient: makeReleasesStub(fakeRelease('0.5.0-rc.16', 'Switchboard-0.5.0-rc.16.AppImage')),
      });
      await expect(u.triggerUpdate()).rejects.toThrow(/AppImage asset/);
    });

    it('rejects when an update is already in progress', async () => {
      fs.writeFileSync(path.join(cacheDir, 'pending-update.json'), JSON.stringify({
        status: 'pending',
        targetVersion: '0.5.0-rc.16',
        previousVersion: '0.5.0-rc.15',
        previousAppImagePath: appImagePath,
        stagedAt: '2026-12-05T00:00:00Z',
      }));
      const u = new ClientUpdater({
        appImagePath, cacheDir,
        currentVersion: '0.5.0-rc.15', currentArch: 'x64',
        releasesClient: makeReleasesStub(fakeRelease('0.5.0-rc.16', 'Switchboard-0.5.0-rc.16.AppImage')),
      });
      await expect(u.triggerUpdate()).rejects.toThrow(/in progress/);
    });
  });

  describe('applyPendingUpdate', () => {
    it('is a no-op when no marker exists', () => {
      const u = new ClientUpdater({ appImagePath, cacheDir, currentVersion: '0.5.0-rc.15' });
      expect(u.applyPendingUpdate()).toBeNull();
    });

    it('promotes swap-completed to verified when the current version matches target', () => {
      fs.writeFileSync(path.join(cacheDir, 'pending-update.json'), JSON.stringify({
        status: 'swap-completed',
        targetVersion: '0.5.0-rc.16',
        previousVersion: '0.5.0-rc.15',
        previousAppImagePath: appImagePath,
        stagedAt: '2026-12-05T00:00:00Z',
        swappedAt: '2026-12-05T00:00:01Z',
        verifyBy: '2026-12-05T00:00:30Z',
      }));
      const u = new ClientUpdater({ appImagePath, cacheDir, currentVersion: '0.5.0-rc.16' });
      const result = u.applyPendingUpdate();
      expect(result?.status).toBe('verified');
      expect(result?.verifiedAt).toBeTypeOf('string');
    });

    it('surfaces reverted marker untouched', () => {
      const marker = {
        status: 'reverted' as const,
        targetVersion: '0.5.0-rc.16',
        previousVersion: '0.5.0-rc.15',
        previousAppImagePath: appImagePath,
        stagedAt: '2026-12-05T00:00:00Z',
        revertedAt: '2026-12-05T00:00:35Z',
      };
      fs.writeFileSync(path.join(cacheDir, 'pending-update.json'), JSON.stringify(marker));
      const u = new ClientUpdater({ appImagePath, cacheDir, currentVersion: '0.5.0-rc.15' });
      const result = u.applyPendingUpdate();
      expect(result?.status).toBe('reverted');
      expect(result?.targetVersion).toBe('0.5.0-rc.16');
    });

    it('keeps swap-completed when the current version does not match target', () => {
      fs.writeFileSync(path.join(cacheDir, 'pending-update.json'), JSON.stringify({
        status: 'swap-completed',
        targetVersion: '0.5.0-rc.16',
        previousVersion: '0.5.0-rc.15',
        previousAppImagePath: appImagePath,
        stagedAt: '2026-12-05T00:00:00Z',
      }));
      const u = new ClientUpdater({ appImagePath, cacheDir, currentVersion: '0.5.0-rc.15' });
      const result = u.applyPendingUpdate();
      expect(result?.status).toBe('swap-completed');
    });

    it('performs the swap when marker is pending and pending file exists', () => {
      fs.writeFileSync(path.join(cacheDir, 'pending-update.AppImage'), 'NEW-APPIMAGE', { mode: 0o755 });
      fs.writeFileSync(path.join(cacheDir, 'pending-update.json'), JSON.stringify({
        status: 'pending',
        targetVersion: '0.5.0-rc.16',
        previousVersion: '0.5.0-rc.15',
        previousAppImagePath: appImagePath,
        downloadedPath: path.join(cacheDir, 'pending-update.AppImage'),
        stagedAt: '2026-12-05T00:00:00Z',
      }));
      const relaunch = vi.fn();
      const u = new ClientUpdater({
        appImagePath, cacheDir,
        currentVersion: '0.5.0-rc.15',
        relaunchAppImage: relaunch,
        spawnWatchdog: vi.fn(() => null),
      });
      const result = u.applyPendingUpdate();
      expect(result?.status).toBe('swap-completed');
      expect(fs.readFileSync(appImagePath, 'utf-8')).toBe('NEW-APPIMAGE');
      expect(fs.readFileSync(path.join(cacheDir, 'previous.AppImage'), 'utf-8')).toBe('OLD-APPIMAGE');
      expect(relaunch).toHaveBeenCalledWith(appImagePath, []);
    });

    it('marks the marker as failed when the pending file is missing', () => {
      fs.writeFileSync(path.join(cacheDir, 'pending-update.json'), JSON.stringify({
        status: 'pending',
        targetVersion: '0.5.0-rc.16',
        previousVersion: '0.5.0-rc.15',
        previousAppImagePath: appImagePath,
        downloadedPath: path.join(cacheDir, 'pending-update.AppImage'),
        stagedAt: '2026-12-05T00:00:00Z',
      }));
      const u = new ClientUpdater({ appImagePath, cacheDir, currentVersion: '0.5.0-rc.15' });
      const result = u.applyPendingUpdate();
      expect(result?.status).toBe('failed');
      expect(fs.readFileSync(appImagePath, 'utf-8')).toBe('OLD-APPIMAGE');
    });

    it('corrupt marker JSON does not throw', () => {
      fs.writeFileSync(path.join(cacheDir, 'pending-update.json'), 'not json');
      const u = new ClientUpdater({ appImagePath, cacheDir, currentVersion: '0.5.0-rc.15' });
      expect(() => u.applyPendingUpdate()).not.toThrow();
    });
  });

  describe('cancelPending', () => {
    it('deletes the marker and the pending file when status is pending', async () => {
      fs.writeFileSync(path.join(cacheDir, 'pending-update.AppImage'), 'NEW-APPIMAGE');
      fs.writeFileSync(path.join(cacheDir, 'pending-update.json'), JSON.stringify({
        status: 'pending',
        targetVersion: '0.5.0-rc.16',
        previousVersion: '0.5.0-rc.15',
        previousAppImagePath: appImagePath,
        stagedAt: '2026-12-05T00:00:00Z',
      }));
      const u = new ClientUpdater({ appImagePath, cacheDir, currentVersion: '0.5.0-rc.15' });
      await u.cancelPending();
      expect(fs.existsSync(path.join(cacheDir, 'pending-update.json'))).toBe(false);
      expect(fs.existsSync(path.join(cacheDir, 'pending-update.AppImage'))).toBe(false);
    });

    it('does nothing when marker is already swap-completed (safety)', async () => {
      fs.writeFileSync(path.join(cacheDir, 'pending-update.json'), JSON.stringify({
        status: 'swap-completed',
        targetVersion: '0.5.0-rc.16',
        previousVersion: '0.5.0-rc.15',
        previousAppImagePath: appImagePath,
        stagedAt: '2026-12-05T00:00:00Z',
      }));
      const u = new ClientUpdater({ appImagePath, cacheDir, currentVersion: '0.5.0-rc.15' });
      await u.cancelPending();
      expect(fs.existsSync(path.join(cacheDir, 'pending-update.json'))).toBe(true);
    });
  });

  describe('parseArchFromAssetName', () => {
    it('defaults to x64 for a plain AppImage', () => {
      expect(__test_internals.parseArchFromAssetName('Switchboard-0.5.0-rc.16.AppImage')).toBe('x64');
    });

    it('detects arm64 explicitly', () => {
      expect(__test_internals.parseArchFromAssetName('Switchboard-0.5.0-rc.16-arm64.AppImage')).toBe('arm64');
    });

    it('detects aarch64 as arm64', () => {
      expect(__test_internals.parseArchFromAssetName('Switchboard-0.5.0-rc.16-aarch64.AppImage')).toBe('arm64');
    });

    it('returns undefined for non-AppImage assets', () => {
      expect(__test_internals.parseArchFromAssetName('switchboard-daemon-0.5.0-rc.16-linux-x64.tar.gz')).toBeUndefined();
    });
  });
});
