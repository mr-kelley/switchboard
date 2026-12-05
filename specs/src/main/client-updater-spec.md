---
title: Client Updater Specification
version: 0.1.0
maintained_by: claude
domain_tags: [client, self-update, appimage, github-releases]
status: active
platform: claude-code
license: Apache-2.0
governs: src/main/client-updater.ts
---

# Purpose
Pull a newer Switchboard AppImage from GitHub Releases, verify it, swap it over the running `$APPIMAGE` on disk, relaunch into the new file, and revert on failure. Sprint 29 — the client-side mirror of Sprint 28's daemon self-update. See `sprints/fleet/29-client-self-update.md`.

# Scope

## Covers
- `ClientUpdater` class: `isSelfUpdateable`, `resolveAvailable`, `triggerUpdate`, `applyPendingUpdate`, `cancelPending`, `readMarker`.
- Periodic polling via `startPolling` / `stopPolling`.
- Asset filtering: only AppImage assets whose name's arch marker matches `process.arch` (defaults to `x64` when the asset name carries no arch).
- Pending-update marker lifecycle: `pending` → `swap-completed` → `verified` | `reverted` | `failed`.
- Atomic on-disk swap via `rename(2)` from `~/.cache/switchboard/pending-update.AppImage` over `$APPIMAGE`, with a `~/.cache/switchboard/previous.AppImage` backup for the sidecar watchdog.
- Spawning the detached sidecar watchdog (`scripts/switchboard-appimage-revert.sh`) at swap time with `SWITCHBOARD_PENDING_MARKER` / `SWITCHBOARD_PREVIOUS_APPIMAGE` / `SWITCHBOARD_VERIFY_BY_MS` env.

## Does Not Cover
- The sidecar watchdog itself — governed by `specs/scripts/switchboard-appimage-revert-spec.md`.
- Where the Header dot renders — governed by `specs/src/renderer/components/Header-spec.md`.
- The Preferences → About UI — governed by `specs/src/renderer/components/PreferencesModal-spec.md`.
- IPC routing — governed by `specs/src/main/ipc-handlers-spec.md`.
- Signature verification. v1 trusts HTTPS to github.com; signed AppImages tracked as the v6 follow-up on BACKLOG, paired with daemon-tarball signing.
- Non-AppImage install methods (DEB, Snap, Flatpak). `isSelfUpdateable()` returns false when `$APPIMAGE` is absent and the renderer hides the feature entirely.

# Inputs

## Factory — `new ClientUpdater(options)`
```ts
interface ClientUpdaterOptions {
  releasesClient?: GithubReleasesClient; // Sprint 27 client; may be unset in dev
  appImagePath?: string;                 // defaults to process.env.APPIMAGE
  cacheDir?: string;                     // defaults to $XDG_CACHE_HOME/switchboard or ~/.cache/switchboard
  sidecarScriptPath?: string;            // defaults: app.getAppPath()/scripts, else repo-relative
  currentVersion?: string;               // defaults to app.getVersion()
  currentArch?: string;                  // defaults to process.arch
  relaunchAppImage?: (p, args) => void;  // for tests — stub the detached spawn + app.quit()
  spawnWatchdog?: (args, env) => void;   // for tests — stub the detached sidecar spawn
  fetchImpl?: typeof fetch;              // for tests — stub the asset download
}
```

## Public methods
- `setReleasesClient(client)`: wire or rewire the Sprint 27 client.
- `isSelfUpdateable(): boolean`: true iff `$APPIMAGE` is set and the file is user-writable.
- `resolveAvailable(): Promise<AvailableUpdate | null>`: query `latest()`, apply arch filter, emit onAvailableChanged, return the match.
- `startPolling(intervalMs = 1h)`: call `resolveAvailable` immediately, then on an `unref`ed interval.
- `stopPolling()`: clear the interval.
- `applyPendingUpdate(): PendingUpdateMarker | null`: called before window creation; handles `pending`, `swap-completed`, `reverted`, `failed` marker states.
- `triggerUpdate(tag?): Promise<void>`: operator-initiated. Downloads, verifies, writes marker, calls `performSwap` + `relaunchAppImage`.
- `cancelPending(): Promise<void>`: delete marker + pending file when status is `pending`; no-op once the swap has started.
- `readMarker(): PendingUpdateMarker | null`: tolerant JSON read; returns `null` on corruption.

## Marker — `PendingUpdateMarker`
```ts
interface PendingUpdateMarker {
  status: 'pending' | 'swap-completed' | 'verified' | 'reverted' | 'failed';
  targetVersion: string;
  previousVersion: string;
  previousAppImagePath: string;
  downloadedPath?: string;
  stagedAt: string;
  swappedAt?: string;
  verifyBy?: string;
  verifiedAt?: string;
  revertedAt?: string;
  reason?: string;
}
```

# Outputs
- `~/.cache/switchboard/pending-update.AppImage` — the staged download; renamed over `$APPIMAGE` at swap time.
- `~/.cache/switchboard/pending-update.json` — the marker.
- `~/.cache/switchboard/previous.AppImage` — backup of the pre-swap AppImage, consumed by the sidecar on revert.
- Detached child process: `bash scripts/switchboard-appimage-revert.sh --watch` with the env set.
- `onAvailableChanged` broadcast (via subscribers; `ipc-handlers.ts` rebroadcasts to the renderer).

# Responsibilities

## triggerUpdate
1. Guard: `isSelfUpdateable` and a non-null releases client.
2. Guard: no existing marker in `pending` or `swap-completed` status.
3. Resolve release (`latest()` or `releaseByTag(tag)`).
4. Guard: release version strictly newer than `currentVersion`.
5. Find an asset matching `assetMatchesArch`.
6. Download to `~/.cache/switchboard/pending-update.AppImage`.
7. SHA256 the downloaded bytes; compare to the asset `digest` (stripping any `sha256:` prefix). Mismatch → delete pending file + reject with a typed message.
8. `chmod 0755` the pending file.
9. Write marker with `status: 'pending'`.
10. `performSwap` immediately — the operator already confirmed, so no round-trip via a next-launch is needed.

## performSwap
1. `copyFileSync($APPIMAGE, ~/.cache/switchboard/previous.AppImage)` — backup first; if it fails, mark the marker `failed` and bail.
2. `renameSync(pendingPath, $APPIMAGE)` — atomic rename on the same filesystem (cache + ~/Applications/ are typically both under `$HOME`). On failure, restore from the backup and mark `failed`.
3. `chmod 0755 $APPIMAGE`.
4. Update marker: `status: 'swap-completed'`, `swappedAt`, `verifyBy = now + VERIFY_WINDOW_MS`.
5. Spawn the detached revert watchdog with the env.
6. `relaunchAppImage($APPIMAGE, [])` — detached spawn + `app.quit()`.

## applyPendingUpdate (startup-time)
- No marker → null.
- `status: 'pending'` → `performSwap`.
- `status: 'swap-completed'` + current version matches target → promote to `verified`.
- `status: 'swap-completed'` + version mismatch → return marker untouched (watchdog will revert on deadline).
- `status: 'reverted'` / `verified'` / `failed` → return as-is for the renderer to render.

## resolveAvailable
- No releases client → return the cached value, don't flip it.
- `latest()` throws → warn + return the cached value (no alarm fatigue).
- `compareSemverLike(latest, currentVersion) <= 0` → emit `null`.
- No asset whose `assetMatchesArch(currentArch)` is true → emit `null`.
- Otherwise emit `{ release, asset }` and return it.

# Edge Cases / Fault Handling
- **`$APPIMAGE` not set** (dev, DEB, unpacked): `isSelfUpdateable` returns false; the renderer hides Preferences → About's update affordance.
- **`$APPIMAGE` read-only** (admin-placed /opt binary): `isSelfUpdateable` returns false; renderer hides update affordance.
- **Corrupt marker JSON**: `readMarker` returns null; `applyPendingUpdate` is a no-op.
- **GitHub rate limit**: `latest()` throws; `resolveAvailable` logs once and keeps the cached value.
- **Download aborts mid-stream**: `.part` file is removed on next write; the pending file is not renamed into place without verification.
- **SHA256 mismatch**: pending file deleted, marker NOT written, error propagated.
- **Backup copy fails before swap**: marker flipped to `failed`, no rename attempted.
- **Rename fails after backup**: restore from backup, marker flipped to `failed`.
- **New AppImage fails to launch twice**: sidecar watchdog's `--watch` deadline elapses with `status: swap-completed`; sidecar performs the revert and writes `status: reverted`.

# Test Strategy
`tests/main/client-updater.test.ts`:
- `isSelfUpdateable`: unset, writable, read-only.
- `resolveAvailable`: not-updateable, no newer release, newer release + match, arch mismatch, arm64 asset matches arm64.
- `triggerUpdate`: happy path (download → verify → backup → swap → watchdog → relaunch), checksum mismatch rejects without mutating state, rejection when not self-updateable, rejection on same-or-older version, rejection on arch mismatch, rejection when an update is in progress.
- `applyPendingUpdate`: no-op on no marker, promotion `swap-completed → verified`, surfaces reverted marker, keeps mismatched `swap-completed`, performs `pending → swap`, marks `failed` when pending file is missing, corrupt JSON is a no-op.
- `cancelPending`: deletes on `pending`, no-op once swap-completed.
- `parseArchFromAssetName`: default x64, explicit arm64, aarch64 → arm64, non-AppImage returns undefined.

# Completion Criteria
- All test cases above pass.
- Module compiles under `tsconfig.main.json --strict`.
- Renderer builds cleanly with the Header + Preferences → About consumers.

# Change Control
Regenerate-not-patch. Update version + provenance on every change.

## Provenance
- source: Sprint 29 (`sprints/fleet/29-client-self-update.md`); new module.
- time: 2026-12-05
- summary: Initial version. DIY swap-on-relaunch using the Sprint 27 Releases client; detached sidecar watchdog handles revert on failed boot. Pattern mirrors Sprint 28's daemon self-update.
