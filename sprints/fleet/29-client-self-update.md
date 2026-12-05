---
sprint: 29
title: Client self-update (Linux AppImage)
milestone: Fleet
status: implemented
issue: n/a (surfaced from BACKLOG v6 follow-up to Sprint 28)
---

# Goal

A running Switchboard client can detect that a newer release is available, download the new AppImage, verify it, and relaunch into the new version without the operator dropping to a shell or re-downloading manually. On a successful launch, the new AppImage replaces the old one in-place. On a failed launch, the previous AppImage is restored.

Together with Sprint 28 (remote daemon self-update), this closes the "no SSH in the lab" loop: a fresh Switchboard deployment is `scp`+`install-daemon-for-user.sh` once, and from then on both ends update themselves through the UI.

# Problem

Today, updating the client means:

```
cd ~/Downloads && wget https://github.com/mr-kelley/switchboard/releases/download/v0.5.0-rc.16/Switchboard-0.5.0-rc.16.AppImage
chmod +x Switchboard-0.5.0-rc.16.AppImage
mv Switchboard-0.5.0-rc.16.AppImage ~/Applications/Switchboard.AppImage   # if that's where it lives
```

Every client upgrade is a manual download. Sprint 27's GitHub Releases client already resolves the newest release and asset list; Sprint 28's version-state surfacing pattern (blue dot → update available, amber dot → on rollback) already exists in the renderer. Both are directly reusable.

# Design

## Trust model

- The AppImage is downloaded over HTTPS from `github.com`; TLS to a well-known third-party host is the integrity boundary in v1.
- v1: **no AppImage signature verification**. Matches Sprint 28's "trust mTLS in v1; signatures are a v6 follow-up" posture.
- Follow-up (BACKLOG under v6): sign AppImages with the same lab-release-signing key tracked for daemon tarballs. Paired work — one signing key, both targets.

## Platform scope

- **v1: Linux AppImage x64 only.** That is the project's only shipped `electron-builder` target today (`package.json` → `build.linux.target[0]`).
- When the client is not running as an AppImage (dev mode, unpacked `electron-forge` run, DEB install) the self-update UI is **hidden entirely**, not "greyed out". Detection: `process.env.APPIMAGE` is set when the Electron process was launched from inside an AppImage; absence means we are not an update target.
- Linux arm64 AppImage, Windows, macOS: out of scope for this sprint. Tracked on BACKLOG. The same mechanism extends to each platform once that build target is added.

## Mechanism

### Option A — `electron-updater`

Add the `electron-updater` dependency, flip it on, point it at GitHub Releases, let it manage downloads + swap. Battle-tested, handles its own `latest-linux.yml` manifest (which `electron-builder` emits as part of `dist:appimage`).

Rejected for v1:
- Adds a runtime dep that often lags behind the Electron it is used against; the project is on Electron 33 and tends to track the latest major.
- Introduces a parallel version-resolution path next to the Sprint 27 client — two mechanisms, two failure modes, two things to teach.
- Its AppImage swap path assumes the running binary is at `$APPIMAGE`, which is what we are doing anyway; the actual code saved is modest.
- Signing story (future v6) is tied to `electron-updater`'s pubkey model — we'd rather own that.

### Option B — DIY using the Sprint 27 Releases client + explicit swap-on-relaunch — **recommended**

Mirror Sprint 28's shape: operator-initiated, explicit, visible, no magic.

Flow at a glance:

1. **Resolve available version.** On startup + every 60 min while running: `releasesClient.latest()`. If `latest.version > currentVersion` AND an AppImage asset exists for the current arch, set `availableVersion = latest`.
2. **Download on operator confirmation.** Confirmation dialog shows: current version, target version, size, asset URL. Operator clicks `Download & Restart`.
3. **Download.** Stream `latest.assets[appimage].browser_download_url` to `~/.cache/switchboard/pending-update.AppImage` with a progress bar in the dialog.
4. **Verify.** Compute SHA256 of the downloaded file, compare against the asset's `digest` field when GitHub provides it; fall back to "size and extension check" when absent. (Same pattern as Sprint 28's daemon update.)
5. **Mark pending + relaunch.** Write `~/.cache/switchboard/pending-update.json` with `{ targetVersion, downloadedPath, previousAppImagePath, previousVersion, stagedAt }`. Call `app.relaunch()` + `app.quit()`.
6. **On the next startup, before the window opens**, run `applyPendingUpdate()`:
   - Read the pending-update marker.
   - If the current Electron process's `$APPIMAGE` matches `previousAppImagePath` AND the pending file is present and executable: `mv` the pending file to `$APPIMAGE` (atomic rename on the same filesystem; `~/Applications/` and `~/.cache/` are typically both `$HOME`). Set `status: 'swap-completed'` on the marker, write `verifyBy = now + 60s`. Then `app.relaunch({ args: [] })` + `app.quit()` **one more time** so the new AppImage is the process that greets the operator — the mid-swap `$APPIMAGE` symlink is stale.
   - On re-entry after the swap-relaunch: read the marker, confirm `app.getVersion() === targetVersion`, write `status: 'verified'`. The marker is kept on disk until the next update starts, so the operator can see "updated from X to Y" if they look.
7. **Rollback.** If any step 6 call fails — move fails, new AppImage won't launch (we never get to the "verified" write), process crashes on startup — a sidecar bash script restores the previous AppImage from `~/.cache/switchboard/previous.AppImage` (which step 6 preserves before the move).

The sidecar + mid-launch approach is unusual, but it is the only way to swap a running AppImage without an external tool: `$APPIMAGE` is held open while the process runs, and even on Linux `mv` over an open file is fine (the kernel keeps the inode alive) BUT the next `exec` of `$APPIMAGE` will land in the *new* file — which is what we want for the relaunch, but means the "verify we are now on the new version" step cannot be the same process that did the swap.

## Install location invariants

AppImage placement is operator-driven; we cannot assume a path like `~/Applications/Switchboard.AppImage`. Trust `$APPIMAGE` as the single source of truth for "where I live on disk". If `$APPIMAGE` is undefined (dev, unpacked, DEB), the self-update feature is hidden entirely.

**Permissions.** If `$APPIMAGE` sits on a filesystem the current user cannot write to (e.g., `/opt/switchboard.AppImage` placed there by an admin, read-only to the user), the update fails fast on the pending-write step with an explicit dialog: *"Switchboard can't update itself from this install location. Reinstall from GitHub Releases to a user-writable path."* No fallback to `~/Applications/` — that silently moves the install and breaks the operator's `.desktop` file.

## Version-state surfacing

Reuse Sprint 28's dot pattern + context-menu tree, scoped to the client instead of the daemon:

- **Header** (persistent, visible from every view): tiny 6px blue dot next to the Switchboard title when `clientAvailableVersion` is set. Tooltip: *"0.5.0-rc.16 available — click to update."* Clicking opens the Preferences → About tab with the Update section focused.
- **Preferences → About** (new section, or extended if one exists): shows current version, build time, "Check for updates now" button, and an `Update to 0.5.0-rc.16…` button when applicable.
- No sidebar dot — the client version is one piece of state per window, not per-daemon.
- Amber "on rollback" state: shown when `pending-update.json` has `status: 'reverted'` on this startup. Message: *"Switchboard reverted from 0.5.0-rc.16 after a failed update. The previous version is running again — check the logs."* Cleared by the next successful update.

## Startup flow (summary)

```
main.ts boot
  ├─ early (before BrowserWindow): applyPendingUpdate()
  │    ├─ no marker → continue
  │    ├─ marker.status === 'pending' → swap + relaunch
  │    ├─ marker.status === 'swap-completed' + version matches target → mark 'verified', continue
  │    └─ marker.status === 'swap-completed' + version mismatch → revert via sidecar, mark 'reverted', continue
  ├─ normal startup
  └─ after window open: resolveClientAvailableVersion() + schedule 60-min poll
```

## IPC surface

```ts
// preload.ts
client: {
  currentVersion(): string;                       // sync — read from app.getVersion()
  isSelfUpdateable(): Promise<boolean>;           // true only if $APPIMAGE is set and the file is user-writable
  availableVersion(): Promise<ReleaseInfo | null>;
  onAvailableVersion(cb: (r: ReleaseInfo | null) => void): void;
  triggerUpdate(tag?: string): Promise<void>;     // tag optional; 'latest' when omitted
  cancelPending(): Promise<void>;                 // delete the pending marker + downloaded file; no-op if none
  updateProgress(cb: (frac: number) => void): void;
}
```

# Scope

### Client — main process
- `src/main/client-updater.ts` (new) — the whole pending-update lifecycle: download, verify, write marker, swap-on-startup, verify-on-relaunch, revert-on-failure.
- `src/main/main.ts` — call `clientUpdater.applyPendingUpdate()` before `createMainWindow`; wire IPC.
- `src/main/ipc-handlers.ts` — `client:available-version`, `client:trigger-update`, `client:cancel-pending`, `client:is-self-updateable`.
- `src/main/preload.ts` — expose the `client` namespace above.

### Client — renderer
- `src/renderer/state/clientUpdateState.ts` (new) — `useClientUpdateState()` hook mirroring Sprint 28's `useDaemonUpdateStates` shape.
- `src/renderer/components/Header.tsx` — 6px blue dot + click → Preferences → About.
- `src/renderer/components/PreferencesModal.tsx` — About section with "Check for updates" + "Update to…" + progress dialog.

### Sidecar
- `scripts/switchboard-appimage-revert.sh` (new) — tiny defensive script `~/.cache/switchboard/` is populated with. Runs with `set +e` + `trap 'exit 0' ERR`. Restores `~/.cache/switchboard/previous.AppImage` over `$APPIMAGE` on `--revert`. Invoked by main-process code when `verifyBy` elapses with no verification.

### Shared
- `src/shared/types.ts` — `ClientUpdateState`, extended `SwitchboardAPI.client` interface.

### Specs
- `specs/src/main/client-updater-spec.md` (new).
- `specs/src/main/main-spec.md` — amend: add `applyPendingUpdate()` call at boot, before window creation.
- `specs/src/main/ipc-handlers-spec.md` — amend: four new channels.
- `specs/src/main/preload-spec.md` — amend: `client` namespace.
- `specs/src/renderer/components/Header-spec.md` — amend: update dot + click behavior.
- `specs/src/renderer/components/PreferencesModal-spec.md` — amend: About section.
- `specs/scripts/switchboard-appimage-revert-spec.md` (new).

# Non-goals

- **Signed AppImages** — tracked on BACKLOG under v6. Will land paired with the daemon-tarball-signing follow-up (same key).
- **Non-AppImage install methods** — DEB, Snap, Flatpak. The code path detects "not in AppImage" and hides the feature.
- **Other platforms** — Windows, macOS, Linux arm64 AppImage. Each is additive once its build target exists.
- **Scheduled / background updates** — every update is operator-initiated, same posture as Sprint 28.
- **Release channels** — latest is the only target in v1. Matches Sprint 28.
- **Delta updates** — download full AppImage every time. AppImages are ~150MB; LAN download is seconds.
- **Daemon-side triggered client update** — the daemon has no knowledge of client version state; this stays operator-driven from the client UI only.

# Dependencies

- **Sprint 27 (shipped).** Reuses `src/main/github-releases-client.ts` and its IPC surface.
- **Sprint 28 (shipped on #89 merge).** Reuses the version-state surfacing pattern, the confirmation-dialog shape, the sha256-against-GitHub-digest pattern. No code dependency — pattern dependency.

# Tests

### Updater (`tests/main/client-updater.test.ts`)

- `isSelfUpdateable()`:
  - `$APPIMAGE` unset → false.
  - `$APPIMAGE` set + file writable → true.
  - `$APPIMAGE` set + file not user-writable → false.
- `availableVersion()`:
  - Releases client returns newer version + AppImage asset → ReleaseInfo surfaces.
  - Newer version but no AppImage asset for current arch → null.
  - Rate-limit error → null, logged once.
- `triggerUpdate()`:
  - Downloads to `pending-update.AppImage`, writes marker, calls `app.relaunch` + `app.quit` via injected harness hooks.
  - SHA256 mismatch → marker not written, pending file deleted, rejects with typed error.
  - Download aborted mid-stream → marker not written, pending file deleted.
- `applyPendingUpdate()`:
  - No marker → no-op.
  - `status: 'pending'` + current version matches `previousVersion` + pending file executable → rename to `$APPIMAGE` under test, marker flipped to `swap-completed`, relaunch hook called.
  - `status: 'swap-completed'` + current version matches `targetVersion` → marker flipped to `verified`.
  - `status: 'swap-completed'` + version mismatch → sidecar invoked, marker flipped to `reverted`.
  - Corrupt marker JSON → no-op; boot proceeds.

### Protocol / shared

- No protocol changes — this sprint is client-local. `tests/shared/types.test.ts` (if/when protocol-free) grows a ClientUpdateState shape test.

### IPC

- `tests/main/ipc-handlers.test.ts`:
  - `client:available-version` returns the updater's current cache.
  - `client:trigger-update` routes to `updater.triggerUpdate(tag)`.
  - `client:cancel-pending` routes to `updater.cancelPending()`.
  - `client:is-self-updateable` routes to `updater.isSelfUpdateable()`.
- `tests/main/preload.test.ts`:
  - `window.switchboard.client` exposes the four methods + `onAvailableVersion` + `updateProgress` subscribers.

### Renderer

- `tests/renderer/state/clientUpdateState.test.ts`:
  - Hook subscribes to `client:available-version` events and reflects state.
  - Defensive: no-op if `window.switchboard.client?.availableVersion` is not a function (older test harness mocks).
- `tests/renderer/components/Header.test.tsx`:
  - Dot absent when no update available; blue when available; amber when just reverted.
  - Click dispatches a "focus Preferences → About" intent.
- `tests/renderer/components/PreferencesModal.test.tsx`:
  - About section renders current version + build time.
  - "Check for updates" button triggers `client.availableVersion()`.
  - "Update to <v>…" button only visible when `availableVersion` set; clicking opens the confirmation dialog.

### Sidecar

- `tests/scripts/appimage-revert.test.ts`:
  - `--revert` with `~/.cache/switchboard/previous.AppImage` present → copied over `$APPIMAGE`, exits 0.
  - `--revert` with no previous AppImage → logs, exits 0 (defensive; don't block boot).
  - Unknown subcommand → exits 0.

### Live verification

- Download a known-older rc AppImage, launch it, and update to the current rc via the client UI. Confirm:
  - Progress bar completes.
  - Client relaunches into the new version.
  - Header blue dot clears.
  - Preferences → About shows new version + build time.
- Force a rollback by staging a bad AppImage (chmod -x the pending file after the download completes but before relaunch — monkey-patch via DevTools). Confirm:
  - Sidecar restores the previous AppImage.
  - Client relaunches into the previous version.
  - Header shows the amber "reverted" state.
  - Preferences → About shows "reverted from 0.5.0-rc.X".
- Place the AppImage under a path the current user cannot write (e.g., `sudo mv Switchboard.AppImage /opt/`), launch, trigger update. Confirm the clear "install location not writable" dialog, no attempt to write, no corrupted state.

# Branch

- `work/<ts>/client-self-update` → `stage/test/client-self-update` → `main` (Profile B).
- **Client-only sprint.** DEC-000002's bundling allowance would apply in principle; keep the sprint on its own branch anyway so the self-update mechanism's commit history is cohesive and bisectable.

# Decisions to log during implementation

Class B events, each with a commit SHA link:

- **Mechanism choice:** DIY using the Sprint 27 Releases client + swap-on-startup, rejecting `electron-updater`. Rationale: single version-resolution path, no new runtime dep, own the signing-key story for the v6 follow-up.
- **Platform scope:** Linux AppImage x64 only in v1; feature hidden when `$APPIMAGE` is unset. Rationale: it is the only shipped build target. Each new target (arm64, Windows, macOS) can turn the feature on for itself without re-architecting.
- **Trust model:** HTTPS to github.com is the integrity boundary; no signature verification in v1. Signing tracked under v6 BACKLOG, paired with daemon-tarball signing.
- **Install location policy:** `$APPIMAGE` is the single source of truth. No silent relocation to `~/Applications/` if the current location is read-only — surface an explicit dialog instead.
- **Swap mechanism:** `mv` the pending file over `$APPIMAGE` then relaunch; the second relaunch is required because `$APPIMAGE` is held by the swapping process. Document in the spec; test with the injected relaunch hook.
