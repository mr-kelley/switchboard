---
sprint: 28
title: Daemon self-update over mTLS WSS (no-SSH update path)
milestone: Fleet
status: planned
issue: n/a (surfaced from the 2026-12-04 lab-update discussion)
---

# Goal

A paired client can update a remote daemon to a newer release without the operator opening an SSH session to the host. The daemon stages the new tarball, swaps its install directory atomically, systemd-restarts into the new version, and auto-reverts if the fresh daemon fails to come back cleanly. The sidebar surfaces per-daemon version state (current / update available / on rollback) with a right-click context menu for the full breakdown.

This sprint is the keystone of the user's goal to eliminate SSH from Switchboard lab operations entirely.

# Problem

Today, updating a remote daemon requires:

```
scp switchboard-daemon-<v>-<arch>.tar.gz host:~/.cache/
ssh host 'systemctl --user stop switchboard-daemon
          && tar xzf ~/.cache/… -C ~/.local/share/switchboard/
          && systemctl --user start switchboard-daemon'
```

Every daemon upgrade across the lab is an SSH round. The daemon already owns persistent state (sessions, buffers, pairings) and is reachable from paired clients over the mTLS WSS. That channel can carry the tarball too.

# Design

## Trust model

- mTLS already authenticates the client and proves it has a lab-CA-issued cert. A paired client is already shell-equivalent on the daemon user (session:spawn can run anything). Shipping a `daemon:update` message on the same channel raises the elevation from "noisy shell access" to "quiet binary swap" — but does not change which principals can act.
- **v1: trust mTLS alone.** No tarball signing. Explicit client-side UX confirmation before pushing an update so the operator can't shoot themselves in the foot with a wrong-arch or wrong-version payload.
- **Follow-up (BACKLOG under v6):** signed tarballs. A dedicated lab-release-signing key, verified by the daemon against an embedded pubkey. Raises the bar from "stolen client cert" to "stolen client cert + stolen signing key" for a stealth binary swap.

## Protocol

### New message

```ts
// src/shared/protocol.ts
export interface DaemonUpdateMessage extends BaseMessage {
  type: 'daemon:update';
  tarball: string;         // base64 — the new daemon tarball
  sha256: string;          // hex — expected SHA256 of the *decoded* tarball bytes
  targetVersion: string;   // '0.5.0-rc.16'
  targetArch: string;      // 'linux-x64' | 'linux-arm64' | 'linux-armv7l'
}

export type DaemonUpdateResponse =
  | { type: 'daemon:update-staged'; version: string }
  | { type: 'daemon:update-rejected'; reason: string };
```

Rationale: base64 keeps the protocol JSON-only (ws's current serializer). Tarballs are ~35MB; base64 inflates to ~47MB per frame. `ws` supports this natively; LAN upload is sub-second.

### Extended `auth:ok`

Two new optional fields:

```ts
export interface AuthOkMessage extends BaseMessage {
  type: 'auth:ok';
  daemonId: string;
  version: string;              // already present
  arch?: string;                // NEW — 'linux-x64' | 'linux-arm64' | 'linux-armv7l'
  rollbackVersion?: string;     // NEW — set only when the watchdog has reverted from a failed update
  // …existing fields…
}
```

Older clients silently ignore unknown fields (forward-compat; matches the Sprint 25 pattern). Older daemons respond to `daemon:update` with a `protocol-error` — the client treats that as "daemon too old to self-update; fall back to the SSH recipe" and surfaces a one-line notice.

## Install tree reshape

Today the tarball installs as:

```
~/.local/share/switchboard/
  switchboard-daemon/
    bin/node
    dist/daemon/
    node_modules/
```

For self-update, we need versioned directories + a `current` symlink so swap is atomic:

```
~/.local/share/switchboard/
  current -> switchboard-daemon-0.5.0-rc.16-linux-arm64
  switchboard-daemon-0.5.0-rc.15-linux-arm64/   (old, retained for rollback)
  switchboard-daemon-0.5.0-rc.16-linux-arm64/   (new)
```

Changes:

- `scripts/build-daemon-tarball.sh`: extracts to `switchboard-daemon-${VERSION}-${ARCH}/` instead of `switchboard-daemon/`.
- Systemd unit template (everywhere one is produced — `remote-provisioner.ts`, `install-daemon-for-user.sh`, `systemd-installer.ts`): `ExecStart=%h/.local/share/switchboard/current/bin/node %h/.local/share/switchboard/current/dist/daemon/daemon/daemon.js`.
- **One-time migration** on an existing installed host (no `current` symlink exists, only a `switchboard-daemon/` dir): the first successful update on that host renames `switchboard-daemon/` → `switchboard-daemon-<current-version>-<arch>/` and creates the symlink before swapping to the new version. Driven by a `migrateInstallLayout()` step at the top of the update flow.

## Daemon-side update flow

1. Receive `daemon:update { tarball, sha256, targetVersion, targetArch }` on the authenticated WSS.
2. Reject if `targetArch !== process.arch`-derived label. (Can't execute a wrong-arch binary.)
3. Decode base64. Verify SHA256 matches `sha256`. Mismatch → `daemon:update-rejected { reason: 'checksum-mismatch' }`.
4. Extract into `~/.switchboard/updates/switchboard-daemon-<targetVersion>-<targetArch>/` (scratch area, not install tree yet).
5. Validate the extracted tree:
   - `bin/node` exists and is executable
   - `dist/daemon/daemon/daemon.js` exists
   - `node_modules/ws/`, `node_modules/node-pty/build/Release/pty.node` exist
   - `file bin/node` and `file node_modules/node-pty/build/Release/pty.node` ARCH magic matches `targetArch`
6. Move the validated tree into `~/.local/share/switchboard/switchboard-daemon-<targetVersion>-<targetArch>/`.
7. Call `migrateInstallLayout()` if needed (first-time migration from unversioned install).
8. Write `~/.switchboard/update-marker.json`:
   ```json
   {
     "incoming": "0.5.0-rc.16",
     "previous": "0.5.0-rc.15",
     "previousDir": "switchboard-daemon-0.5.0-rc.15-linux-arm64",
     "incomingDir": "switchboard-daemon-0.5.0-rc.16-linux-arm64",
     "startedAt": "2026-12-04T13:05:22-06:00",
     "attempts": 0
   }
   ```
9. Atomic symlink swap:
   ```
   ln -sfn switchboard-daemon-<targetVersion>-<targetArch> current.new
   mv -Tf current.new current
   ```
10. Send `daemon:update-staged { version: targetVersion }`.
11. Request a systemd restart via `systemctl --user restart switchboard-daemon`. This is safe from within the service — `systemd --user` runs the restart after the daemon exits.
12. Exit cleanly.

## Watchdog / rollback

A shipped-with-the-tarball shell script, `scripts/switchboard-daemon-watchdog.sh`, extracted to `current/bin/switchboard-daemon-watchdog.sh`. Hooked from the systemd unit two ways:

```
[Service]
ExecStartPre=%h/.local/share/switchboard/current/bin/switchboard-daemon-watchdog.sh pre-start
ExecStopPost=%h/.local/share/switchboard/current/bin/switchboard-daemon-watchdog.sh post-stop
```

### Behavior

- **`pre-start`**: read `update-marker.json`.
  - No marker → no update in flight; exit 0.
  - Marker present, `status` field absent: this is the first start after an update. Increment `attempts`. Exit 0 so the daemon can try to start.
  - Marker present, `attempts >= 2`: the daemon has failed twice. Revert:
    1. `ln -sfn <previousDir> current.new && mv -Tf current.new current`
    2. Rewrite marker with `{ status: "reverted", revertedAt }`.
    3. Exit 0 — systemd then starts the daemon from the reverted `current`.
- **`post-stop`**: read `update-marker.json`.
  - No marker → nothing to do.
  - Marker + daemon exited cleanly (service result SUCCESS) within 10s of its last pre-start → write `{ status: "verified" }` and clear the active fields.
  - Marker + daemon exited with an error → leave attempts intact so the next `pre-start` increments and potentially reverts.

### `auth:ok` surfacing

After daemon starts, it reads `update-marker.json` once. If `status === "reverted"`, it caches `rollbackVersion = marker.incoming` and reports it in every `auth:ok` for the lifetime of the process (cleared by the operator via the next successful update).

## Client-side

### Data model additions

`DaemonConnection` grows:

- `currentVersion: string` (from `auth:ok`)
- `arch?: string` (from `auth:ok`)
- `rollbackVersion?: string` (from `auth:ok`)
- `availableVersion?: ReleaseInfo` (resolved from Sprint 27's GitHub Releases client; filtered to arch-matching assets)

Resolution of `availableVersion`:
- On daemon connect + every 10 min while connected: call `window.switchboard.releases.latest()`.
- If `latest.version > currentVersion` AND there's an asset matching `arch` → set `availableVersion = latest`.
- Rate-limit errors → log once and leave `availableVersion` undefined; UI treats "unknown" as "up to date" to avoid alarm-fatigue.

### Update flow UX

- Entry points:
  - Preferences → Daemons → daemon row → "Update daemon" button (visible when `availableVersion` is set).
  - Right-click on a session tab → `Daemon` submenu → `Update to <version>…` (same entry).
  - Right-click on a group header → `Daemon` submenu → `Update to <version>…`.
- Confirmation dialog shows: current version, target version, arch, source asset URL, size. Operator must click Confirm.
- Client fetches the asset via `fetch(downloadUrl)` (streams to a Blob/ArrayBuffer), computes SHA256 locally, compares against the asset's `digest` field (when GitHub provides one — shipped on all releases since GitHub introduced the field; falls back to computing from the downloaded bytes when absent).
- Client sends `daemon:update { tarball: base64, sha256, targetVersion, targetArch }`.
- Progress bar in the dialog (upload bytes vs total).
- `daemon:update-staged` → dialog switches to "Daemon restarting…" state.
- Daemon disconnects; existing reconnect-with-backoff path kicks in.
- On reconnect, `auth:ok` reports the new version → dialog closes, toast "Daemon updated to 0.5.0-rc.16."
- If reconnect reports `rollbackVersion` matching the target we just sent → toast "Update rolled back — the daemon reverted to <previous>." Red, persistent until dismissed.

### Sidebar version UX

- Existing session-status dot is unchanged (working / idle / needs-attention).
- Add a second 6px dot in the tab's upper-right corner:
  - **current** → no dot.
  - **update-available** → blue (tooltip: "0.5.0-rc.16 available").
  - **on-rollback** → amber (tooltip: "reverted from 0.5.0-rc.16 — check daemon logs").
- Same dot on each group header.

### Right-click context menu additions

Add a `Daemon` submenu at the top of the existing session context menu AND the group-header context menu:

- `Version: 0.5.0-rc.15`
- `Arch: linux-arm64`
- `Rollback version: 0.5.0-rc.14`  *(only if applicable)*
- `Update to 0.5.0-rc.16…`  *(only if applicable; opens the confirmation dialog)*

The group-header context menu is new — today group headers have only a collapse affordance, not a right-click menu. Add one using the existing `ContextMenu` component.

# Scope

### Daemon
- `src/daemon/updater.ts` (new) — the whole staging + validation + swap + restart flow.
- `src/daemon/daemon.ts` — handle `daemon:update`, read `update-marker.json` on startup, surface `arch` + `rollbackVersion` in `auth:ok`.
- `src/shared/protocol.ts` — new message types + extended `auth:ok`.

### Install
- `scripts/build-daemon-tarball.sh` — versioned top-level dir.
- `scripts/switchboard-daemon-watchdog.sh` — new.
- `src/main/remote-provisioner.ts`, `scripts/install-daemon-for-user.sh`, `src/main/systemd-installer.ts` — emit the new `ExecStart` form (symlink path) + `ExecStartPre`/`ExecStopPost` hooks for the watchdog.

### Client
- `src/main/connection-manager.ts` — resolve `availableVersion` per daemon; new state fields; `updateDaemon(daemonId, release)` method.
- `src/renderer/components/PreferencesModal.tsx` — "Update daemon" button + confirmation dialog.
- `src/renderer/components/Sidebar.tsx` — version-state dot on tab + group header.
- `src/renderer/components/ContextMenu.tsx` — `Daemon` submenu renderer (shared between session-tab and group-header mounts).
- `src/renderer/components/Sidebar.tsx` — mount a context menu on group headers.

### Specs
- `specs/src/daemon/updater-spec.md` (new).
- `specs/src/shared/protocol-spec.md` — amend for new message + extended `auth:ok`.
- `specs/scripts/switchboard-daemon-watchdog-spec.md` (new).

# Non-goals

- Signed tarballs — BACKLOG under v6, as the strict follow-up to this sprint.
- Client self-update — Sprint 29.
- Downgrade flow beyond the automatic rollback — operator SSH is still available for the rare "I need to go backwards by three releases" case.
- Release channels / version pinning — latest is the only target in v1.
- Scheduled / background updates — every update is operator-initiated.
- Re-provisioning a daemon that reverted and keeps failing — out of scope; operator SSH recovers.

# Dependencies

- **Sprint 27 (must land first).** This sprint consumes `src/main/github-releases-client.ts` and its IPC surface.

# Tests

### Daemon unit

- `tests/daemon/updater.test.ts`:
  - Happy path: valid tarball + matching SHA → extracts, validates, swaps symlink, writes marker, exits cleanly.
  - Reject on checksum mismatch.
  - Reject on wrong arch.
  - Reject on malformed tree (missing `bin/node`, missing `pty.node`, wrong `file` magic).
  - Install-tree migration: if `current` symlink absent and unversioned `switchboard-daemon/` exists, it's moved into a versioned dir first.
- `tests/daemon/daemon.test.ts`:
  - `auth:ok` reports `arch` and optional `rollbackVersion` from the marker.
  - `daemon:update` is routed to the updater.

### Protocol

- `tests/shared/protocol.test.ts`: `daemon:update` and `daemon:update-staged`/`daemon:update-rejected` round-trip; optional `arch`/`rollbackVersion` on `auth:ok` are forward-compatible (older daemons without them parse fine).

### Watchdog (shell, fixture-driven)

- `tests/scripts/watchdog.test.sh` (or vitest-driven via a node child_process harness):
  - No marker → `pre-start` and `post-stop` are no-ops.
  - Marker + first `pre-start` increments `attempts` from 0 to 1.
  - Marker + two failed `pre-start`s → symlink reverts, marker set to `{ status: "reverted" }`.
  - Marker + successful boot (`post-stop` with SUCCESS code within window) → marker set to `{ status: "verified" }`.

### Client

- `tests/main/connection-manager.test.ts`:
  - `availableVersion` resolves correctly from a mocked Releases client; newer version + matching arch → set; older or no-match → unset.
  - Rate-limit error leaves `availableVersion` unset without throwing.
- `tests/main/connection-manager.test.ts` + `tests/renderer/components/Sidebar.test.tsx`:
  - Version-state dot renders blue/amber/absent per daemon state.
- `tests/renderer/components/ContextMenu.test.tsx`:
  - `Daemon` submenu renders the four lines correctly; "Update to…" only visible when `availableVersion` is set.
- `tests/renderer/components/PreferencesModal.test.tsx`:
  - "Update daemon" button visible iff `availableVersion` is set.
  - Clicking it opens the confirmation dialog with correct asset details.

### Live verification

- Update the localhost daemon from one rc to the next via the client UI. Confirm `current` symlink flipped and systemd restarted.
- Update a Pi (arm64 daemon) from one version to the next. Confirm daemon reconnects, version-state dot clears.
- Force a rollback by shipping a known-bad tarball (one where the embedded `bin/node` is wrong-arch — bypass the client's arch filter via DevTools). Confirm:
  - Daemon's new version fails to start twice.
  - Watchdog reverts the symlink.
  - Daemon reports `rollbackVersion` on next `auth:ok`.
  - Sidebar shows the amber on-rollback dot.
  - Context menu shows `Rollback version: <failed>`.

# Branch

- `work/<ts>/daemon-self-update` → `stage/test/daemon-self-update` → `main` (Profile B, strict 1:1 — this sprint touches the daemon so DEC-000002 bundling does NOT apply).

# Decisions to log during implementation

Class B events, each with a commit SHA link:

- **Trust model for daemon self-update:** trust mTLS alone in v1, no tarball signing. Signed tarballs tracked as the v6 follow-up on BACKLOG.
- **Install-tree reshape:** `switchboard-daemon-<version>-<arch>/` + `current` symlink. Changes install shape for every future deployment; one-time in-place migration for existing hosts.
- **Protocol addition:** `daemon:update`, `daemon:update-staged`, `daemon:update-rejected`, plus extended `auth:ok`. Forward-compat posture (old clients/daemons degrade gracefully).
- **Base64 for in-band tarball:** keeps ws's JSON serialization; alternative was a parallel binary frame path. Chose base64 for simplicity; 47MB/frame is fine on LAN mTLS.
