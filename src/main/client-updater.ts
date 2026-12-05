/**
 * Sprint 29 — client self-update (Linux AppImage).
 *
 * Orchestrates download → verify → swap-on-disk → relaunch for the
 * running AppImage. Pairs with scripts/switchboard-appimage-revert.sh,
 * which runs as a detached watchdog after the swap and reverts if the
 * new AppImage does not self-attest in time.
 *
 * Scope: Linux AppImage x64 only in v1. `isSelfUpdateable()` returns
 * false when $APPIMAGE is unset (dev run, DEB install, etc.) and the
 * renderer hides the feature entirely.
 */
import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { spawn, type ChildProcess } from 'child_process';
import type { ReleaseInfo, AssetInfo } from '../shared/release-types';
import type { GithubReleasesClient } from './github-releases-client';
import { compareSemverLike } from './github-releases-client';

export type PendingStatus = 'pending' | 'swap-completed' | 'verified' | 'reverted' | 'failed';

export interface PendingUpdateMarker {
  status: PendingStatus;
  targetVersion: string;
  previousVersion: string;
  previousAppImagePath: string;
  downloadedPath?: string;
  stagedAt: string;
  swappedAt?: string;
  verifyBy?: string;
  verifiedAt?: string;
  revertedAt?: string;
  reason?: string;
}

export interface ClientUpdaterOptions {
  releasesClient?: GithubReleasesClient;
  appImagePath?: string;
  cacheDir?: string;
  sidecarScriptPath?: string;
  currentVersion?: string;
  currentArch?: string;
  /** For tests — stub out the detached relaunch + quit. */
  relaunchAppImage?: (appImagePath: string, args: string[]) => void;
  /** For tests — stub out the detached watchdog spawn. */
  spawnWatchdog?: (args: string[], env: NodeJS.ProcessEnv) => ChildProcess | null;
  /** For tests — stub the fetch used for downloads. */
  fetchImpl?: typeof fetch;
}

export interface AvailableUpdate {
  release: ReleaseInfo;
  asset: AssetInfo;
}

const VERIFY_WINDOW_MS = 30 * 1000;

function cacheRoot(): string {
  const xdg = process.env.XDG_CACHE_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(process.env.HOME ?? '', '.cache');
  return path.join(base, 'switchboard');
}

function parseArchFromAssetName(name: string): 'x64' | 'arm64' | undefined {
  const lower = name.toLowerCase();
  if (lower.includes('arm64') || lower.includes('aarch64')) return 'arm64';
  if (/\.appimage$/i.test(name)) return 'x64';
  return undefined;
}

function assetMatchesArch(asset: AssetInfo, arch: string): boolean {
  if (!/\.AppImage$/i.test(asset.name)) return false;
  const assetArch = parseArchFromAssetName(asset.name);
  if (!assetArch) return false;
  return assetArch === arch;
}

export class ClientUpdater {
  private readonly appImagePath: string | null;
  private readonly cacheDir: string;
  private readonly markerPath: string;
  private readonly pendingPath: string;
  private readonly previousBackupPath: string;
  private readonly sidecarScriptPath: string;
  private readonly currentVersion: string;
  private readonly currentArch: string;
  private readonly fetchImpl: typeof fetch;
  private readonly relaunchAppImage: (appImagePath: string, args: string[]) => void;
  private readonly spawnWatchdog: (args: string[], env: NodeJS.ProcessEnv) => ChildProcess | null;
  private releasesClient: GithubReleasesClient | null;
  private cachedAvailable: AvailableUpdate | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private listeners = new Set<(u: AvailableUpdate | null) => void>();

  constructor(opts: ClientUpdaterOptions = {}) {
    this.appImagePath = opts.appImagePath ?? process.env.APPIMAGE ?? null;
    this.cacheDir = opts.cacheDir ?? cacheRoot();
    this.markerPath = path.join(this.cacheDir, 'pending-update.json');
    this.pendingPath = path.join(this.cacheDir, 'pending-update.AppImage');
    this.previousBackupPath = path.join(this.cacheDir, 'previous.AppImage');
    this.sidecarScriptPath = opts.sidecarScriptPath ?? this.resolveSidecarScriptPath();
    this.currentVersion = opts.currentVersion ?? safeGetVersion();
    this.currentArch = opts.currentArch ?? process.arch;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.relaunchAppImage = opts.relaunchAppImage ?? ((p, args) => {
      spawn(p, args, { detached: true, stdio: 'ignore' }).unref();
      app.quit();
    });
    this.spawnWatchdog = opts.spawnWatchdog ?? ((args, env) => {
      const child = spawn('bash', [this.sidecarScriptPath, ...args], { detached: true, stdio: 'ignore', env });
      child.unref();
      return null;
    });
    this.releasesClient = opts.releasesClient ?? null;
  }

  setReleasesClient(client: GithubReleasesClient | null): void {
    this.releasesClient = client;
  }

  isSelfUpdateable(): boolean {
    if (!this.appImagePath) return false;
    try {
      fs.accessSync(this.appImagePath, fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }

  getCurrentVersion(): string {
    return this.currentVersion;
  }

  getAppImagePath(): string | null {
    return this.appImagePath;
  }

  getAvailable(): AvailableUpdate | null {
    return this.cachedAvailable;
  }

  onAvailableChanged(cb: (u: AvailableUpdate | null) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(update: AvailableUpdate | null): void {
    this.cachedAvailable = update;
    for (const cb of this.listeners) cb(update);
  }

  async resolveAvailable(): Promise<AvailableUpdate | null> {
    if (!this.isSelfUpdateable()) {
      if (this.cachedAvailable !== null) this.emit(null);
      return null;
    }
    if (!this.releasesClient) return null;
    let latest: ReleaseInfo;
    try {
      latest = await this.releasesClient.latest();
    } catch (err) {
      console.warn('[client-updater] latest() failed:', err instanceof Error ? err.message : err);
      return this.cachedAvailable;
    }
    if (compareSemverLike(latest.version, this.currentVersion) <= 0) {
      if (this.cachedAvailable !== null) this.emit(null);
      return null;
    }
    const asset = latest.assets.find((a) => assetMatchesArch(a, this.currentArch));
    if (!asset) {
      if (this.cachedAvailable !== null) this.emit(null);
      return null;
    }
    const update: AvailableUpdate = { release: latest, asset };
    this.emit(update);
    return update;
  }

  startPolling(intervalMs: number = 60 * 60 * 1000): void {
    this.stopPolling();
    void this.resolveAvailable();
    this.pollTimer = setInterval(() => void this.resolveAvailable(), intervalMs);
    this.pollTimer.unref?.();
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * Called before any window creation at startup. Handles the three
   * marker states: `pending` (we were told to update; perform the
   * swap now), `swap-completed` (we are the new AppImage; confirm by
   * writing `verified`), `reverted` (the watchdog rolled us back; keep
   * the marker so the Header can show amber until the next update).
   */
  applyPendingUpdate(): PendingUpdateMarker | null {
    let marker: PendingUpdateMarker | null;
    try {
      marker = this.readMarker();
    } catch {
      return null;
    }
    if (!marker) return null;

    if (marker.status === 'pending') {
      return this.performSwap(marker);
    }
    if (marker.status === 'swap-completed') {
      if (this.currentVersion === marker.targetVersion) {
        const next: PendingUpdateMarker = {
          ...marker,
          status: 'verified',
          verifiedAt: new Date().toISOString(),
        };
        this.writeMarker(next);
        return next;
      }
      // Version mismatch after swap — the swapped file didn't become the new
      // version we expected. Leave the marker in swap-completed so the
      // watchdog will revert us.
      return marker;
    }
    return marker;
  }

  private performSwap(marker: PendingUpdateMarker): PendingUpdateMarker {
    if (!this.appImagePath) {
      return this.markFailed(marker, 'no-appimage-path');
    }
    const downloadedPath = marker.downloadedPath ?? this.pendingPath;
    if (!fs.existsSync(downloadedPath)) {
      return this.markFailed(marker, 'pending-missing');
    }
    try {
      fs.copyFileSync(this.appImagePath, this.previousBackupPath);
      fs.chmodSync(this.previousBackupPath, 0o755);
    } catch (err) {
      return this.markFailed(marker, `backup-failed: ${err instanceof Error ? err.message : err}`);
    }
    try {
      fs.renameSync(downloadedPath, this.appImagePath);
      fs.chmodSync(this.appImagePath, 0o755);
    } catch (err) {
      // Try to restore and bail.
      try { fs.renameSync(this.previousBackupPath, this.appImagePath); } catch { /* ignore */ }
      return this.markFailed(marker, `rename-failed: ${err instanceof Error ? err.message : err}`);
    }
    const now = new Date();
    const next: PendingUpdateMarker = {
      ...marker,
      status: 'swap-completed',
      swappedAt: now.toISOString(),
      verifyBy: new Date(now.getTime() + VERIFY_WINDOW_MS).toISOString(),
      downloadedPath: undefined,
    };
    this.writeMarker(next);
    this.spawnRevertWatchdog(next);
    this.relaunchAppImage(this.appImagePath, []);
    return next;
  }

  private markFailed(marker: PendingUpdateMarker, reason: string): PendingUpdateMarker {
    const next: PendingUpdateMarker = {
      ...marker,
      status: 'failed',
      reason,
    };
    this.writeMarker(next);
    return next;
  }

  private spawnRevertWatchdog(marker: PendingUpdateMarker): void {
    if (!this.appImagePath) return;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      APPIMAGE: this.appImagePath,
      SWITCHBOARD_PENDING_MARKER: this.markerPath,
      SWITCHBOARD_PREVIOUS_APPIMAGE: this.previousBackupPath,
      SWITCHBOARD_VERIFY_BY_MS: String(VERIFY_WINDOW_MS + 5_000),
    };
    this.spawnWatchdog(['--watch'], env);
  }

  private resolveSidecarScriptPath(): string {
    // In a packaged AppImage, resources live under app.getAppPath(); in dev,
    // we just resolve relative to the repo root.
    try {
      const appPath = app.getAppPath();
      const packagedPath = path.join(appPath, 'scripts', 'switchboard-appimage-revert.sh');
      if (fs.existsSync(packagedPath)) return packagedPath;
    } catch {
      /* app not available (test harness) — fall through to the dev path */
    }
    return path.join(__dirname, '..', '..', '..', 'scripts', 'switchboard-appimage-revert.sh');
  }

  async triggerUpdate(tag?: string): Promise<void> {
    if (!this.isSelfUpdateable()) {
      throw new Error('Client cannot self-update from this install location.');
    }
    if (!this.releasesClient) {
      throw new Error('Releases client is not configured; cannot update.');
    }
    const existing = this.readMarker();
    if (existing && (existing.status === 'pending' || existing.status === 'swap-completed')) {
      throw new Error('An update is already in progress; restart Switchboard to apply it.');
    }
    const release = tag ? await this.releasesClient.releaseByTag(tag) : await this.releasesClient.latest();
    if (compareSemverLike(release.version, this.currentVersion) <= 0) {
      throw new Error(`Release ${release.version} is not newer than the current ${this.currentVersion}.`);
    }
    const asset = release.assets.find((a) => assetMatchesArch(a, this.currentArch));
    if (!asset) {
      throw new Error(`No AppImage asset for ${this.currentArch} in release ${release.version}.`);
    }

    fs.mkdirSync(this.cacheDir, { recursive: true });

    await this.downloadAsset(asset, this.pendingPath);
    const actualDigest = await sha256File(this.pendingPath);
    const expected = asset.digest?.replace(/^sha256:/, '');
    if (expected && expected.toLowerCase() !== actualDigest.toLowerCase()) {
      try { fs.unlinkSync(this.pendingPath); } catch { /* ignore */ }
      throw new Error(`Downloaded AppImage SHA256 ${actualDigest} does not match asset digest ${expected}.`);
    }
    try { fs.chmodSync(this.pendingPath, 0o755); } catch { /* best-effort */ }

    const marker: PendingUpdateMarker = {
      status: 'pending',
      targetVersion: release.version,
      previousVersion: this.currentVersion,
      previousAppImagePath: this.appImagePath!,
      downloadedPath: this.pendingPath,
      stagedAt: new Date().toISOString(),
    };
    this.writeMarker(marker);

    // Hand off to apply + relaunch synchronously; the swap happens
    // immediately after the current process backs itself up.
    this.performSwap(marker);
  }

  async cancelPending(): Promise<void> {
    const marker = this.readMarker();
    if (!marker) return;
    if (marker.status !== 'pending') return;
    try { fs.unlinkSync(this.pendingPath); } catch { /* ignore */ }
    try { fs.unlinkSync(this.markerPath); } catch { /* ignore */ }
  }

  private async downloadAsset(asset: AssetInfo, destPath: string): Promise<void> {
    const res = await this.fetchImpl(asset.downloadUrl);
    if (!res.ok || !res.body) {
      throw new Error(`Download failed with status ${res.status}`);
    }
    const tmp = destPath + '.part';
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    const out = fs.createWriteStream(tmp);
    const reader = res.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          await new Promise<void>((resolve, reject) => {
            out.write(value, (err) => (err ? reject(err) : resolve()));
          });
        }
      }
    } finally {
      await new Promise<void>((resolve) => out.end(resolve));
    }
    fs.renameSync(tmp, destPath);
  }

  readMarker(): PendingUpdateMarker | null {
    if (!fs.existsSync(this.markerPath)) return null;
    try {
      const raw = fs.readFileSync(this.markerPath, 'utf-8');
      return JSON.parse(raw) as PendingUpdateMarker;
    } catch {
      return null;
    }
  }

  private writeMarker(marker: PendingUpdateMarker): void {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    const tmp = this.markerPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(marker, null, 2));
    fs.renameSync(tmp, this.markerPath);
  }
}

function safeGetVersion(): string {
  try {
    return app.getVersion();
  } catch {
    return '0.0.0';
  }
}

async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

export const __test_internals = {
  parseArchFromAssetName,
  assetMatchesArch,
  sha256File,
  cacheRoot,
  VERIFY_WINDOW_MS,
};
