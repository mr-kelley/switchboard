import { useEffect, useState } from 'react';
import type { ClientAvailableUpdate, ClientPendingStatus } from '../../shared/types';

export interface ClientUpdateState {
  currentVersion: string;
  selfUpdateable: boolean;
  available: ClientAvailableUpdate | null;
  pending: { status: ClientPendingStatus; targetVersion: string; previousVersion: string } | null;
}

/**
 * Sprint 29 — subscribe to client self-update state from the main process.
 * Defensive against older test harness mocks: returns a zero state when
 * `window.switchboard.client` is absent or incomplete.
 */
export function useClientUpdateState(): ClientUpdateState {
  const [state, setState] = useState<ClientUpdateState>({
    currentVersion: '',
    selfUpdateable: false,
    available: null,
    pending: null,
  });

  useEffect(() => {
    const api = window.switchboard?.client;
    if (!api || typeof api.currentVersion !== 'function' || typeof api.onAvailableChanged !== 'function') {
      return;
    }
    let cancelled = false;

    void Promise.all([
      api.currentVersion(),
      api.isSelfUpdateable(),
      api.availableUpdate(),
      api.pendingStatus(),
    ]).then(([currentVersion, selfUpdateable, available, pending]) => {
      if (cancelled) return;
      setState({ currentVersion, selfUpdateable, available, pending });
    }).catch(() => { /* defensive */ });

    const unsubscribe = api.onAvailableChanged((available) => {
      setState((prev) => ({ ...prev, available }));
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  return state;
}

/**
 * Pick the version badge the Header should render:
 *   - 'rollback' → amber dot; the last update was reverted.
 *   - 'update'   → blue dot; a newer release is available.
 *   - 'current'  → no dot.
 */
export function pickClientBadge(state: ClientUpdateState): 'current' | 'update' | 'rollback' {
  if (state.pending?.status === 'reverted') return 'rollback';
  if (state.available) return 'update';
  return 'current';
}
