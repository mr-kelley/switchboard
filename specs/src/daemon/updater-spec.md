---
title: Daemon Updater Specification
version: 0.1.0
maintained_by: claude
domain_tags: [daemon, self-update, mtls, systemd]
status: active
platform: claude-code
license: Apache-2.0
governs: src/daemon/updater.ts
---

# Purpose
Receive a release tarball over the authenticated mTLS WSS, validate it, stage it into the versioned install root, swap the `current` symlink atomically, and write a marker so the daemon can boot from the new install on exit. The companion watchdog (`switchboard-daemon-watchdog.sh`) handles rollback when two consecutive boots of the staged tree fail; the daemon itself self-attests success via a 60-second startup timer that writes `status: "verified"` and prunes old versions.

Sprint 28 — the keystone of the "no SSH in the lab" goal. See
`sprints/fleet/28-daemon-self-update.md`.

# Scope

## Covers
- `DaemonUpdater` class: lock, decode + SHA256, extract, validate, move into install root, migrate pre-Sprint-28 unversioned install, write marker, swap symlink.
- `O_EXCL` lockfile mutex at `~/.switchboard/updates/.lock` plus stale-lock cleanup (dead-pid detection).
- ELF header inspection (`elfMatchesArch`) for binary arch validation, replacing a `file(1)` shellout so the validator works on minimal targets.
- Arch-label derivation (`parseArchLabel`) matching `scripts/build-daemon-tarball.sh`.
- Marker helpers (`readMarker`, `writeMarker`, `clearMarker`) used by `daemon.ts` for boot-time verification + retention.
- `pruneOldInstalls`: retention policy — keep `current`'s target and `marker.previousDir`, delete other `switchboard-daemon-<v>-<arch>/` dirs, empty the scratch area.

## Does Not Cover
- Boot-time verification timer and retention trigger — lives in `daemon.ts` (calls `writeMarker` + `pruneOldInstalls`).
- systemd unit emission (`Restart=always`, watchdog hooks) — lives in `remote-provisioner.ts`, `install-daemon-for-user.sh`, and `systemd-installer.ts`.
- Rollback mechanics — lives in `scripts/switchboard-daemon-watchdog.sh`.
- Tarball download — the client's `ConnectionManager.updateDaemon` fetches via plain `fetch(downloadUrl)` and pushes the bytes over the already-authenticated WSS.
- Signature verification — not in v1 (BACKLOG under v6 as the follow-up to this sprint).

# Inputs

## Factory — `new DaemonUpdater(options)`
```ts
interface UpdaterOptions {
  switchboardHome: string;      // ~/.switchboard — holds update-marker.json and updates/.lock
  installRoot: string;           // ~/.local/share/switchboard — holds current + versioned dirs
  currentVersion: string;        // daemon's running version (from runtime package.json)
  currentArch: string;           // 'linux-x64' | 'linux-arm64' | 'linux-armv7l'
}
```

## Public method — `stageUpdate(msg: DaemonUpdateMessage): Promise<StageResult>`
Input is a `daemon:update` message from the shared protocol. Output is either `{ ok: true, version }` (install swapped, caller should exit cleanly) or `{ ok: false, reason, detail? }` where `reason` is the typed `DaemonUpdateRejectReason`.

## Utility — `cleanupStaleLock(): void`
Called from `Daemon.start()` so a prior updater crash doesn't leave the lock held forever. Removes the lockfile iff its recorded pid is not alive.

# Outputs

## Install tree after a successful `stageUpdate`
```
~/.local/share/switchboard/
  current -> switchboard-daemon-0.5.0-rc.16-linux-arm64
  switchboard-daemon-0.5.0-rc.15-linux-arm64/   (previous — kept for rollback)
  switchboard-daemon-0.5.0-rc.16-linux-arm64/   (incoming — current target)
```

## Marker file
```
~/.switchboard/update-marker.json
```
```json
{
  "incoming":    "0.5.0-rc.16",
  "previous":    "0.5.0-rc.15",
  "previousDir": "switchboard-daemon-0.5.0-rc.15-linux-arm64",
  "incomingDir": "switchboard-daemon-0.5.0-rc.16-linux-arm64",
  "startedAt":   "2026-12-04T13:05:22Z",
  "attempts":    0
}
```
`status` (`"verified"` or `"reverted"`), `verifiedAt`, and `revertedAt` are appended later — by the daemon's boot-time timer and by the watchdog, respectively.

# Responsibilities

## Stage flow (happy path)
1. Acquire `~/.switchboard/updates/.lock` via `O_EXCL`. On `EEXIST`, reject with `update-in-progress`.
2. Reject with `same-version` when `targetVersion === currentVersion`.
3. Reject with `wrong-arch` when `targetArch !== currentArch`.
4. Base64-decode the tarball; reject with `checksum-mismatch` when the SHA256 of the decoded bytes doesn't match `msg.sha256`.
5. Extract into `~/.switchboard/updates/<incomingDir>/` via `tar -xzf -` reading from stdin.
6. Validate the extracted tree:
   - `bin/node` exists + executable + ELF matches `targetArch`
   - `dist/daemon/daemon/daemon.js` exists
   - `node_modules/ws/` exists
   - `node_modules/node-pty/build/Release/pty.node` exists + ELF matches `targetArch`
   - `bin/switchboard-daemon-watchdog.sh` exists + executable
7. Move the validated tree into `~/.local/share/switchboard/<incomingDir>/`. Falls back to copy + rm on cross-filesystem rename.
8. `migrateInstallLayout()` — if `current` doesn't exist but a legacy unversioned `switchboard-daemon/` does, rename it to a versioned dir named after `currentVersion` + `currentArch`.
9. Write `~/.switchboard/update-marker.json` with the shape above, `status` absent.
10. Atomic symlink swap: `ln -s <incomingDir> current.new && mv -T current.new current` (POSIX `rename(2)` is atomic).
11. Return `{ ok: true, version: targetVersion }`. The caller (daemon.ts) responds `daemon:update-staged` and exits cleanly; systemd's `Restart=always` brings the daemon back from the new `current`.

## Lock lifecycle
- Lock is always released in a `finally` — both on rejection (after step 1) and on thrown errors anywhere in steps 2–10.
- Stale-lock cleanup runs at both `acquireLock` time and `cleanupStaleLock` time; dead-pid detection uses `kill(pid, 0)` (`ESRCH` → dead; `EPERM` → alive-but-owned-by-another-user).

## ELF validation
- Reads the first 20 bytes of the candidate file; checks the `\x7fELF` magic and the little-endian `e_machine` field at offset 18.
- Recognises `EM_X86_64` (`0x3e` → `linux-x64`), `EM_AARCH64` (`0xb7` → `linux-arm64`), `EM_ARM` (`0x28` → `linux-armv7l`).
- Returns `false` for non-ELF, unreadable, or unknown-arch files.

## Retention
`pruneOldInstalls(installRoot, switchboardHome, keepTargets)` is invoked by the daemon's verify timer after `status: "verified"` is written. Deletes every `switchboard-daemon-<v>-<arch>/` dir under `installRoot` whose name isn't in `keepTargets` (expected to be `[marker.incomingDir, marker.previousDir]`). Also empties `switchboardHome/updates/` except the `.lock` file (so an in-flight update isn't disturbed, though that's unexpected post-verification).

# Edge Cases / Fault Handling
- **Cross-filesystem rename** (e.g. `~/.switchboard` on tmpfs, `~/.local/share` on disk): rename throws `EXDEV`; falls back to `cpSync` + `rmSync`.
- **Dangling `current` symlink**: `pathExistsOrSymlink` uses `lstatSync` so the migration step treats a dangling symlink as "present" and does not re-migrate on top of it.
- **Malformed base64**: never reaches `tar` — `Buffer.from(…, 'base64')` is tolerant to garbage and would produce bytes that fail SHA256 → `checksum-mismatch`.
- **tar exits non-zero**: wrapped into an `io-error` with the stderr tail in `detail`.
- **Lock race**: `O_EXCL` guarantees exclusivity even under concurrent multi-client fan-out.
- **Stale lockfile with a recycled pid**: possible but harmless — the live process would just hold the lock for its own stage. In the pathological case the updater sees `update-in-progress` until the real holder exits; operator retries.

# Test Strategy

Unit tests at `tests/daemon/updater.test.ts`:
- `parseArchLabel` maps Linux arches to shipped labels.
- `elfMatchesArch` matches real ELF-magic bytes; rejects non-ELF.
- Happy path: real gzipped tarball + matching SHA → symlink flipped, marker written with `attempts: 0` and no `status`.
- Lock is released on success (second stage call succeeds back-to-back).
- Rejections: `same-version`, `wrong-arch`, `checksum-mismatch`, `malformed-tree` with specific missing-file cases (daemon.js, watchdog, wrong-arch ELF).
- Lock contention: pre-seeded lockfile holding a live pid → `update-in-progress`; dead-pid → cleared on construct or on stage; rejection still releases the lock.
- Migration: unversioned `switchboard-daemon/` with no `current` → renamed to versioned dir, `current` symlink created.
- `pruneOldInstalls`: keeps only the named targets; `current` symlink preserved; scratch dir emptied.

# Completion Criteria
- `npx tsc -p tsconfig.daemon.json` passes with no errors.
- `npm test -- tests/daemon/updater.test.ts` passes every case listed above.
- Live verification per `sprints/fleet/28-daemon-self-update.md` §Tests.

# Change Control
Regenerate-not-patch. Update version + provenance on every change.

## Provenance
- source: Sprint 28 (`sprints/fleet/28-daemon-self-update.md`); new module.
- time: 2026-12-04
- summary: Initial version. Catalog-only daemon self-update: lock, decode, SHA256, extract, validate, swap, migrate, marker. Companion watchdog + daemon-side verify timer own rollback + verification; retention lives here.
