import { app, BrowserWindow, nativeImage } from 'electron';
import * as path from 'path';

// Ubuntu 24.04 restricts unprivileged user namespaces via AppArmor, breaking
// the Chromium sandbox for AppImages and other unpackaged binaries. Disable
// the sandbox layer here so we behave uniformly across Linux distributions.
// Must be set before app.whenReady(). We still rely on contextIsolation +
// sandboxed renderer (webPreferences.sandbox: true in createWindow) and IPC
// argument validation for the renderer's security model. See DEC-000005.
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('no-sandbox');
}

import { ConnectionManager } from './connection-manager';
import { registerIpcHandlers } from './ipc-handlers';
import { PreferencesStore } from './preferences-store';
import { LocalDaemon } from './local-daemon';
import { createTray, type TrayHandle } from './tray';
import { APP_ICON } from './app-icon';
import * as desktopInstall from './desktop-install';
import { createGithubReleasesClient, type GithubReleasesClient } from './github-releases-client';
import { ClientUpdater } from './client-updater';
import * as fs from 'fs';

let mainWindow: BrowserWindow | null = null;
let tray: TrayHandle | null = null;
let isQuitting = false;
const prefsStore = new PreferencesStore();
const connectionManager = new ConnectionManager(prefsStore);
const localDaemon = new LocalDaemon();
const clientUpdater = new ClientUpdater();

const isDev = !app.isPackaged;

function quitApp(): void {
  isQuitting = true;
  app.quit();
}

function setupWindow(window: BrowserWindow): void {
  window.webContents.on('before-input-event', (event, input) => {
    if (input.control && input.key === 'Tab') {
      event.preventDefault();
      window.webContents.send('shortcut:cycle-tab', { shift: input.shift });
    }
    if (input.control && (input.key === 'q' || input.key === 'Q')) {
      event.preventDefault();
      quitApp();
    }
  });

  // Minimize-to-tray: while the tray is active, closing the window hides it
  // instead of quitting. An explicit quit (tray menu / Ctrl+Q / before-quit)
  // sets isQuitting so the close proceeds normally.
  window.on('close', (event) => {
    if (!isQuitting && tray) {
      event.preventDefault();
      window.hide();
    }
  });
}

export function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 600,
    minHeight: 400,
    title: 'Switchboard',
    backgroundColor: '#1e1e2e',
    icon: nativeImage.createFromDataURL(APP_ICON),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  if (isDev) {
    window.loadURL('http://localhost:5173');
  } else {
    window.loadFile(path.join(__dirname, '../../renderer/index.html'));
  }

  setupWindow(window);
  return window;
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow();
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

app.whenReady().then(async () => {
  // Sprint 29 — resolve any pending client self-update before window creation.
  // Possible outcomes: swap-completed → marker promoted to 'verified'; pending →
  // we perform the on-disk swap, relaunch the new AppImage, and quit; reverted
  // → marker surfaces to the renderer so the Header can show the amber dot.
  try {
    clientUpdater.applyPendingUpdate();
  } catch (err) {
    console.warn('[client-updater] applyPendingUpdate failed:', err instanceof Error ? err.message : err);
  }

  const prefs = prefsStore.load();
  for (const conn of prefs.daemonConnections) {
    if (conn && conn.id && conn.host && conn.port) {
      connectionManager.addConnection(conn);
    }
  }

  try {
    const localConfig = await localDaemon.start();
    connectionManager.addConnection(localConfig);
  } catch (err) {
    console.error('Failed to auto-start localhost daemon:', err);
  }

  // Sprint 28: wire a single Releases client to the ConnectionManager so it
  // can resolve availableVersion per daemon. Failures (unresolvable repo coords
  // in dev) do not block app startup — the client just won't surface updates.
  let releasesClient: GithubReleasesClient | undefined;
  try {
    const raw = fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf-8');
    const pkg = JSON.parse(raw) as { homepage?: string; version?: string };
    releasesClient = createGithubReleasesClient({ packageJson: pkg });
    connectionManager.setReleasesClient(releasesClient);
    clientUpdater.setReleasesClient(releasesClient);
    if (clientUpdater.isSelfUpdateable()) {
      clientUpdater.startPolling();
    }
  } catch (err) {
    console.warn(`[releases] not wired (${err instanceof Error ? err.message : err}); daemon update indicators disabled`);
  }

  registerIpcHandlers(connectionManager, localDaemon, releasesClient, clientUpdater);

  // Self-install .desktop entry + hicolor icons when running as an AppImage,
  // so GNOME's dock/app-grid can resolve our window's app_id (Wayland has no
  // per-window icon protocol). No-op elsewhere. Best-effort; failures logged.
  void desktopInstall.install().then((r) => {
    if (r.changed) console.log(`desktop-install: ${r.reason}`);
  });

  mainWindow = createWindow();

  // Create the tray. If the platform has no tray host, createTray returns null
  // and we fall back to quit-on-close (handled in window-all-closed).
  tray = createTray({
    connectionManager,
    showWindow: showMainWindow,
    focusAttention: () => mainWindow?.webContents.send('tray:focus-attention'),
    quit: quitApp,
  });

  connectionManager.connectAll();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  // With an active tray, windows hide rather than close, so this only fires on
  // a real quit. Without a tray, preserve the original quit-on-close behavior.
  if (!tray) app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
  clientUpdater.stopPolling();
  connectionManager.disconnectAll();
  localDaemon.stop();
  tray?.destroy();
  tray = null;
});
