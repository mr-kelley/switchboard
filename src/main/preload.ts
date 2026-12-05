import { contextBridge, ipcRenderer } from 'electron';

const api = {
  platform: process.platform,
  dialog: {
    openFile(filters?: Array<{ name: string; extensions: string[] }>) {
      return ipcRenderer.invoke('dialog:open-file', filters ? { filters } : undefined);
    },
  },
  onCycleTab(callback: (shift: boolean) => void): () => void {
    const handler = (_event: Electron.IpcRendererEvent, args: { shift: boolean }) => {
      callback(args.shift);
    };
    ipcRenderer.on('shortcut:cycle-tab', handler);
    return () => ipcRenderer.removeListener('shortcut:cycle-tab', handler);
  },
  pty: {
    spawn(config: { name: string; cwd: string; command?: string; daemonId?: string }) {
      return ipcRenderer.invoke('pty:spawn', config);
    },
    resize(sessionId: string, cols: number, rows: number) {
      return ipcRenderer.invoke('pty:resize', { sessionId, cols, rows });
    },
    close(sessionId: string) {
      return ipcRenderer.invoke('pty:close', { sessionId });
    },
    input(sessionId: string, data: string) {
      ipcRenderer.send('pty:input', { sessionId, data });
    },
    onData(callback: (sessionId: string, data: string) => void): () => void {
      const handler = (_event: Electron.IpcRendererEvent, args: { sessionId: string; data: string }) => {
        callback(args.sessionId, args.data);
      };
      ipcRenderer.on('pty:data', handler);
      return () => ipcRenderer.removeListener('pty:data', handler);
    },
    onExit(callback: (sessionId: string, exitCode: number) => void): () => void {
      const handler = (_event: Electron.IpcRendererEvent, args: { sessionId: string; exitCode: number }) => {
        callback(args.sessionId, args.exitCode);
      };
      ipcRenderer.on('pty:exit', handler);
      return () => ipcRenderer.removeListener('pty:exit', handler);
    },
  },
  session: {
    list() {
      return ipcRenderer.invoke('session:list');
    },
    onStatusChanged(callback: (sessionId: string, status: string) => void): () => void {
      const handler = (_event: Electron.IpcRendererEvent, args: { sessionId: string; status: string }) => {
        callback(args.sessionId, args.status);
      };
      ipcRenderer.on('session:status-changed', handler);
      return () => ipcRenderer.removeListener('session:status-changed', handler);
    },
    onSessionCreated(callback: (session: any) => void): () => void {
      const handler = (_event: Electron.IpcRendererEvent, session: any) => {
        callback(session);
      };
      ipcRenderer.on('daemon:session-created', handler);
      return () => ipcRenderer.removeListener('daemon:session-created', handler);
    },
    queuePrompt(sessionId: string, text: string) {
      return ipcRenderer.invoke('session:queue-prompt', { sessionId, text });
    },
    clearQueue(sessionId: string) {
      return ipcRenderer.invoke('session:clear-queue', { sessionId });
    },
    requestReplay(sessionId: string) {
      return ipcRenderer.invoke('session:replay-request', { sessionId });
    },
    setPriority(sessionId: string, priority: string) {
      return ipcRenderer.invoke('session:set-priority', { sessionId, priority });
    },
    onFocusAttention(callback: () => void): () => void {
      const handler = () => callback();
      ipcRenderer.on('tray:focus-attention', handler);
      return () => ipcRenderer.removeListener('tray:focus-attention', handler);
    },
    onQueueUpdated(callback: (sessionId: string, text: string | null) => void): () => void {
      const handler = (_event: Electron.IpcRendererEvent, args: { sessionId: string; text: string | null }) => {
        callback(args.sessionId, args.text);
      };
      ipcRenderer.on('session:queue-updated', handler);
      return () => ipcRenderer.removeListener('session:queue-updated', handler);
    },
    onQueueRejected(callback: (sessionId: string, reason: string) => void): () => void {
      const handler = (_event: Electron.IpcRendererEvent, args: { sessionId: string; reason: string }) => {
        callback(args.sessionId, args.reason);
      };
      ipcRenderer.on('session:queue-rejected', handler);
      return () => ipcRenderer.removeListener('session:queue-rejected', handler);
    },
    onQueueSync(callback: (queuedPrompts: Record<string, string>) => void): () => void {
      const handler = (_event: Electron.IpcRendererEvent, args: { queuedPrompts: Record<string, string> }) => {
        callback(args.queuedPrompts);
      };
      ipcRenderer.on('session:queue-sync', handler);
      return () => ipcRenderer.removeListener('session:queue-sync', handler);
    },
  },
  daemon: {
    add(config: { id: string; name: string; host: string; port: number; autoConnect: boolean }) {
      return ipcRenderer.invoke('daemon:add', config);
    },
    addAndConnect(host: string, port: number, name: string) {
      return ipcRenderer.invoke('daemon:add-and-connect', { host, port, name });
    },
    connect(daemonId: string) {
      return ipcRenderer.invoke('daemon:connect', daemonId);
    },
    disconnect(daemonId: string) {
      return ipcRenderer.invoke('daemon:disconnect', daemonId);
    },
    remove(daemonId: string) {
      return ipcRenderer.invoke('daemon:remove', daemonId);
    },
    statuses() {
      return ipcRenderer.invoke('daemon:statuses');
    },
    onStatusChanged(callback: (daemonId: string, name: string, status: string) => void): () => void {
      const handler = (_event: Electron.IpcRendererEvent, args: { daemonId: string; name: string; status: string }) => {
        callback(args.daemonId, args.name, args.status);
      };
      ipcRenderer.on('daemon:status-changed', handler);
      return () => ipcRenderer.removeListener('daemon:status-changed', handler);
    },
    onConnected(callback: (daemonId: string, name: string) => void): () => void {
      const handler = (_event: Electron.IpcRendererEvent, args: { daemonId: string; name: string }) => {
        callback(args.daemonId, args.name);
      };
      ipcRenderer.on('daemon:connected', handler);
      return () => ipcRenderer.removeListener('daemon:connected', handler);
    },
    onError(callback: (err: { daemonId: string; daemonName: string; code: string; message: string }) => void): () => void {
      const handler = (_event: Electron.IpcRendererEvent, err: { daemonId: string; daemonName: string; code: string; message: string }) => {
        callback(err);
      };
      ipcRenderer.on('daemon:error', handler);
      return () => ipcRenderer.removeListener('daemon:error', handler);
    },
    // Sprint 28 — daemon self-update over mTLS WSS.
    updateStates() {
      return ipcRenderer.invoke('daemon:update-states');
    },
    onUpdateState(callback: (state: {
      daemonId: string;
      version?: string;
      arch?: string;
      rollbackVersion?: string;
      availableVersion?: import('../shared/release-types').ReleaseInfo;
    }) => void): () => void {
      const handler = (_event: Electron.IpcRendererEvent, state: {
        daemonId: string;
        version?: string;
        arch?: string;
        rollbackVersion?: string;
        availableVersion?: import('../shared/release-types').ReleaseInfo;
      }) => callback(state);
      ipcRenderer.on('daemon:update-state', handler);
      return () => ipcRenderer.removeListener('daemon:update-state', handler);
    },
    triggerUpdate(daemonId: string, tag?: string) {
      return ipcRenderer.invoke('daemon:update-trigger', { daemonId, tag });
    },
    localService: {
      status() {
        return ipcRenderer.invoke('localService:status');
      },
      install() {
        return ipcRenderer.invoke('localService:install');
      },
      uninstall() {
        return ipcRenderer.invoke('localService:uninstall');
      },
      start() {
        return ipcRenderer.invoke('localService:start');
      },
      stop() {
        return ipcRenderer.invoke('localService:stop');
      },
      restart() {
        return ipcRenderer.invoke('localService:restart');
      },
    },
  },
  desktopIntegration: {
    status() {
      return ipcRenderer.invoke('desktop-integration:status');
    },
    uninstall() {
      return ipcRenderer.invoke('desktop-integration:uninstall');
    },
  },
  remoteProvision: {
    start(req: unknown) {
      return ipcRenderer.invoke('remoteProvisioner:start', req);
    },
    cancel() {
      return ipcRenderer.invoke('remoteProvisioner:cancel');
    },
    retryFrom(step: string) {
      return ipcRenderer.invoke('remoteProvisioner:retryFrom', step);
    },
    onProgress(callback: (state: unknown) => void): () => void {
      const handler = (_event: Electron.IpcRendererEvent, state: unknown) => callback(state);
      ipcRenderer.on('remoteProvisioner:progress', handler);
      return () => ipcRenderer.removeListener('remoteProvisioner:progress', handler);
    },
  },
  preferences: {
    load() {
      return ipcRenderer.invoke('preferences:load');
    },
    save(prefs: Record<string, unknown>) {
      return ipcRenderer.invoke('preferences:save', prefs);
    },
    reset() {
      return ipcRenderer.invoke('preferences:reset');
    },
    onChanged(callback: (prefs: Record<string, unknown>) => void): () => void {
      const handler = (_event: Electron.IpcRendererEvent, prefs: Record<string, unknown>) => {
        callback(prefs);
      };
      ipcRenderer.on('preferences:changed', handler);
      return () => ipcRenderer.removeListener('preferences:changed', handler);
    },
  },
  releases: {
    latest() {
      return ipcRenderer.invoke('github:releases:latest');
    },
    listSince(version: string) {
      return ipcRenderer.invoke('github:releases:list-since', version);
    },
    byTag(tag: string) {
      return ipcRenderer.invoke('github:releases:by-tag', tag);
    },
  },
  // Sprint 29 — client self-update (Linux AppImage).
  client: {
    currentVersion() {
      return ipcRenderer.invoke('client:current-version');
    },
    isSelfUpdateable() {
      return ipcRenderer.invoke('client:is-self-updateable');
    },
    availableUpdate() {
      return ipcRenderer.invoke('client:available-update');
    },
    onAvailableChanged(callback: (update: unknown) => void): () => void {
      const handler = (_event: Electron.IpcRendererEvent, update: unknown) => callback(update);
      ipcRenderer.on('client:available-changed', handler);
      return () => ipcRenderer.removeListener('client:available-changed', handler);
    },
    triggerUpdate(tag?: string) {
      return ipcRenderer.invoke('client:trigger-update', { tag });
    },
    cancelPending() {
      return ipcRenderer.invoke('client:cancel-pending');
    },
    pendingStatus() {
      return ipcRenderer.invoke('client:pending-status');
    },
  },
};

contextBridge.exposeInMainWorld('switchboard', api);
