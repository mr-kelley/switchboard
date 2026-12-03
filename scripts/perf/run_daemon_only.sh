#!/bin/bash
# Run a perf scenario on a daemon-only host (Pi, SuperMicro, VM, etc.).
# Captures host info once, then samples daemon CPU + memory in parallel
# for the run duration. All output goes into a per-host, per-scenario
# subdirectory named after the anonymized hostname hash — safe to publish
# without leaking hostnames.
#
# Load is expected to come from a remote Switchboard client (this script
# doesn't drive sessions or workload — the operator connects sessions
# from their workstation and, if applicable, triggers a workload in one
# of them before starting the timer).
#
# Daemon identity is resolved by the TCP port it's bound to (not by
# pgrep pattern). The daemon's PID can change across restarts but its
# port cannot — resolving by port anchors the samplers to whichever
# process is actually serving sessions right now. If the daemon
# restarts mid-run, the ending PID will not match the starting PID
# and this script stamps `.run-invalid` into the output directory so
# downstream analysis can skip the run.
#
# Usage:
#   run_daemon_only.sh --scenario NAME [--duration SECONDS] [--interval SECONDS]
#                      [--port PORT] [--with-sudo]
#
# Example — 5 sessions idle for 60 s against the default-port daemon:
#   1. From your workstation, connect 5 sessions to this daemon.
#   2. On this host: ./run_daemon_only.sh --scenario 5sessions_idle --duration 60
#   3. Wait for the timer; CSVs land in perf-runs/<date>/<hash>/<scenario>/.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LIB_DIR="$SCRIPT_DIR/lib"

SCENARIO=""
DURATION=60
INTERVAL=1
PORT=3717
WITH_SUDO=""
OUTPUT_BASE="${PERF_RUNS_DIR:-$PWD/perf-runs}"

usage() {
    cat >&2 <<'EOF'
Usage: run_daemon_only.sh --scenario NAME [--duration SECONDS] [--interval SECONDS]
                          [--port PORT] [--with-sudo]

Required:
  --scenario NAME      Short label for this run (e.g. 5sessions_idle, 10sessions_inference).
                       Must be [a-zA-Z0-9_-]+ — becomes a directory name.

Options:
  --duration SECONDS   Sampling window (default: 60).
  --interval SECONDS   Sampling period (default: 1).
  --port PORT          TCP port the daemon is listening on (default: 3717).
                       Used to resolve the daemon's PID via `ss -tlnp`.
  --with-sudo          Pass through to collect_host_info.sh so DIMM info is captured.
                       Also enables sudo on the ss port lookup so cross-user
                       daemons are visible (ss shows PIDs only to the owning
                       user without root).

Environment:
  PERF_RUNS_DIR        Base directory for output (default: $PWD/perf-runs).

Output layout:
  <base>/<YYYY-MM-DD>/<hostname_hash>/<scenario>/
    host.json
    sample_cpu.csv
    sample_mem.csv
    .run-invalid     (written only if the daemon restarted mid-run)
EOF
    exit 2
}

while [ $# -gt 0 ]; do
    case "$1" in
        --scenario) [ $# -ge 2 ] || usage; SCENARIO="$2"; shift 2 ;;
        --duration) [ $# -ge 2 ] || usage; DURATION="$2"; shift 2 ;;
        --interval) [ $# -ge 2 ] || usage; INTERVAL="$2"; shift 2 ;;
        --port) [ $# -ge 2 ] || usage; PORT="$2"; shift 2 ;;
        --with-sudo) WITH_SUDO="--with-sudo"; shift ;;
        -h|--help) usage ;;
        *) echo "error: unknown arg: $1" >&2; usage ;;
    esac
done

[ -n "$SCENARIO" ] || { echo "error: --scenario required" >&2; usage; }
[[ "$SCENARIO" =~ ^[a-zA-Z0-9_-]+$ ]] || { echo "error: --scenario must match [a-zA-Z0-9_-]+ (got: $SCENARIO)" >&2; exit 2; }
[[ "$PORT" =~ ^[0-9]+$ ]] && [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || { echo "error: --port must be a TCP port in 1..65535 (got: $PORT)" >&2; exit 2; }

# Resolve the daemon's PID by its listening port. ss shows PIDs of other users'
# sockets only to root — the --with-sudo flag toggles that elevation.
resolve_daemon_pid() {
    local ss_cmd
    if [ -n "$WITH_SUDO" ] && [ "$EUID" -ne 0 ]; then
        ss_cmd="sudo ss"
    else
        ss_cmd="ss"
    fi
    # Example row: LISTEN 0 511 *:3717 *:* users:(("node",pid=3957,fd=18))
    # Multiple listeners (IPv4 + IPv6 sockets) can show the same PID — dedup.
    $ss_cmd -tlnp 2>/dev/null \
        | awk -v p=":$PORT" '$4 ~ p { for (i=1;i<=NF;i++) if ($i ~ /pid=/) print $i }' \
        | grep -oE 'pid=[0-9]+' \
        | awk -F= '{print $2}' \
        | sort -u \
        | head -1
}

DAEMON_PID=$(resolve_daemon_pid)
if [ -z "$DAEMON_PID" ]; then
    echo "error: no process is listening on port $PORT on this host" >&2
    if [ -z "$WITH_SUDO" ] && [ "$EUID" -ne 0 ]; then
        echo "       (ss -tlnp without root cannot see other users' sockets;" >&2
        echo "        re-run with --with-sudo if the daemon runs as another user)" >&2
    fi
    exit 1
fi

# Belt-and-braces check: the PID should be reachable via /proc.
if [ ! -d "/proc/$DAEMON_PID" ]; then
    echo "error: resolved PID $DAEMON_PID has no /proc entry — race with daemon exit?" >&2
    exit 1
fi

# Compute the anonymized output directory.
HN_HASH=$(hostname | sha256sum | awk '{print substr($1, 1, 16)}')
DATE_DIR=$(date +%Y-%m-%d)
OUT_DIR="$OUTPUT_BASE/$DATE_DIR/$HN_HASH/$SCENARIO"
mkdir -p "$OUT_DIR"
# Clear any stale invalidation sentinel from a previous run of the same scenario.
rm -f "$OUT_DIR/.run-invalid"

echo "=== Switchboard daemon-only perf run ==="
echo "Scenario:    $SCENARIO"
echo "Duration:    ${DURATION}s at ${INTERVAL}s intervals"
echo "Port:        $PORT"
echo "Daemon PID:  $DAEMON_PID"
echo "Output:      $OUT_DIR"
echo ""

# 1. Host info (one-shot).
echo "-> Capturing host info..."
"$LIB_DIR/collect_host_info.sh" $WITH_SUDO --output "$OUT_DIR/host.json"

# 2. Launch CPU + memory samplers in parallel against the resolved PID.
echo "-> Starting CPU + memory samplers (${DURATION}s)..."
"$LIB_DIR/sample_cpu.sh" \
    --pids daemon="$DAEMON_PID" \
    --duration "$DURATION" \
    --interval "$INTERVAL" \
    --output "$OUT_DIR/sample_cpu.csv" > "$OUT_DIR/sample_cpu.log" 2>&1 &
CPU_PID=$!

"$LIB_DIR/sample_mem.sh" \
    --pids daemon="$DAEMON_PID" \
    --duration "$DURATION" \
    --interval "$INTERVAL" \
    --output "$OUT_DIR/sample_mem.csv" > "$OUT_DIR/sample_mem.log" 2>&1 &
MEM_PID=$!

# Propagate Ctrl-C to samplers so a cancelled run doesn't leave background jobs.
trap 'kill $CPU_PID $MEM_PID 2>/dev/null || true; echo "cancelled." >&2; exit 130' INT TERM

wait "$CPU_PID"
wait "$MEM_PID"

# 3. Re-resolve the port owner. If the daemon restarted mid-run, the new PID
#    won't match the one we sampled — the CSVs would still be valid for the
#    pre-restart daemon but under-count anything the client did to the new
#    one. Stamp the run as invalid so the aggregator can skip it.
POST_PID=$(resolve_daemon_pid)
if [ -z "$POST_PID" ]; then
    echo ""
    echo "!!! WARNING: no process is listening on port $PORT at run end — daemon died mid-run"
    echo "    Starting PID: $DAEMON_PID    Ending PID: <none>"
    {
        echo "reason=daemon-died"
        echo "start_pid=$DAEMON_PID"
        echo "end_pid="
        echo "port=$PORT"
    } > "$OUT_DIR/.run-invalid"
elif [ "$POST_PID" != "$DAEMON_PID" ]; then
    echo ""
    echo "!!! WARNING: daemon PID changed mid-run — the sampled process is not the one now serving sessions"
    echo "    Starting PID: $DAEMON_PID    Ending PID: $POST_PID"
    {
        echo "reason=pid-changed"
        echo "start_pid=$DAEMON_PID"
        echo "end_pid=$POST_PID"
        echo "port=$PORT"
    } > "$OUT_DIR/.run-invalid"
fi

echo ""
echo "=== Run complete ==="
echo "  host.json      $(wc -c < "$OUT_DIR/host.json") bytes"
echo "  sample_cpu.csv $(wc -l < "$OUT_DIR/sample_cpu.csv") rows"
echo "  sample_mem.csv $(wc -l < "$OUT_DIR/sample_mem.csv") rows"
if [ -f "$OUT_DIR/.run-invalid" ]; then
    echo "  .run-invalid   $(wc -c < "$OUT_DIR/.run-invalid") bytes (see reason inside)"
fi
echo ""
echo "Files in $OUT_DIR:"
ls -la "$OUT_DIR"
