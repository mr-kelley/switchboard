import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as os from 'os';
import * as path from 'path';

const handlers = new Map<string, Function>();
const listeners = new Map<string, Function>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: Function) => {
      handlers.set(channel, handler);
    }),
    on: vi.fn((channel: string, handler: Function) => {
      listeners.set(channel, handler);
    }),
  },
  BrowserWindow: {
    getAllWindows: vi.fn().mockReturnValue([]),
  },
  app: {
    getPath: vi.fn().mockReturnValue(path.join(os.tmpdir(), 'switchboard-test-ipc')),
    getAppPath: vi.fn().mockReturnValue(path.join(os.tmpdir(), 'switchboard-test-app')),
    getVersion: vi.fn().mockReturnValue('0.0.0-test'),
  },
  dialog: {
    showOpenDialog: vi.fn(),
  },
}));

import { registerIpcHandlers } from '../../src/main/ipc-handlers';

describe('IPC Handlers', () => {
  let mockConnectionManager: any;

  beforeEach(() => {
    vi.clearAllMocks();
    handlers.clear();
    listeners.clear();
    mockConnectionManager = {
      hasDaemons: vi.fn().mockReturnValue(true),
      getDefaultDaemonId: vi.fn().mockReturnValue('localhost'),
      getAllSessions: vi.fn().mockReturnValue([]),
      connectAll: vi.fn(),
      disconnectAll: vi.fn(),
      addConnection: vi.fn(),
      connect: vi.fn(),
      disconnect: vi.fn(),
      removeConnection: vi.fn(),
      getConnectionStatuses: vi.fn().mockReturnValue([]),
      spawn: vi.fn(),
      input: vi.fn(),
      resize: vi.fn(),
      close: vi.fn(),
      rename: vi.fn(),
      addAndConnect: vi.fn(),
      getUpdateStates: vi.fn().mockReturnValue([]),
      updateDaemon: vi.fn().mockResolvedValue('0.5.0-rc.16'),
      setReleasesClient: vi.fn(),
    };
    registerIpcHandlers(mockConnectionManager);
  });

  describe('pty:spawn', () => {
    it('registers a handler', () => {
      expect(handlers.has('pty:spawn')).toBe(true);
    });

    it('validates name is required', () => {
      const handler = handlers.get('pty:spawn')!;
      expect(() => handler({}, { name: '', cwd: '/tmp' })).toThrow('non-empty name');
    });

    it('validates cwd is required', () => {
      const handler = handlers.get('pty:spawn')!;
      expect(() => handler({}, { name: 'test', cwd: '' })).toThrow('non-empty cwd');
    });

    it('routes to default daemon when daemonId not provided', () => {
      const handler = handlers.get('pty:spawn')!;
      handler({}, { name: 'test', cwd: '/tmp' });
      expect(mockConnectionManager.spawn).toHaveBeenCalledWith('localhost', 'test', '/tmp', undefined);
    });

    it('routes to explicit daemonId when provided', () => {
      const handler = handlers.get('pty:spawn')!;
      handler({}, { name: 'test', cwd: '/tmp', daemonId: 'vm-box' });
      expect(mockConnectionManager.spawn).toHaveBeenCalledWith('vm-box', 'test', '/tmp', undefined);
    });

    it('throws when no daemon is available', () => {
      mockConnectionManager.getDefaultDaemonId.mockReturnValue(null);
      const handler = handlers.get('pty:spawn')!;
      expect(() => handler({}, { name: 'test', cwd: '/tmp' })).toThrow('No daemon connected');
    });
  });

  describe('pty:resize', () => {
    it('validates sessionId is required', () => {
      const handler = handlers.get('pty:resize')!;
      expect(() => handler({}, { cols: 80, rows: 24 })).toThrow('sessionId');
    });

    it('validates cols and rows are numbers', () => {
      const handler = handlers.get('pty:resize')!;
      expect(() => handler({}, { sessionId: 'id', cols: 'x', rows: 24 })).toThrow('numeric');
    });

    it('delegates to connection manager', () => {
      const handler = handlers.get('pty:resize')!;
      handler({}, { sessionId: 'localhost:abc', cols: 120, rows: 40 });
      expect(mockConnectionManager.resize).toHaveBeenCalledWith('localhost:abc', 120, 40);
    });
  });

  describe('pty:close', () => {
    it('validates sessionId', () => {
      const handler = handlers.get('pty:close')!;
      expect(() => handler({}, {})).toThrow('sessionId');
    });

    it('delegates to connection manager', () => {
      const handler = handlers.get('pty:close')!;
      handler({}, { sessionId: 'localhost:abc' });
      expect(mockConnectionManager.close).toHaveBeenCalledWith('localhost:abc');
    });
  });

  describe('session:list', () => {
    it('delegates to connection manager', () => {
      const handler = handlers.get('session:list')!;
      handler({});
      expect(mockConnectionManager.getAllSessions).toHaveBeenCalled();
    });
  });

  describe('session:rename', () => {
    it('validates sessionId and name', () => {
      const handler = handlers.get('session:rename')!;
      expect(() => handler({}, { sessionId: 'id', name: '' })).toThrow('non-empty name');
    });

    it('delegates to connection manager', () => {
      const handler = handlers.get('session:rename')!;
      handler({}, { sessionId: 'localhost:abc', name: 'new-name' });
      expect(mockConnectionManager.rename).toHaveBeenCalledWith('localhost:abc', 'new-name');
    });
  });

  describe('pty:input', () => {
    it('registers a listener', () => {
      expect(listeners.has('pty:input')).toBe(true);
    });

    it('delegates to connection manager', () => {
      const listener = listeners.get('pty:input')!;
      listener({}, { sessionId: 'localhost:abc', data: 'hello' });
      expect(mockConnectionManager.input).toHaveBeenCalledWith('localhost:abc', 'hello');
    });

    it('silently drops invalid input', () => {
      const listener = listeners.get('pty:input')!;
      listener({}, { sessionId: 123, data: 'hello' });
      expect(mockConnectionManager.input).not.toHaveBeenCalled();
    });
  });

  describe('daemon management', () => {
    it('registers daemon:add, daemon:connect, daemon:disconnect, daemon:remove', () => {
      expect(handlers.has('daemon:add')).toBe(true);
      expect(handlers.has('daemon:connect')).toBe(true);
      expect(handlers.has('daemon:disconnect')).toBe(true);
      expect(handlers.has('daemon:remove')).toBe(true);
    });

    it('registers the mTLS add-and-connect handler', () => {
      expect(handlers.has('daemon:add-and-connect')).toBe(true);
    });
  });

  describe('github:releases:*', () => {
    let mockReleases: {
      latest: ReturnType<typeof vi.fn>;
      listSince: ReturnType<typeof vi.fn>;
      releaseByTag: ReturnType<typeof vi.fn>;
      clearCache: ReturnType<typeof vi.fn>;
    };

    beforeEach(() => {
      handlers.clear();
      mockReleases = {
        latest: vi.fn().mockResolvedValue({ tag: 'v0.0.1', version: '0.0.1', publishedAt: '', assets: [] }),
        listSince: vi.fn().mockResolvedValue([]),
        releaseByTag: vi.fn().mockResolvedValue({ tag: 'v0.0.1', version: '0.0.1', publishedAt: '', assets: [] }),
        clearCache: vi.fn(),
      };
      registerIpcHandlers(mockConnectionManager, undefined, mockReleases);
    });

    it('registers latest, list-since, and by-tag handlers', () => {
      expect(handlers.has('github:releases:latest')).toBe(true);
      expect(handlers.has('github:releases:list-since')).toBe(true);
      expect(handlers.has('github:releases:by-tag')).toBe(true);
    });

    it('latest() routes to the injected client', async () => {
      await handlers.get('github:releases:latest')!({});
      expect(mockReleases.latest).toHaveBeenCalledOnce();
    });

    it('list-since() rejects empty version arg', () => {
      expect(() => handlers.get('github:releases:list-since')!({}, '')).toThrow('non-empty version');
    });

    it('list-since() routes with the version arg', async () => {
      await handlers.get('github:releases:list-since')!({}, '0.5.0-rc.14');
      expect(mockReleases.listSince).toHaveBeenCalledWith('0.5.0-rc.14');
    });

    it('by-tag() rejects empty tag arg', () => {
      expect(() => handlers.get('github:releases:by-tag')!({}, '')).toThrow('non-empty tag');
    });

    it('by-tag() routes with the tag arg', async () => {
      await handlers.get('github:releases:by-tag')!({}, 'v0.5.0-rc.16');
      expect(mockReleases.releaseByTag).toHaveBeenCalledWith('v0.5.0-rc.16');
    });
  });

  describe('daemon:update-* (Sprint 28)', () => {
    let mockReleases: {
      latest: ReturnType<typeof vi.fn>;
      listSince: ReturnType<typeof vi.fn>;
      releaseByTag: ReturnType<typeof vi.fn>;
      clearCache: ReturnType<typeof vi.fn>;
    };

    beforeEach(() => {
      handlers.clear();
      mockReleases = {
        latest: vi.fn().mockResolvedValue({ tag: 'v0.5.0-rc.16', version: '0.5.0-rc.16', publishedAt: '', assets: [] }),
        listSince: vi.fn().mockResolvedValue([]),
        releaseByTag: vi.fn().mockResolvedValue({ tag: 'v0.5.0-rc.17', version: '0.5.0-rc.17', publishedAt: '', assets: [] }),
        clearCache: vi.fn(),
      };
      registerIpcHandlers(mockConnectionManager, undefined, mockReleases);
    });

    it('update-states returns the ConnectionManager snapshot', async () => {
      await handlers.get('daemon:update-states')!({});
      expect(mockConnectionManager.getUpdateStates).toHaveBeenCalledOnce();
    });

    it('update-trigger rejects a missing daemonId', async () => {
      await expect(handlers.get('daemon:update-trigger')!({}, {})).rejects.toThrow('daemonId');
    });

    it('update-trigger fetches latest by default and routes to updateDaemon', async () => {
      await handlers.get('daemon:update-trigger')!({}, { daemonId: 'pi4' });
      expect(mockReleases.latest).toHaveBeenCalledOnce();
      expect(mockConnectionManager.updateDaemon).toHaveBeenCalledWith(
        'pi4',
        expect.objectContaining({ version: '0.5.0-rc.16' }),
      );
    });

    it('update-trigger honors an explicit tag', async () => {
      await handlers.get('daemon:update-trigger')!({}, { daemonId: 'pi4', tag: 'v0.5.0-rc.17' });
      expect(mockReleases.releaseByTag).toHaveBeenCalledWith('v0.5.0-rc.17');
      expect(mockConnectionManager.updateDaemon).toHaveBeenCalledWith(
        'pi4',
        expect.objectContaining({ version: '0.5.0-rc.17' }),
      );
    });
  });
});
