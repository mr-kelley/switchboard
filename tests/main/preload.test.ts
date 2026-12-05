import { describe, it, expect, vi, beforeEach } from 'vitest';

let exposedApi: Record<string, unknown> = {};

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: vi.fn((channel: string, api: Record<string, unknown>) => {
      if (channel === 'switchboard') {
        exposedApi = api;
      }
    }),
  },
}));

describe('preload script', () => {
  beforeEach(() => {
    exposedApi = {};
    vi.resetModules();
  });

  it('exposes a switchboard API via contextBridge', async () => {
    await import('../../src/main/preload');
    expect(exposedApi).toBeDefined();
    expect(Object.keys(exposedApi).length).toBeGreaterThan(0);
  });

  it('exposes platform information', async () => {
    await import('../../src/main/preload');
    expect(exposedApi.platform).toBe(process.platform);
  });

  it('does not expose ipcRenderer directly', async () => {
    await import('../../src/main/preload');
    expect(exposedApi).not.toHaveProperty('ipcRenderer');
  });

  it('does not expose require or other Node globals', async () => {
    await import('../../src/main/preload');
    expect(exposedApi).not.toHaveProperty('require');
    expect(exposedApi).not.toHaveProperty('process');
    expect(exposedApi).not.toHaveProperty('Buffer');
  });

  it('exposes releases.latest / listSince / byTag', async () => {
    await import('../../src/main/preload');
    const releases = (exposedApi as { releases?: Record<string, unknown> }).releases;
    expect(releases).toBeDefined();
    expect(typeof releases!.latest).toBe('function');
    expect(typeof releases!.listSince).toBe('function');
    expect(typeof releases!.byTag).toBe('function');
  });

  it('exposes daemon.updateStates / onUpdateState / triggerUpdate (Sprint 28)', async () => {
    await import('../../src/main/preload');
    const daemon = (exposedApi as { daemon?: Record<string, unknown> }).daemon;
    expect(daemon).toBeDefined();
    expect(typeof daemon!.updateStates).toBe('function');
    expect(typeof daemon!.onUpdateState).toBe('function');
    expect(typeof daemon!.triggerUpdate).toBe('function');
  });

  it('exposes client.currentVersion / isSelfUpdateable / availableUpdate / onAvailableChanged / triggerUpdate / cancelPending / pendingStatus (Sprint 29)', async () => {
    await import('../../src/main/preload');
    const client = (exposedApi as { client?: Record<string, unknown> }).client;
    expect(client).toBeDefined();
    expect(typeof client!.currentVersion).toBe('function');
    expect(typeof client!.isSelfUpdateable).toBe('function');
    expect(typeof client!.availableUpdate).toBe('function');
    expect(typeof client!.onAvailableChanged).toBe('function');
    expect(typeof client!.triggerUpdate).toBe('function');
    expect(typeof client!.cancelPending).toBe('function');
    expect(typeof client!.pendingStatus).toBe('function');
  });
});
