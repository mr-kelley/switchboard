// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import type { SessionInfo, SessionGroup, DaemonUpdateState } from '../../../src/shared/types';
import {
  daemonIdOf,
  hostGroupKey,
  computeGroups,
  moveToGroup,
  toggleCollapse,
  isGroupKey,
  applyGroupOrder,
  daemonIdFromGroupKey,
  buildDaemonSubmenu,
  type ComputedGroup,
} from '../../../src/renderer/components/Sidebar';
import { pickVersionBadge } from '../../../src/renderer/state/daemonUpdateStates';

function s(id: string, status: SessionInfo['status'] = 'idle'): SessionInfo {
  return { id, name: id, cwd: '/', command: '', pid: 1, status };
}

describe('daemonIdOf / hostGroupKey', () => {
  it('extracts the daemon id from a composite session id', () => {
    expect(daemonIdOf('localhost:abc')).toBe('localhost');
    expect(daemonIdOf('vm-a:xyz')).toBe('vm-a');
    expect(daemonIdOf('noColon')).toBe('');
  });
  it('builds host group keys', () => {
    expect(hostGroupKey('localhost')).toBe('daemon-localhost');
  });
});

describe('computeGroups', () => {
  const names = { localhost: 'Localhost', 'vm-a': 'VM A' };

  it('groups by host when there are no custom groups', () => {
    const groups = computeGroups([s('localhost:s1'), s('localhost:s2'), s('vm-a:s3')], {}, names);
    expect(groups.map((g) => g.key)).toEqual(['daemon-localhost', 'daemon-vm-a']);
    expect(groups[0].name).toBe('Localhost');
    expect(groups[0].sessions.map((x) => x.id)).toEqual(['localhost:s1', 'localhost:s2']);
    expect(groups[1].name).toBe('VM A');
  });

  it('honors explicit custom-group membership', () => {
    const custom: Record<string, SessionGroup> = {
      'group-1': { name: 'Work', collapsed: false, sessionIds: ['localhost:s2'] },
    };
    const groups = computeGroups([s('localhost:s1'), s('localhost:s2')], custom, names);
    const work = groups.find((g) => g.key === 'group-1')!;
    expect(work.name).toBe('Work');
    expect(work.sessions.map((x) => x.id)).toEqual(['localhost:s2']);
    const host = groups.find((g) => g.key === 'daemon-localhost')!;
    expect(host.sessions.map((x) => x.id)).toEqual(['localhost:s1']);
  });

  it('reflects collapsed state and falls back for stale group refs', () => {
    const custom: Record<string, SessionGroup> = {
      'daemon-localhost': { name: 'Localhost', collapsed: true, sessionIds: ['localhost:gone', 'localhost:s1'] },
    };
    const groups = computeGroups([s('localhost:s1')], custom, names);
    expect(groups[0].collapsed).toBe(true);
    // stale id 'localhost:gone' is filtered; existing one ordered first
    expect(groups[0].sessions.map((x) => x.id)).toEqual(['localhost:s1']);
  });
});

describe('moveToGroup', () => {
  it('removes the session from other groups and adds it to the target', () => {
    const groups: Record<string, SessionGroup> = {
      'group-1': { name: 'Work', collapsed: false, sessionIds: ['localhost:s1'] },
    };
    const next = moveToGroup(groups, 'localhost:s1', 'group-2', 'Play');
    expect(next['group-1'].sessionIds).toEqual([]);
    expect(next['group-2'].sessionIds).toEqual(['localhost:s1']);
    expect(next['group-2'].name).toBe('Play');
  });

  it('preserves an existing target group name', () => {
    const groups: Record<string, SessionGroup> = {
      'group-2': { name: 'Existing', collapsed: false, sessionIds: [] },
    };
    const next = moveToGroup(groups, 'localhost:s1', 'group-2', 'Ignored');
    expect(next['group-2'].name).toBe('Existing');
    expect(next['group-2'].sessionIds).toEqual(['localhost:s1']);
  });
});

describe('toggleCollapse', () => {
  it('flips collapsed and materializes a missing group', () => {
    const next = toggleCollapse({}, 'daemon-localhost', 'Localhost');
    expect(next['daemon-localhost'].collapsed).toBe(true);
    const back = toggleCollapse(next, 'daemon-localhost', 'Localhost');
    expect(back['daemon-localhost'].collapsed).toBe(false);
  });
});

describe('isGroupKey', () => {
  it('matches host-default and custom group keys', () => {
    expect(isGroupKey('daemon-localhost')).toBe(true);
    expect(isGroupKey('daemon-vm-a.tallship')).toBe(true);
    expect(isGroupKey('group-abc-123')).toBe(true);
  });

  it('rejects composite session ids (which contain a colon)', () => {
    expect(isGroupKey('localhost:session-1')).toBe(false);
    expect(isGroupKey('vm-a:xyz')).toBe(false);
    expect(isGroupKey('')).toBe(false);
  });
});

describe('applyGroupOrder', () => {
  function g(key: string): ComputedGroup {
    return { key, name: key, collapsed: false, sessions: [] };
  }

  it('is a no-op when the order list is empty', () => {
    const input = [g('daemon-a'), g('daemon-b'), g('daemon-c')];
    expect(applyGroupOrder(input, []).map((x) => x.key))
      .toEqual(['daemon-a', 'daemon-b', 'daemon-c']);
  });

  it('reorders groups to match the supplied order', () => {
    const input = [g('daemon-a'), g('daemon-b'), g('daemon-c')];
    const out = applyGroupOrder(input, ['daemon-c', 'daemon-a', 'daemon-b']);
    expect(out.map((x) => x.key)).toEqual(['daemon-c', 'daemon-a', 'daemon-b']);
  });

  it('appends unlisted groups at the end in their original relative order', () => {
    const input = [g('daemon-a'), g('daemon-new1'), g('daemon-b'), g('daemon-new2')];
    const out = applyGroupOrder(input, ['daemon-b', 'daemon-a']);
    expect(out.map((x) => x.key)).toEqual(['daemon-b', 'daemon-a', 'daemon-new1', 'daemon-new2']);
  });

  it('ignores order entries that do not match any current group (stale ids)', () => {
    const input = [g('daemon-a'), g('daemon-b')];
    const out = applyGroupOrder(input, ['daemon-stale', 'daemon-b', 'daemon-a']);
    expect(out.map((x) => x.key)).toEqual(['daemon-b', 'daemon-a']);
  });

  it('is stable against duplicate ids in the order list', () => {
    const input = [g('daemon-a'), g('daemon-b')];
    const out = applyGroupOrder(input, ['daemon-a', 'daemon-a', 'daemon-b']);
    expect(out.map((x) => x.key)).toEqual(['daemon-a', 'daemon-b']);
  });
});

// ---- Sprint 28 — Daemon submenu + version badge helpers ----

describe('daemonIdFromGroupKey', () => {
  it('returns the daemon id for a daemon-* key', () => {
    expect(daemonIdFromGroupKey('daemon-pi4')).toBe('pi4');
    expect(daemonIdFromGroupKey('daemon-localhost')).toBe('localhost');
  });

  it('returns null for custom group keys', () => {
    expect(daemonIdFromGroupKey('group-abc')).toBeNull();
  });

  it('returns null for malformed keys', () => {
    expect(daemonIdFromGroupKey('daemon-')).toBeNull();
    expect(daemonIdFromGroupKey('')).toBeNull();
  });
});

describe('pickVersionBadge', () => {
  it('returns unknown with no state or no version', () => {
    expect(pickVersionBadge(undefined)).toBe('unknown');
    expect(pickVersionBadge({ daemonId: 'x' })).toBe('unknown');
  });

  it('returns rollback when rollbackVersion is set', () => {
    expect(pickVersionBadge({ daemonId: 'x', version: '0.5.0-rc.15', rollbackVersion: '0.5.0-rc.16' })).toBe('rollback');
  });

  it('returns update when an availableVersion is present', () => {
    expect(pickVersionBadge({
      daemonId: 'x', version: '0.5.0-rc.15',
      availableVersion: { tag: 'v0.5.0-rc.16', version: '0.5.0-rc.16', publishedAt: '', assets: [] },
    })).toBe('update');
  });

  it('returns current when the daemon has a version and no update/rollback', () => {
    expect(pickVersionBadge({ daemonId: 'x', version: '0.5.0-rc.15' })).toBe('current');
  });

  it('rollback wins over an incidental availableVersion', () => {
    expect(pickVersionBadge({
      daemonId: 'x', version: '0.5.0-rc.15', rollbackVersion: '0.5.0-rc.16',
      availableVersion: { tag: 'v0.5.0-rc.17', version: '0.5.0-rc.17', publishedAt: '', assets: [] },
    })).toBe('rollback');
  });
});

describe('buildDaemonSubmenu', () => {
  const availableRelease = {
    tag: 'v0.5.0-rc.16',
    version: '0.5.0-rc.16',
    publishedAt: '',
    assets: [],
  };

  it('always surfaces Version — even when unknown', () => {
    const items = buildDaemonSubmenu(undefined, () => {});
    expect(items[0].label).toBe('Version: unknown');
    expect(items).toHaveLength(1);
  });

  it('includes Arch when known', () => {
    const state: DaemonUpdateState = { daemonId: 'x', version: '0.5.0-rc.15', arch: 'linux-arm64' };
    const items = buildDaemonSubmenu(state, () => {});
    expect(items.map((i) => i.label)).toEqual(['Version: 0.5.0-rc.15', 'Arch: linux-arm64']);
  });

  it('includes Rollback version when set', () => {
    const state: DaemonUpdateState = { daemonId: 'x', version: '0.5.0-rc.15', rollbackVersion: '0.5.0-rc.16' };
    const items = buildDaemonSubmenu(state, () => {});
    const labels = items.map((i) => i.label);
    expect(labels).toContain('Rollback version: 0.5.0-rc.16');
  });

  it('includes Update to <v>… with an action when availableVersion is set', () => {
    const state: DaemonUpdateState = {
      daemonId: 'x', version: '0.5.0-rc.15', arch: 'linux-x64', availableVersion: availableRelease,
    };
    let fired = 0;
    const items = buildDaemonSubmenu(state, () => { fired++; });
    const update = items.find((i) => i.label.startsWith('Update to'));
    expect(update?.label).toBe('Update to 0.5.0-rc.16…');
    update?.action?.();
    expect(fired).toBe(1);
  });

  it('omits Update when availableVersion equals current version', () => {
    const state: DaemonUpdateState = {
      daemonId: 'x', version: '0.5.0-rc.16', availableVersion: availableRelease,
    };
    const items = buildDaemonSubmenu(state, () => {});
    expect(items.some((i) => i.label.startsWith('Update to'))).toBe(false);
  });
});
