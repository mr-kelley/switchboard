#!/bin/bash
# Switchboard daemon watchdog.
#
# Invoked by systemd's ExecStartPre / ExecStopPost hooks on the switchboard-daemon
# user service. Owns the "did this update boot cleanly?" attempt counter and the
# rollback symlink swap when a fresh install fails to come up twice.
#
# Sprint 28 (daemon self-update over mTLS WSS) — see
# sprints/fleet/28-daemon-self-update.md.
#
# DEFENSIVE POSTURE
# -----------------
# This script runs with `set +e` and a global ERR trap that exits 0. systemd's
# unit must prefix both hooks with `-` so a non-zero exit cannot block the
# daemon from starting or running. The worst outcome of an internal failure
# here is a missed `attempts` bump, which is acceptable; the daemon's own
# 60-second boot-time verification timer still promotes the marker to
# `status: "verified"` on a clean boot.
#
# Usage:
#   switchboard-daemon-watchdog.sh pre-start
#   switchboard-daemon-watchdog.sh post-stop
#
# Environment:
#   SWITCHBOARD_HOME     (default ~/.switchboard)   — holds update-marker.json
#   INSTALL_ROOT         (default ~/.local/share/switchboard) — holds current symlink
#
# Marker shape (JSON):
#   { incoming, previous, previousDir, incomingDir, startedAt, attempts, status? }
#
# pre-start:
#   - no marker, or marker has `status` set → no-op.
#   - marker + attempts >= 2 → revert: swap `current` to `previousDir`, mark
#       status=reverted + revertedAt, exit 0.
#   - marker + attempts < 2 → bump attempts, exit 0.
#
# post-stop:
#   - Log the service result to the journal for forensics. Never mutate the
#     marker. Verification is the daemon's self-attested timer (see daemon.ts).

set +e
trap 'exit 0' ERR

SWITCHBOARD_HOME="${SWITCHBOARD_HOME:-$HOME/.switchboard}"
INSTALL_ROOT="${INSTALL_ROOT:-$HOME/.local/share/switchboard}"
MARKER="$SWITCHBOARD_HOME/update-marker.json"

log() {
  # Use systemd-cat when available so output lands in the journal cleanly; fall
  # back to stderr otherwise.
  if command -v systemd-cat >/dev/null 2>&1; then
    printf '%s\n' "$*" | systemd-cat -t switchboard-daemon-watchdog -p info
  else
    printf 'watchdog: %s\n' "$*" >&2
  fi
}

# Read a single top-level string/number field from marker JSON. No jq dependency.
# Returns empty string on any failure.
marker_field() {
  local field="$1"
  [ -r "$MARKER" ] || { echo ""; return 0; }
  # Try quoted string value first; fall back to numeric. This handles both
  # `"status": "reverted"` and `"attempts": 1`.
  local val
  val=$(sed -n "s/.*\"$field\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p" "$MARKER" | head -n1)
  if [ -z "$val" ]; then
    val=$(sed -n "s/.*\"$field\"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p" "$MARKER" | head -n1)
  fi
  echo "$val"
}

# Rewrite the marker setting `attempts` to the given value. Keeps all other
# fields intact, including `status` if present.
set_attempts() {
  local n="$1"
  [ -r "$MARKER" ] || return 0
  local tmp
  tmp=$(mktemp "$MARKER.XXXXXX") || return 0
  sed "s/\"attempts\"[[:space:]]*:[[:space:]]*[0-9][0-9]*/\"attempts\": $n/" "$MARKER" > "$tmp" || { rm -f "$tmp"; return 0; }
  mv -f "$tmp" "$MARKER" || return 0
}

# Rewrite the marker setting `status` and `revertedAt`. Appends if the fields
# are not present; replaces otherwise.
set_reverted() {
  local when
  when=$(date -u +'%Y-%m-%dT%H:%M:%SZ')
  [ -r "$MARKER" ] || return 0
  local tmp
  tmp=$(mktemp "$MARKER.XXXXXX") || return 0
  # Insert the two fields before the closing brace of the JSON object. Simple
  # approach: strip `status`/`revertedAt` if present (so we're idempotent),
  # then append.
  sed -e 's/,[[:space:]]*"status"[[:space:]]*:[[:space:]]*"[^"]*"//g' \
      -e 's/"status"[[:space:]]*:[[:space:]]*"[^"]*",[[:space:]]*//g' \
      -e 's/,[[:space:]]*"revertedAt"[[:space:]]*:[[:space:]]*"[^"]*"//g' \
      -e 's/"revertedAt"[[:space:]]*:[[:space:]]*"[^"]*",[[:space:]]*//g' \
      "$MARKER" > "$tmp" || { rm -f "$tmp"; return 0; }
  # Append status + revertedAt before the final `}`.
  awk -v when="$when" '
    BEGIN { done=0 }
    {
      if (!done && /}/) {
        sub(/}/, ",\n  \"status\": \"reverted\",\n  \"revertedAt\": \"" when "\"\n}")
        done=1
      }
      print
    }
  ' "$tmp" > "$tmp.2" || { rm -f "$tmp" "$tmp.2"; return 0; }
  mv -f "$tmp.2" "$MARKER" || rm -f "$tmp.2"
  rm -f "$tmp"
}

# Swap the `current` symlink to point at the previousDir named in the marker.
revert_current_symlink() {
  local previousDir
  previousDir=$(marker_field previousDir)
  if [ -z "$previousDir" ]; then
    log "revert requested but previousDir is empty — skipping"
    return 0
  fi
  if [ ! -d "$INSTALL_ROOT/$previousDir" ]; then
    log "revert requested but $INSTALL_ROOT/$previousDir is missing — skipping"
    return 0
  fi
  ln -sfn "$previousDir" "$INSTALL_ROOT/current.new" 2>/dev/null || return 0
  mv -Tf "$INSTALL_ROOT/current.new" "$INSTALL_ROOT/current" 2>/dev/null || return 0
  log "reverted current → $previousDir"
}

pre_start() {
  [ -r "$MARKER" ] || { log "pre-start: no marker; nothing to do"; return 0; }

  local status attempts
  status=$(marker_field status)
  attempts=$(marker_field attempts)
  [ -z "$attempts" ] && attempts=0

  if [ -n "$status" ]; then
    log "pre-start: marker has status=$status; no-op"
    return 0
  fi

  if [ "$attempts" -ge 2 ]; then
    log "pre-start: attempts=$attempts; reverting"
    revert_current_symlink
    set_reverted
    return 0
  fi

  local next=$((attempts + 1))
  set_attempts "$next"
  log "pre-start: bumped attempts $attempts → $next"
}

post_stop() {
  # systemd sets SERVICE_RESULT and EXIT_STATUS for ExecStopPost; log them but
  # never mutate state. Verification is the daemon's job.
  local result="${SERVICE_RESULT:-unknown}"
  local code="${EXIT_STATUS:-unknown}"
  if [ -r "$MARKER" ]; then
    log "post-stop: result=$result code=$code (marker present)"
  else
    log "post-stop: result=$result code=$code"
  fi
}

case "${1:-}" in
  pre-start) pre_start ;;
  post-stop) post_stop ;;
  *)
    log "unknown subcommand: ${1:-(none)}"
    ;;
esac

exit 0
