import { ipcMain, BrowserWindow, dialog, app } from 'electron';
import { PreferencesStore } from './preferences-store';
import { ConnectionManager, type DaemonConnectionConfig } from './connection-manager';
import type { LocalDaemon } from './local-daemon';
import * as systemd from './systemd-installer';
import * as desktopInstall from './desktop-install';
import { RemoteProvisioner, type StepId } from './remote-provisioner';
import type { RemoteProvisionRequest } from '../shared/types';
import type { SwitchboardPreferences, NotificationPriority } from '../shared/types';
import { createGithubReleasesClient, type GithubReleasesClient } from './github-releases-client';
import type { ClientUpdater, AvailableUpdate } from './client-updater';
import type { ClientAvailableUpdate } from '../shared/types';
import * as fs from 'fs';
import * as path from 'path';

function loadPackageJsonForReleases(): { homepage?: string; version?: string } {
  try {
    const raw = fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf-8');
    const parsed = JSON.parse(raw) as { homepage?: string; version?: string };
    return { homepage: parsed.homepage, version: parsed.version };
  } catch {
    return { version: app.getVersion() };
  }
}

const NOTIFICATION_PRIORITIES: NotificationPriority[] = ['high', 'normal', 'silent'];

function broadcast(channel: string, data: unknown): void {
  const windows = BrowserWindow.getAllWindows();
  for (const win of windows) {
    win.webContents.send(channel, data);
  }
}

function toClientAvailableUpdate(u: AvailableUpdate | null): ClientAvailableUpdate | null {
  if (!u) return null;
  return {
    version: u.release.version,
    tag: u.release.tag,
    publishedAt: u.release.publishedAt,
    assetName: u.asset.name,
    assetSize: u.asset.size,
    assetUrl: u.asset.downloadUrl,
  };
}

export function registerIpcHandlers(
  connectionManager: ConnectionManager,
  localDaemon?: LocalDaemon,
  releasesClient?: GithubReleasesClient,
  clientUpdater?: ClientUpdater,
): void {
  const preferencesStore = new PreferencesStore();
  // Lazy construction so an unresolvable owner/repo doesn't crash IPC setup.
  let releasesInstance: GithubReleasesClient | null = releasesClient ?? null;
  const releasesFactoryError: { current: Error | null } = { current: null };
  const getReleases = (): GithubReleasesClient => {
    if (releasesInstance) return releasesInstance;
    if (releasesFactoryError.current) throw releasesFactoryError.current;
    try {
      releasesInstance = createGithubReleasesClient({ packageJson: loadPackageJsonForReleases() });
      return releasesInstance;
    } catch (err) {
      releasesFactoryError.current = err as Error;
      throw err;
    }
  };

  // --- Session commands (all route to daemon) ---

  ipcMain.handle('pty:spawn', (_event, args: { name: string; cwd: string; command?: string; daemonId?: string }) => {
    if (!args || typeof args.name !== 'string' || !args.name.trim()) {
      throw new Error('pty:spawn requires a non-empty name');
    }
    if (typeof args.cwd !== 'string' || !args.cwd.trim()) {
      throw new Error('pty:spawn requires a non-empty cwd');
    }

    const daemonId = args.daemonId || connectionManager.getDefaultDaemonId();
    if (!daemonId) {
      throw new Error('No daemon connected. Add one in Preferences → Daemons.');
    }

    connectionManager.spawn(daemonId, args.name.trim(), args.cwd.trim(), args.command?.trim());
    return null;
  });

  ipcMain.handle('pty:resize', (_event, args: { sessionId: string; cols: number; rows: number }) => {
    if (!args || typeof args.sessionId !== 'string') {
      throw new Error('pty:resize requires a sessionId');
    }
    if (typeof args.cols !== 'number' || typeof args.rows !== 'number') {
      throw new Error('pty:resize requires numeric cols and rows');
    }
    connectionManager.resize(args.sessionId, args.cols, args.rows);
  });

  ipcMain.handle('pty:close', (_event, args: { sessionId: string }) => {
    if (!args || typeof args.sessionId !== 'string') {
      throw new Error('pty:close requires a sessionId');
    }
    connectionManager.close(args.sessionId);
  });

  ipcMain.handle('session:list', () => {
    return connectionManager.getAllSessions();
  });

  ipcMain.handle('session:rename', (_event, args: { sessionId: string; name: string }) => {
    if (!args || typeof args.sessionId !== 'string' || typeof args.name !== 'string' || !args.name.trim()) {
      throw new Error('session:rename requires sessionId and non-empty name');
    }
    connectionManager.rename(args.sessionId, args.name.trim());
  });

  ipcMain.on('pty:input', (_event, args: { sessionId: string; data: string }) => {
    if (!args || typeof args.sessionId !== 'string' || typeof args.data !== 'string') {
      return;
    }
    connectionManager.input(args.sessionId, args.data);
  });

  ipcMain.handle('session:queue-prompt', (_event, args: { sessionId: string; text: string }) => {
    if (!args || typeof args.sessionId !== 'string' || typeof args.text !== 'string') {
      throw new Error('session:queue-prompt requires sessionId and text');
    }
    connectionManager.queuePrompt(args.sessionId, args.text);
  });

  ipcMain.handle('session:clear-queue', (_event, args: { sessionId: string }) => {
    if (!args || typeof args.sessionId !== 'string') {
      throw new Error('session:clear-queue requires sessionId');
    }
    connectionManager.clearQueue(args.sessionId);
  });

  ipcMain.handle('session:replay-request', (_event, args: { sessionId: string }) => {
    if (!args || typeof args.sessionId !== 'string') {
      throw new Error('session:replay-request requires sessionId');
    }
    connectionManager.requestReplay(args.sessionId);
  });

  ipcMain.handle('session:set-priority', (_event, args: { sessionId: string; priority: NotificationPriority }) => {
    if (!args || typeof args.sessionId !== 'string') {
      throw new Error('session:set-priority requires sessionId');
    }
    if (!NOTIFICATION_PRIORITIES.includes(args.priority)) {
      throw new Error('session:set-priority requires a valid priority');
    }
    const prefs = preferencesStore.load();
    const next: SwitchboardPreferences = {
      ...prefs,
      notificationPriorities: { ...prefs.notificationPriorities, [args.sessionId]: args.priority },
    };
    preferencesStore.save(next);
    broadcast('preferences:changed', next);
  });

  // --- Daemon connection management ---

  ipcMain.handle('daemon:add', (_event, config: DaemonConnectionConfig) => {
    connectionManager.addConnection(config);
  });

  ipcMain.handle('daemon:connect', (_event, daemonId: string) => {
    connectionManager.connect(daemonId);
  });

  ipcMain.handle('daemon:disconnect', (_event, daemonId: string) => {
    connectionManager.disconnect(daemonId);
  });

  ipcMain.handle('daemon:remove', (_event, daemonId: string) => {
    connectionManager.removeConnection(daemonId);
  });

  ipcMain.handle('daemon:add-and-connect', (_event, args: { host: string; port: number; name: string }) => {
    return connectionManager.addAndConnect(args.host, args.port, args.name);
  });

  ipcMain.handle('daemon:statuses', () => {
    return connectionManager.getConnectionStatuses();
  });

  // --- Preferences ---

  ipcMain.handle('preferences:load', () => {
    return preferencesStore.load();
  });

  ipcMain.handle('preferences:save', (_event, prefs: SwitchboardPreferences) => {
    preferencesStore.save(prefs);
    broadcast('preferences:changed', prefs);
  });

  ipcMain.handle('preferences:reset', () => {
    const defaults = preferencesStore.reset();
    broadcast('preferences:changed', defaults);
    return defaults;
  });

  // --- Localhost daemon service (systemd --user) ---

  ipcMain.handle('localService:status', async () => {
    const status = await systemd.getStatus();
    if (process.env.APPIMAGE) {
      return {
        ...status,
        installBlocked: true,
        installBlockedReason:
          'Service install is not supported when running from an AppImage. ' +
          'Install Switchboard from .deb or .snap, or run from source.',
      };
    }
    return status;
  });

  ipcMain.handle('localService:install', async () => {
    if (!localDaemon) throw new Error('Local daemon not available');
    if (!systemd.isSupported()) {
      throw new Error('Service install is only supported on Linux');
    }
    if (process.env.APPIMAGE) {
      throw new Error(
        'Service install is not supported when running from an AppImage. ' +
        'Install Switchboard from .deb, .snap, or run from source. ' +
        '(AppImages live at ephemeral mount paths that systemd cannot resolve after the GUI exits.)'
      );
    }
    // Free port 3717 before systemctl enable --now spawns the service-managed daemon.
    await localDaemon.stopChildAndWait();
    const daemonScript = localDaemon.getDaemonScriptPath();
    await systemd.install({
      daemonScript,
      execBinary: process.execPath,
      electronAsNode: true,
    });
    localDaemon.markServiceManaged();
    return systemd.getStatus();
  });

  ipcMain.handle('localService:uninstall', async () => {
    if (!systemd.isSupported()) {
      throw new Error('Service install is only supported on Linux');
    }
    await systemd.uninstall();
    return systemd.getStatus();
  });

  ipcMain.handle('localService:start', async () => {
    await systemd.start();
    return systemd.getStatus();
  });

  ipcMain.handle('localService:stop', async () => {
    await systemd.stop();
    return systemd.getStatus();
  });

  ipcMain.handle('localService:restart', async () => {
    await systemd.restart();
    return systemd.getStatus();
  });

  // --- Remote daemon provisioning ---

  let activeProvisioner: RemoteProvisioner | null = null;
  // We keep the provisioner around after a failed run so the renderer can call
  // retryFrom; only cleared on success or explicit cancel.

  ipcMain.handle('remoteProvisioner:start', async (_event, req: RemoteProvisionRequest) => {
    if (activeProvisioner) {
      throw new Error('A provisioning attempt is already in progress. Cancel it first.');
    }
    activeProvisioner = new RemoteProvisioner(
      { ...req, appVersion: app.getVersion(), daemonPort: req.daemonPort || 3717 },
      connectionManager,
      (state) => broadcast('remoteProvisioner:progress', state),
    );
    try {
      await activeProvisioner.run();
      activeProvisioner = null;
    } catch (err) {
      // Leave activeProvisioner set so the renderer can retryFrom.
      throw err;
    }
  });

  ipcMain.handle('remoteProvisioner:cancel', () => {
    if (activeProvisioner) {
      activeProvisioner.cancel();
      activeProvisioner = null;
    }
  });

  ipcMain.handle('remoteProvisioner:retryFrom', async (_event, step: StepId) => {
    if (!activeProvisioner) throw new Error('No provisioning attempt to retry.');
    try {
      await activeProvisioner.run(step);
      activeProvisioner = null;
    } catch (err) {
      throw err;
    }
  });

  // --- Desktop integration (AppImage self-install) ---

  ipcMain.handle('desktop-integration:status', () => {
    return desktopInstall.getStatus();
  });

  ipcMain.handle('desktop-integration:uninstall', async () => {
    const result = await desktopInstall.uninstall();
    return { ...result, status: desktopInstall.getStatus() };
  });

  // --- GitHub Releases (metadata only; no asset download) ---

  ipcMain.handle('github:releases:latest', () => {
    return getReleases().latest();
  });

  ipcMain.handle('github:releases:list-since', (_event, version: string) => {
    if (typeof version !== 'string' || !version) {
      throw new Error('github:releases:list-since requires a non-empty version string');
    }
    return getReleases().listSince(version);
  });

  ipcMain.handle('github:releases:by-tag', (_event, tag: string) => {
    if (typeof tag !== 'string' || !tag) {
      throw new Error('github:releases:by-tag requires a non-empty tag string');
    }
    return getReleases().releaseByTag(tag);
  });

  // --- Daemon self-update (Sprint 28) ---

  ipcMain.handle('daemon:update-states', () => {
    return connectionManager.getUpdateStates();
  });

  ipcMain.handle('daemon:update-trigger', async (_event, args: { daemonId: string; tag?: string }) => {
    if (!args || typeof args.daemonId !== 'string' || !args.daemonId) {
      throw new Error('daemon:update-trigger requires a daemonId');
    }
    // Resolve the release — prefer an explicit tag (lets the renderer pin a
    // specific version), fall back to the newest latest.
    const release = args.tag ? await getReleases().releaseByTag(args.tag) : await getReleases().latest();
    return connectionManager.updateDaemon(args.daemonId, release);
  });

  // --- Client self-update (Sprint 29) ---

  ipcMain.handle('client:current-version', () => {
    return clientUpdater ? clientUpdater.getCurrentVersion() : app.getVersion();
  });

  ipcMain.handle('client:is-self-updateable', () => {
    return clientUpdater ? clientUpdater.isSelfUpdateable() : false;
  });

  ipcMain.handle('client:available-update', async () => {
    if (!clientUpdater) return null;
    const cached = clientUpdater.getAvailable();
    if (cached) return toClientAvailableUpdate(cached);
    const fresh = await clientUpdater.resolveAvailable();
    return toClientAvailableUpdate(fresh);
  });

  ipcMain.handle('client:pending-status', () => {
    if (!clientUpdater) return null;
    const marker = clientUpdater.readMarker();
    if (!marker) return null;
    return { status: marker.status, targetVersion: marker.targetVersion, previousVersion: marker.previousVersion };
  });

  ipcMain.handle('client:trigger-update', async (_event, args: { tag?: string }) => {
    if (!clientUpdater) {
      throw new Error('Client self-update is not available on this install.');
    }
    await clientUpdater.triggerUpdate(args?.tag);
  });

  ipcMain.handle('client:cancel-pending', async () => {
    if (!clientUpdater) return;
    await clientUpdater.cancelPending();
  });

  if (clientUpdater) {
    clientUpdater.onAvailableChanged((u) => {
      broadcast('client:available-changed', toClientAvailableUpdate(u));
    });
  }

  // --- Dialog ---

  ipcMain.handle('dialog:open-file', async (_event, args?: { filters?: Electron.FileFilter[] }) => {
    const win = BrowserWindow.getFocusedWindow();
    if (!win) return null;
    const result = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      filters: args?.filters || [
        { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });
}
