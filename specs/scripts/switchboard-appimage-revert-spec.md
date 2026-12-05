---
title: Switchboard AppImage Revert Watchdog Specification
version: 0.1.0
maintained_by: claude
domain_tags: [client, self-update, appimage, rollback]
status: active
platform: claude-code
license: Apache-2.0
governs: scripts/switchboard-appimage-revert.sh
---

# Purpose
Companion to the client self-update flow (Sprint 29). Runs detached at AppImage swap time; if the newly-swapped AppImage does not self-attest (`status: "verified"`) before the verification window elapses, restores the previous AppImage from backup and writes `status: "reverted"` so the Header can show the amber dot on the next launch.

# Scope

## Covers
- `--watch` subcommand: sleep for `$SWITCHBOARD_VERIFY_BY_MS` ms, then inspect the marker. If `status` is not `verified` or `reverted`, perform the revert.
- `--revert` subcommand (direct invocation, surfaced for tests and for operator manual recovery): restore the previous AppImage over `$APPIMAGE` and write `status: "reverted"` + `revertedAt`.
- Defensive execution: `set +e`, global `trap 'exit 0' ERR`, so an uncaught error cannot stall rollback.
- In-place marker JSON mutation using `awk` into a temp file + atomic `mv` — no `jq` dependency.
- Insertion of new keys immediately after the opening `{` so trailing-comma reasoning stays trivial; pre-existing `status`/`verifiedAt`/`revertedAt` lines are stripped first.

## Does Not Cover
- Writing `status: "verified"` — that's `ClientUpdater.applyPendingUpdate()` on the next startup, when the new AppImage boots and matches the `targetVersion`.
- The swap itself — performed in-process by `ClientUpdater.performSwap()` before the watchdog is spawned.
- Signature verification.
- Download / staging — `ClientUpdater.triggerUpdate`.

# Inputs

## Environment variables
| Name                           | Default                                               | Purpose                                                   |
|--------------------------------|-------------------------------------------------------|-----------------------------------------------------------|
| `APPIMAGE`                     | (set by AppImage runtime)                             | Target path for revert.                                   |
| `SWITCHBOARD_PENDING_MARKER`   | `$HOME/.cache/switchboard/pending-update.json`        | Marker file to read/write.                                |
| `SWITCHBOARD_PREVIOUS_APPIMAGE`| `$HOME/.cache/switchboard/previous.AppImage`          | Backup AppImage to copy back on revert.                   |
| `SWITCHBOARD_VERIFY_BY_MS`     | `35000`                                               | Sleep window (ms) for `--watch` before deadline check.    |

## Subcommands
- `switchboard-appimage-revert.sh --watch` (default): the deadline poll + conditional revert.
- `switchboard-appimage-revert.sh --revert`: an unconditional revert, used for tests and operator recovery.

# Outputs
- Journal entries via `systemd-cat -t switchboard-appimage-revert -p info` (falls back to stderr when unavailable).
- Mutations to the marker file at `$SWITCHBOARD_PENDING_MARKER`.
- Atomic rename over `$APPIMAGE` on revert.

# Responsibilities

## --watch semantics
1. Sleep for `$SWITCHBOARD_VERIFY_BY_MS` milliseconds (converted via `awk` to float seconds for `sleep`).
2. Read `status` from the marker.
3. `status == "verified"` → log, exit 0. No action.
4. `status == "reverted"` → log, exit 0. No action.
5. Otherwise → log the state, call `do_revert`.

## --revert semantics
1. No `$APPIMAGE` → log, exit 0. (Defensive; shouldn't happen when invoked via `--watch`.)
2. `$SWITCHBOARD_PREVIOUS_APPIMAGE` missing → log, exit 0. The previous backup was pruned; revert is impossible but boot must proceed.
3. Copy previous over `${APPIMAGE}.revert.$$` + atomic `mv` to `$APPIMAGE` + `chmod 0755`.
4. Rewrite marker: strip any existing `status`/`verifiedAt`/`revertedAt` lines; insert `"status": "reverted"` + `"revertedAt": <ISO>` immediately after the opening `{`. Temp file + atomic `mv`.

## Defensive execution
- `set +e` — never implicit-exit on an error.
- `trap 'exit 0' ERR` — uncaught errors exit 0. Worst case: a missed revert; the user sees the new (broken) AppImage and recovers manually.
- Marker JSON mutations always via temp file + `mv`, atomic on the same filesystem.
- Unknown subcommands log and exit 0.

# Edge Cases / Fault Handling
- **Corrupt marker JSON**: `marker_field` fails to extract any value → empty string → `--watch` sees unknown status, logs the state, and calls `do_revert`. The `awk` rewrite still works because it does not require valid JSON to find `/^\{/`.
- **Missing previous backup**: `--revert` is a no-op with a log line. The user's client is still on the new version; next operator-initiated update replaces it.
- **systemd-cat unavailable**: fall back to `printf 'switchboard-appimage-revert: %s\n' "$*" >&2`.
- **Partial marker rewrite killed mid-mv**: temp file name is unique per PID; worst case a stale `*.tmp.$$` is left behind.

# Test Strategy
Shell-level fixture tests at `tests/scripts/appimage-revert.test.ts`:
- `--revert` with the previous file present → copied over `$APPIMAGE`, marker gains `status: "reverted"` + `revertedAt`.
- `--revert` with no previous file → no-op, `$APPIMAGE` unchanged.
- `--watch` with `status: "verified"` already set → no action, `$APPIMAGE` unchanged.
- `--watch` with `status: "swap-completed"` and a short deadline → revert performed.
- Corrupt marker JSON → both subcommands exit 0.
- Unknown subcommand → exits 0.

# Completion Criteria
- Script is `chmod 0755` and shebanged for Bash.
- `bash scripts/switchboard-appimage-revert.sh --revert` / `--watch` exit 0 on every seeded marker state.
- All test cases above pass.

# Change Control
Regenerate-not-patch. Update version + provenance on every change.

## Provenance
- source: Sprint 29 (`sprints/fleet/29-client-self-update.md`); new script.
- time: 2026-12-05
- summary: Initial version. Watchdog that reverts a failed AppImage self-update if the daemon does not self-attest within the verification window.
