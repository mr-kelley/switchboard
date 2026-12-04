---
title: Switchboard Daemon Watchdog Specification
version: 0.1.0
maintained_by: claude
domain_tags: [daemon, self-update, systemd, rollback]
status: active
platform: claude-code
license: Apache-2.0
governs: scripts/switchboard-daemon-watchdog.sh
---

# Purpose
Shell-level companion to the daemon self-update flow (Sprint 28). Runs as `ExecStartPre` and `ExecStopPost` on the `switchboard-daemon` user service. Owns the "did this update boot cleanly?" attempt counter in the update marker, and executes the `current` symlink revert when a freshly-staged install fails to come up twice. Verification of a successful boot is NOT the watchdog's job — the daemon self-attests via a 60-second startup timer.

# Scope

## Covers
- `pre-start` subcommand: increment `attempts`; on `attempts >= 2`, revert the symlink and write `status: "reverted"`.
- `post-stop` subcommand: log the service result to the journal; never mutate marker state.
- Defensive execution: `set +e`, global `trap 'exit 0' ERR`, and `-` prefix on the systemd hooks so a bad watchdog in a bad tarball cannot block rollback or boot.
- Minimal in-place marker JSON mutations (`attempts`, `status`, `revertedAt`) using `sed`/`awk` — no jq dependency.

## Does Not Cover
- Writing `status: "verified"` — that's the daemon's self-attested 60-second timer (see `src/daemon/daemon.ts`).
- Retention — pruning old installs is done after `status: "verified"` lands, in `pruneOldInstalls` (see `specs/src/daemon/updater-spec.md`).
- Staging a new update — that's the daemon's responsibility via `DaemonUpdater`.
- Signature verification.

# Inputs

## Environment variables
| Name              | Default                              | Purpose                                               |
|-------------------|--------------------------------------|-------------------------------------------------------|
| `SWITCHBOARD_HOME`| `$HOME/.switchboard`                 | Holds `update-marker.json`.                           |
| `INSTALL_ROOT`    | `$HOME/.local/share/switchboard`     | Holds `current` symlink and versioned install dirs.   |
| `SERVICE_RESULT`  | (systemd-provided)                   | Read by `post-stop` for the journal log line.         |
| `EXIT_STATUS`     | (systemd-provided)                   | Read by `post-stop` for the journal log line.         |

## Subcommands
- `switchboard-daemon-watchdog.sh pre-start`
- `switchboard-daemon-watchdog.sh post-stop`

# Outputs
- Journal entries via `systemd-cat -t switchboard-daemon-watchdog` (falls back to stderr when the binary is unavailable in a test harness).
- Mutations to `update-marker.json` under `SWITCHBOARD_HOME`.
- Symlink swap at `$INSTALL_ROOT/current` on revert.

# Responsibilities

## systemd wiring
Both the client-authored unit (`src/main/remote-provisioner.ts`) and the hand-install path (`scripts/install-daemon-for-user.sh`) emit:

```
Restart=always
RestartSec=2
ExecStartPre=-%h/.local/share/switchboard/current/bin/switchboard-daemon-watchdog.sh pre-start
ExecStopPost=-%h/.local/share/switchboard/current/bin/switchboard-daemon-watchdog.sh post-stop
```

The `-` prefix on both hooks tells systemd to ignore a non-zero exit from the watchdog — so a bad script in a bad tarball cannot keep the unit from starting or from restarting.

## pre-start semantics
Read `update-marker.json` if present.

| Marker state              | Action                                                                                     |
|---------------------------|--------------------------------------------------------------------------------------------|
| No marker                 | No-op; exit 0.                                                                             |
| Has `status` set          | No-op (update already verified or reverted); exit 0.                                       |
| No `status`, `attempts<2` | Increment `attempts` in place; exit 0 so the daemon can attempt to start.                  |
| No `status`, `attempts>=2`| Revert: `ln -sfn <previousDir> current.new; mv -Tf current.new current`. Write `status: "reverted"` + `revertedAt`. Exit 0. |

## post-stop semantics
- Read `SERVICE_RESULT` and `EXIT_STATUS` from the environment; log to the journal.
- **Never mutate marker state.** Verification is the daemon's job (self-attested 60-second startup timer). This is a deliberate departure from the original Sprint 28 draft — a long-running daemon's `post-stop` fires at an unknown future time, outside any "first few seconds" window, so inferring verification from exit result is backwards for our shape.

## Defensive execution
- `set +e` — never implicit-exit on an error.
- `trap 'exit 0' ERR` — any uncaught error exits 0. The worst case is a missed `attempts` bump, which is acceptable.
- Marker JSON mutations use `sed` + `awk` into temp files + atomic rename — a mid-write kill can leave the original intact.

# Edge Cases / Fault Handling
- **Corrupt marker JSON**: `marker_field` fails to extract fields → empty strings → `pre-start` treats it as "no-marker" and exits 0. Boot proceeds; the daemon's verify timer may rewrite the marker on the next successful boot.
- **Missing previousDir**: the revert step checks `[ -d $INSTALL_ROOT/$previousDir ]` and skips the swap with a journal note if the previous install has been pruned (shouldn't happen if retention is keeping ≥1 previous, but defense-in-depth).
- **systemd-cat unavailable** (tests, unusual environments): falls back to `printf 'watchdog: %s\n' "$*" >&2`.
- **Partial marker rewrite**: temp file + `mv -f` means the live marker is always either the old or the new content, never torn.

# Test Strategy
Shell-level fixture tests at `tests/scripts/watchdog.test.ts`:
- No marker → `pre-start` is a no-op; `post-stop` is a no-op.
- Marker + first `pre-start` → `attempts` 0 → 1.
- Marker + two failed `pre-start`s → symlink reverts to `previousDir`; marker gains `status: "reverted"` + `revertedAt`.
- Marker with `status` already set → `pre-start` is a no-op (no double-increment after verification).
- `post-stop` never mutates marker state.
- Corrupt marker JSON → both subcommands exit 0 (defensive trap).
- Unknown subcommand → exit 0.

# Completion Criteria
- Script is `chmod 0755` and shebanged for Bash.
- `bash scripts/switchboard-daemon-watchdog.sh pre-start` and `post-stop` exit 0 on every seeded marker state.
- All test cases above pass.

# Change Control
Regenerate-not-patch. Update version + provenance on every change.

## Provenance
- source: Sprint 28 (`sprints/fleet/28-daemon-self-update.md`); new script.
- time: 2026-12-04
- summary: Initial version. ExecStartPre/ExecStopPost helper for the daemon's systemd unit. Owns attempt-counter bump + rollback symlink swap; verification is the daemon's self-attested timer, not inferred from post-stop.
