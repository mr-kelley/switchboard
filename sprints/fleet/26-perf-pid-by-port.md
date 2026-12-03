---
sprint: 26
title: Resolve daemon PID by listening port + detect mid-run restart
milestone: Fleet (perf harness)
status: implemented
issue: n/a (surfaced during mainmast0 fleet run, 2026-12-03)
---

# Goal
The perf harness samples the daemon that is actually serving sessions right now, not whatever `pgrep` happened to match. If the daemon restarts mid-run, the resulting CSVs are flagged so the aggregator can skip them.

# Problem

mainmast0 fleet run showed near-zero FD / thread / CPU scaling across 0→15 sessions despite the client successfully pairing and spawning sessions. Diagnosis on the host:

```
sudo ss -tlnp | grep 3717
# LISTEN ... pid=3957 ...

ps -fp 495953
# (empty — PID gone)

sudo pgrep -af 'node.*daemon\.js'
# 3957 /home/vm-ops/.local/share/switchboard/.../daemon.js
```

The sampler's `pgrep` latched onto PID 495953 at run start; by run end that process was gone and PID 3957 was serving sessions. Same cause as the client's `UNKNOWN_SESSION` toast — the client's cached session IDs were from the earlier daemon's lifetime, the fresh daemon (new UUID) had no record of them.

The daemon can restart for any of several reasons during a long run (systemd `Restart=on-failure` after a crash, operator intervention, OOM kill, Node heap tuning glitch). The harness has to tolerate that or flag it.

# Design

### Resolve by port

`run_daemon_only.sh` grew a `--port PORT` arg (default `3717`). On start-up and again at the end, it runs

```
ss -tlnp | awk -v p=":$PORT" '$4 ~ p {…}' | grep -oE 'pid=[0-9]+'
```

and pulls the first matching PID. `--with-sudo` promotes to `sudo ss` so cross-user daemons are visible (ss shows PIDs of other users' sockets only to root — the same reason the perf harness already needed cross-user sampling fixed in Sprint 21's follow-up work).

### New sampler input: `--pids`

Both `sample_cpu.sh` and `sample_mem.sh` grew an alternative to `--group NAME=PATTERN`:

```
--pids NAME=PID[,PID,...]
```

When the caller already knows the PID, this skips pgrep entirely. Numeric-only, validated by regex. `--group` still works for other callers that want pattern-based matching.

### Mid-run restart detection

After the samplers exit, `run_daemon_only.sh` re-resolves the port's owning PID. Three outcomes:

- Same PID: normal exit.
- No listener: daemon died; write `.run-invalid` with `reason=daemon-died`.
- Different PID: daemon restarted mid-run; write `.run-invalid` with `reason=pid-changed`, both PIDs, and the port.

The `.run-invalid` file is a tiny KV file in the run's output directory. The aggregator checks for its presence before including the run in reports.

### Orchestrator wiring

`orchestrate_daemon_scenario.sh` grew the already-existing `--port` arg (which was previously only used for the client WSS connection). Now it's threaded through to the remote `run_daemon_only.sh` invocation too, so both sides agree on which port is "the daemon."

# Scope of this sprint

- Port-based PID resolution in `run_daemon_only.sh`.
- `--pids` input on `sample_cpu.sh` + `sample_mem.sh`.
- Restart-detection sentinel file.
- Orchestrator threads `--port` through.

# Non-goals

- Resampling after a mid-run restart (would require the CSVs to split by PID and the aggregator to handle that — out of scope).
- Watching for PID changes DURING the sampling loop (more expensive; the post-run check catches the common case).
- Changing the sample CSV format (columns unchanged; `.run-invalid` is adjacent metadata).

# Tests

Shell changes. Smoke-tested end-to-end locally against the running daemon on port 3717:

- `run_daemon_only.sh --scenario smoke_test --duration 3 --port 3717` resolved PID 1036 by port, produced non-empty sample CSVs, and did not write `.run-invalid`.
- `bash -n` passes on all four modified scripts.
- `npm test` — 372/372 TS tests pass (no TS changes; sanity check only).

Manual re-verification when the fleet run resumes: trigger the mainmast0 scenario with `--port 3717`, confirm the sampled PID matches the one `ss -tlnp` shows, and confirm realistic FD/thread/CPU growth as sessions are added.
