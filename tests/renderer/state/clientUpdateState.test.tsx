import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { useClientUpdateState, pickClientBadge } from '../../../src/renderer/state/clientUpdateState';

type Listener = (u: unknown) => void;

describe('useClientUpdateState (Sprint 29)', () => {
  let availableCb: Listener | null;
  const listeners = new Set<Listener>();

  beforeEach(() => {
    availableCb = null;
    listeners.clear();
    (window as unknown as { switchboard: unknown }).switchboard = {
      client: {
        currentVersion: vi.fn().mockResolvedValue('0.5.0-rc.15'),
        isSelfUpdateable: vi.fn().mockResolvedValue(true),
        availableUpdate: vi.fn().mockResolvedValue(null),
        pendingStatus: vi.fn().mockResolvedValue(null),
        onAvailableChanged: vi.fn((cb: Listener) => {
          listeners.add(cb);
          availableCb = cb;
          return () => { listeners.delete(cb); };
        }),
      },
    };
  });

  afterEach(() => {
    delete (window as unknown as { switchboard?: unknown }).switchboard;
  });

  it('seeds state from the client namespace', async () => {
    const { result } = renderHook(() => useClientUpdateState());
    await waitFor(() => {
      expect(result.current.currentVersion).toBe('0.5.0-rc.15');
    });
    expect(result.current.selfUpdateable).toBe(true);
    expect(result.current.available).toBeNull();
    expect(result.current.pending).toBeNull();
  });

  it('updates when onAvailableChanged fires', async () => {
    const { result } = renderHook(() => useClientUpdateState());
    await waitFor(() => {
      expect(result.current.currentVersion).toBe('0.5.0-rc.15');
    });
    const payload = {
      version: '0.5.0-rc.16', tag: 'v0.5.0-rc.16',
      publishedAt: '2026-12-05', assetName: 'Switchboard.AppImage',
      assetSize: 123, assetUrl: 'https://x',
    };
    act(() => { availableCb?.(payload); });
    await waitFor(() => expect(result.current.available).toEqual(payload));
  });

  it('is a safe no-op when window.switchboard.client is missing', () => {
    delete (window as unknown as { switchboard?: unknown }).switchboard;
    const { result } = renderHook(() => useClientUpdateState());
    expect(result.current.currentVersion).toBe('');
    expect(result.current.selfUpdateable).toBe(false);
  });

  it('surfaces pending status when the main process reports one', async () => {
    const api = (window as unknown as { switchboard: { client: Record<string, unknown> } }).switchboard.client;
    (api.pendingStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: 'reverted', targetVersion: '0.5.0-rc.16', previousVersion: '0.5.0-rc.15',
    });
    const { result } = renderHook(() => useClientUpdateState());
    await waitFor(() => expect(result.current.pending?.status).toBe('reverted'));
  });
});

describe('pickClientBadge', () => {
  const base = { currentVersion: '', selfUpdateable: true, available: null, pending: null };
  it('returns current when nothing is set', () => {
    expect(pickClientBadge(base)).toBe('current');
  });
  it('returns update when availableUpdate is set', () => {
    expect(pickClientBadge({
      ...base,
      available: { version: 'x', tag: 'v', publishedAt: '', assetName: '', assetSize: 0, assetUrl: '' },
    })).toBe('update');
  });
  it('returns rollback when pending status is reverted', () => {
    expect(pickClientBadge({
      ...base,
      pending: { status: 'reverted', targetVersion: 'x', previousVersion: 'y' },
    })).toBe('rollback');
  });
  it('prefers rollback over update when both would apply', () => {
    expect(pickClientBadge({
      ...base,
      available: { version: 'x', tag: 'v', publishedAt: '', assetName: '', assetSize: 0, assetUrl: '' },
      pending: { status: 'reverted', targetVersion: 'x', previousVersion: 'y' },
    })).toBe('rollback');
  });
});
