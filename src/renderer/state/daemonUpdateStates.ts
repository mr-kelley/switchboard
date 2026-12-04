import { useEffect, useState } from 'react';
import type { DaemonUpdateState } from '../../shared/types';

/**
 * Sprint 28 — subscribe to per-daemon update state from the main process.
 * The main process broadcasts a `daemon:update-state` event whenever any of
 * { version, arch, rollbackVersion, availableVersion } changes for a daemon.
 * On mount we pull the current snapshot via `daemon.updateStates()`.
 */
export function useDaemonUpdateStates(): Record<string, DaemonUpdateState> {
  const [states, setStates] = useState<Record<string, DaemonUpdateState>>({});

  useEffect(() => {
    let cancelled = false;
    const api = window.switchboard?.daemon as
      | { updateStates?: () => Promise<DaemonUpdateState[]>; onUpdateState?: (cb: (s: DaemonUpdateState) => void) => () => void }
      | undefined;
    // Defensive: pre-Sprint-28 clients (and older test mocks) may not have
    // the update-state API; behave as "no data" in that case.
    if (!api || typeof api.updateStates !== 'function' || typeof api.onUpdateState !== 'function') {
      return;
    }
    void api.updateStates().then((snapshot: DaemonUpdateState[]) => {
      if (cancelled) return;
      const next: Record<string, DaemonUpdateState> = {};
      for (const s of snapshot) next[s.daemonId] = s;
      setStates(next);
    });
    const unsubscribe = api.onUpdateState((state: DaemonUpdateState) => {
      setStates((prev) => ({ ...prev, [state.daemonId]: state }));
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  return states;
}

/**
 * Pick the version-state the sidebar should render for a given daemon group:
 *  - 'rollback' → amber dot, something regressed.
 *  - 'update'   → blue dot, a newer release is available.
 *  - 'current'  → no dot.
 *  - 'unknown'  → no dot (we don't know the daemon's version).
 */
export function pickVersionBadge(
  state: DaemonUpdateState | undefined,
): 'current' | 'update' | 'rollback' | 'unknown' {
  if (!state) return 'unknown';
  if (state.rollbackVersion) return 'rollback';
  if (state.availableVersion) return 'update';
  if (!state.version) return 'unknown';
  return 'current';
}
