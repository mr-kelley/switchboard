#!/bin/bash
# Sprint 29 — AppImage revert watchdog.
#
# Runs as a detached child of the swapping Switchboard process. Waits for
# the newly-swapped AppImage to self-attest by writing marker.status =
# "verified" within $SWITCHBOARD_VERIFY_BY_MS. If the window elapses with
# the marker still in "swap-completed", restores the previous AppImage
# from $SWITCHBOARD_PREVIOUS_APPIMAGE over $APPIMAGE and writes status =
# "reverted" so the Header can show the amber dot on the next launch.
#
# Defensive posture matching Sprint 28's watchdog:
#   - set +e so no step short-circuits the whole script.
#   - trap 'exit 0' ERR so any uncaught error exits 0; worst case is a
#     missed revert, never a hung process.
#   - All marker mutations use a tmp-file + mv rename, atomic on the
#     same filesystem.
#
# Exposed subcommands: `--watch` (default), `--revert`.

set +e
trap 'exit 0' ERR

MARKER="${SWITCHBOARD_PENDING_MARKER:-$HOME/.cache/switchboard/pending-update.json}"
PREVIOUS="${SWITCHBOARD_PREVIOUS_APPIMAGE:-$HOME/.cache/switchboard/previous.AppImage}"
VERIFY_MS="${SWITCHBOARD_VERIFY_BY_MS:-35000}"
APPIMAGE_PATH="${APPIMAGE:-}"

log() {
  if command -v systemd-cat >/dev/null 2>&1; then
    printf '%s\n' "$*" | systemd-cat -t switchboard-appimage-revert -p info
  else
    printf 'switchboard-appimage-revert: %s\n' "$*" >&2
  fi
}

marker_field() {
  local field="$1"
  [ -f "$MARKER" ] || return 0
  sed -n "s/^\s*\"${field}\":\s*\"\([^\"]*\)\".*/\1/p" "$MARKER" | head -n1
}

write_reverted() {
  local now
  now=$(date -Iseconds 2>/dev/null || date -u +"%Y-%m-%dT%H:%M:%SZ")
  local tmp="${MARKER}.tmp.$$"
  # Insert "status" + "revertedAt" immediately after the opening "{" so we
  # don't have to reason about trailing commas on whichever key happens to
  # be last. Any pre-existing status / verifiedAt / revertedAt lines are
  # stripped first so we don't end up with duplicates.
  awk -v now="$now" '
    BEGIN { inserted = 0 }
    /"status":/ { next }
    /"verifiedAt":/ { next }
    /"revertedAt":/ { next }
    /^\{/ {
      print
      if (!inserted) {
        printf "  \"status\": \"reverted\",\n"
        printf "  \"revertedAt\": \"%s\",\n", now
        inserted = 1
      }
      next
    }
    { print }
  ' "$MARKER" > "$tmp" && mv -f "$tmp" "$MARKER"
}

do_revert() {
  if [ -z "$APPIMAGE_PATH" ]; then
    log "no APPIMAGE path; cannot revert"
    return 0
  fi
  if [ ! -f "$PREVIOUS" ]; then
    log "previous AppImage missing at $PREVIOUS; cannot revert"
    return 0
  fi
  cp -f "$PREVIOUS" "${APPIMAGE_PATH}.revert.$$" \
    && mv -f "${APPIMAGE_PATH}.revert.$$" "$APPIMAGE_PATH" \
    && chmod 0755 "$APPIMAGE_PATH"
  write_reverted
  log "reverted $APPIMAGE_PATH from $PREVIOUS"
}

watch_cmd() {
  # Sleep in ms: convert to seconds (float).
  local sleep_seconds
  sleep_seconds=$(awk -v ms="$VERIFY_MS" 'BEGIN { printf("%.3f", ms / 1000) }')
  sleep "$sleep_seconds"
  local status
  status=$(marker_field "status")
  if [ "$status" = "verified" ]; then
    log "verified before deadline; no revert needed"
    return 0
  fi
  if [ "$status" = "reverted" ]; then
    log "already reverted; no action"
    return 0
  fi
  log "verification deadline elapsed with status=\"$status\"; reverting"
  do_revert
}

main() {
  local cmd="${1:---watch}"
  case "$cmd" in
    --watch) watch_cmd ;;
    --revert) do_revert ;;
    *) log "unknown subcommand: $cmd"; exit 0 ;;
  esac
}

main "$@"
exit 0
