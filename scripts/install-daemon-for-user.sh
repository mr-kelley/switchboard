#!/bin/bash
# Install a Switchboard daemon systemd user service on behalf of a different
# local user. Produces:
#   - /home/<USER>/.switchboard/daemon.json   (with the chosen port)
#   - /home/<USER>/.config/systemd/user/switchboard-daemon.service
#   - loginctl linger enabled so the user service persists across logout
#
# What this script does NOT do:
#   - Generate TLS certs. The admin must place lab-CA-signed cert+key and the
#     CA root at /home/<USER>/.switchboard/tls/{server.crt,server.key,ca.crt}
#     with the target user as owner (chmod 600 on the key).
#   - Build or copy the daemon binaries. The --daemon-script path must point
#     at a daemon.js reachable + readable by the target user (typically from
#     the extracted tarball at /home/<USER>/.switchboard/daemon/).
#
# Usage (as root):
#   sudo bash scripts/install-daemon-for-user.sh \
#     --user vm-ops --port 3718 \
#     --daemon-script /home/vm-ops/.switchboard/daemon/daemon.js \
#     --node-bin /home/vm-ops/.switchboard/daemon/bin/node
#
# After the script finishes, drop the TLS bundle into
# /home/<USER>/.switchboard/tls/, then start the service:
#   sudo -u <USER> XDG_RUNTIME_DIR=/run/user/$(id -u <USER>) \
#     systemctl --user daemon-reload
#   sudo -u <USER> XDG_RUNTIME_DIR=/run/user/$(id -u <USER>) \
#     systemctl --user enable --now switchboard-daemon
#
# (The script tries to run those two commands itself at the end, but if the
# target user's runtime dir does not yet exist — common on freshly-provisioned
# accounts — it prints the commands for you to run after your first login as
# that user.)

set -euo pipefail

TARGET_USER=""
PORT=""
DAEMON_SCRIPT=""
NODE_BIN="/usr/bin/node"
SKIP_START=0

usage() {
    cat >&2 <<'EOF'
Usage: install-daemon-for-user.sh --user USER --port PORT
                                  --daemon-script PATH [--node-bin PATH]
                                  [--skip-start]

Required:
  --user USER           target local user (must exist)
  --port PORT           TCP port the daemon will bind to (!=  main user's 3717)
  --daemon-script PATH  absolute path to daemon.js (readable by target user)

Optional:
  --node-bin PATH       node binary (default: /usr/bin/node)
  --skip-start          do not attempt to start the service; just install files

Must be run as root.
EOF
    exit 2
}

while [ $# -gt 0 ]; do
    case "$1" in
        --user) TARGET_USER="$2"; shift 2 ;;
        --port) PORT="$2"; shift 2 ;;
        --daemon-script) DAEMON_SCRIPT="$2"; shift 2 ;;
        --node-bin) NODE_BIN="$2"; shift 2 ;;
        --skip-start) SKIP_START=1; shift ;;
        -h|--help) usage ;;
        *) echo "error: unknown arg: $1" >&2; usage ;;
    esac
done

[ -n "$TARGET_USER" ] || { echo "error: --user required" >&2; usage; }
[ -n "$PORT" ] || { echo "error: --port required" >&2; usage; }
[ -n "$DAEMON_SCRIPT" ] || { echo "error: --daemon-script required" >&2; usage; }

if [ "$EUID" -ne 0 ]; then
    echo "error: this script must be run as root (try: sudo $0 ...)" >&2
    exit 1
fi

if ! id "$TARGET_USER" >/dev/null 2>&1; then
    echo "error: user '$TARGET_USER' does not exist on this host" >&2
    exit 1
fi

if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
    echo "error: --port must be a TCP port in 1..65535 (got: $PORT)" >&2
    exit 1
fi

if ! [[ "$DAEMON_SCRIPT" = /* ]]; then
    echo "error: --daemon-script must be an absolute path (got: $DAEMON_SCRIPT)" >&2
    exit 1
fi

if [ ! -f "$DAEMON_SCRIPT" ]; then
    echo "error: daemon script not found at $DAEMON_SCRIPT" >&2
    exit 1
fi

TARGET_UID=$(id -u "$TARGET_USER")
TARGET_GID=$(id -g "$TARGET_USER")
TARGET_HOME=$(getent passwd "$TARGET_USER" | cut -d: -f6)

if [ -z "$TARGET_HOME" ] || [ ! -d "$TARGET_HOME" ]; then
    echo "error: cannot resolve a valid home directory for '$TARGET_USER'" >&2
    exit 1
fi

SWITCHBOARD_DIR="$TARGET_HOME/.switchboard"
TLS_DIR="$SWITCHBOARD_DIR/tls"
CONFIG_FILE="$SWITCHBOARD_DIR/daemon.json"
SYSTEMD_USER_DIR="$TARGET_HOME/.config/systemd/user"
UNIT_FILE="$SYSTEMD_USER_DIR/switchboard-daemon.service"

echo "=== install Switchboard daemon for user '$TARGET_USER' ==="
echo "  Home:          $TARGET_HOME"
echo "  Port:          $PORT"
echo "  Daemon script: $DAEMON_SCRIPT"
echo "  Node binary:   $NODE_BIN"
echo ""

# --- 1. Prepare directories, owned by the target user. ---
install -d -o "$TARGET_UID" -g "$TARGET_GID" -m 0700 "$SWITCHBOARD_DIR"
install -d -o "$TARGET_UID" -g "$TARGET_GID" -m 0700 "$TLS_DIR"
install -d -o "$TARGET_UID" -g "$TARGET_GID" -m 0755 "$SYSTEMD_USER_DIR"

# --- 2. Write daemon.json with the chosen port. Preserve existing fields
#         if the file already exists; rewrite port only.
if [ -f "$CONFIG_FILE" ]; then
    # Minimal in-place port rewrite with awk to avoid a jq dependency.
    TMP_CFG=$(mktemp)
    awk -v p="$PORT" '
        /"port"[[:space:]]*:/ { sub(/"port"[[:space:]]*:[[:space:]]*[0-9]+/, "\"port\": " p); print; next }
        { print }
    ' "$CONFIG_FILE" > "$TMP_CFG"
    install -o "$TARGET_UID" -g "$TARGET_GID" -m 0600 "$TMP_CFG" "$CONFIG_FILE"
    rm -f "$TMP_CFG"
    echo "-> Updated port in existing $CONFIG_FILE"
else
    cat > "$CONFIG_FILE" <<EOF
{
  "port": $PORT,
  "host": "127.0.0.1"
}
EOF
    chown "$TARGET_UID:$TARGET_GID" "$CONFIG_FILE"
    chmod 0600 "$CONFIG_FILE"
    echo "-> Wrote $CONFIG_FILE"
fi

# --- 3. Write systemd user unit. ---
# Sprint 28: Restart=always is required so the daemon can exit cleanly after
# staging an update and let systemd bring it back. Watchdog hooks are optional
# here; they're only wired when the daemon script lives under a `current`
# symlink that points at a tarball-provisioned install (the standard remote-
# provision layout). For hand-rolled installs that pass a bare path, we skip
# the hooks — no versioned install tree, no need for them.
#
# Detect the "current" layout: if DAEMON_SCRIPT contains /current/ and a
# sibling watchdog script exists, enable the hooks.
WATCHDOG_HOOKS=""
case "$DAEMON_SCRIPT" in
    */current/*)
        CURRENT_ROOT="${DAEMON_SCRIPT%%/current/*}/current"
        CANDIDATE="$CURRENT_ROOT/bin/switchboard-daemon-watchdog.sh"
        if [ -x "$CANDIDATE" ]; then
            WATCHDOG_HOOKS="ExecStartPre=-$CANDIDATE pre-start
ExecStopPost=-$CANDIDATE post-stop"
        fi
        ;;
esac

cat > "$UNIT_FILE" <<EOF
[Unit]
Description=Switchboard daemon (installed by install-daemon-for-user.sh)
After=default.target

[Service]
Type=simple
ExecStart=$NODE_BIN $DAEMON_SCRIPT
$WATCHDOG_HOOKS
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
EOF
chown "$TARGET_UID:$TARGET_GID" "$UNIT_FILE"
chmod 0644 "$UNIT_FILE"
echo "-> Wrote $UNIT_FILE"

# --- 4. Enable lingering so the user service survives logout. ---
if ! loginctl show-user "$TARGET_USER" 2>/dev/null | grep -q '^Linger=yes'; then
    loginctl enable-linger "$TARGET_USER"
    echo "-> Enabled linger for '$TARGET_USER'"
else
    echo "-> Linger already enabled for '$TARGET_USER'"
fi

# --- 5. Verify TLS bundle present; warn and stop if not. ---
missing_certs=()
for f in server.crt server.key ca.crt; do
    [ -f "$TLS_DIR/$f" ] || missing_certs+=("$TLS_DIR/$f")
done
if [ ${#missing_certs[@]} -gt 0 ]; then
    echo ""
    echo "!!! TLS bundle is incomplete. Missing:"
    for f in "${missing_certs[@]}"; do echo "    $f"; done
    echo ""
    echo "Drop lab-CA-signed server.crt + server.key + ca.crt into $TLS_DIR,"
    echo "chown them to $TARGET_USER:$TARGET_USER, chmod 600 on the key,"
    echo "then start the service:"
    echo ""
    echo "  sudo -u $TARGET_USER XDG_RUNTIME_DIR=/run/user/$TARGET_UID \\"
    echo "    systemctl --user daemon-reload"
    echo "  sudo -u $TARGET_USER XDG_RUNTIME_DIR=/run/user/$TARGET_UID \\"
    echo "    systemctl --user enable --now switchboard-daemon"
    echo ""
    echo "The files are installed; this script just can't start the daemon"
    echo "with no certs in place."
    exit 0
fi

# --- 6. Attempt daemon-reload + enable+start. If the runtime dir does not
#         exist (target user has never logged in since boot), fall back to
#         printing the commands.
if [ "$SKIP_START" = "1" ]; then
    echo ""
    echo "-> --skip-start given; stopping before starting the service."
    exit 0
fi

RUNTIME_DIR="/run/user/$TARGET_UID"
if [ ! -d "$RUNTIME_DIR" ]; then
    echo ""
    echo "!!! $RUNTIME_DIR does not exist yet — the target user has no active"
    echo "    systemd --user manager. Lingering is enabled; it will come up"
    echo "    on the next boot, or you can trigger it now with:"
    echo ""
    echo "      sudo systemctl start user@$TARGET_UID.service"
    echo ""
    echo "    Then run:"
    echo "      sudo -u $TARGET_USER XDG_RUNTIME_DIR=$RUNTIME_DIR \\"
    echo "        systemctl --user enable --now switchboard-daemon"
    echo ""
    exit 0
fi

echo ""
echo "-> Enabling + starting switchboard-daemon for '$TARGET_USER' ..."
sudo -u "$TARGET_USER" XDG_RUNTIME_DIR="$RUNTIME_DIR" systemctl --user daemon-reload
sudo -u "$TARGET_USER" XDG_RUNTIME_DIR="$RUNTIME_DIR" systemctl --user enable --now switchboard-daemon
echo ""
echo "=== done ==="
echo "Service status:"
sudo -u "$TARGET_USER" XDG_RUNTIME_DIR="$RUNTIME_DIR" systemctl --user --no-pager status switchboard-daemon || true
