---
sprint: 25
title: Daemon-held localhost sessions can launch GUI apps
milestone: Flow II (polish)
status: implemented
issue: n/a (surfaced from daily use, 2026-12-03)
---

# Goal
A shell session held by a localhost daemon can launch a GUI app (e.g. `code .`, `firefox`, `xdg-open`) without the operator having to work around the daemon's environment. Sessions should behave the same as a terminal emulator that owns its own PTY.

# Problem

Sessions spawned on the local daemon could not launch GUI apps. The daemon runs under `systemd --user` and inherits that service manager's env — which, when the daemon was started pre-login via linger, lacks `DISPLAY`, `WAYLAND_DISPLAY`, `XAUTHORITY`, and `DBUS_SESSION_BUS_ADDRESS`. The PTY forked from `pty.spawn(…, { env: process.env })` inherits those gaps. A launched GUI app has no X/Wayland display to attach to and dies.

The client, by contrast, is a graphical Electron process and already has those vars set correctly.

Rejected alternative: revive the in-main-process node-pty path that was removed in Sprint 15 to serve as a "localhost bypass." That split the architecture and was deliberately retired; reintroducing it for GUI launches would undo the single-transport win.

# Design

### Protocol change

`SessionSpawnMessage` (client → daemon) grows an optional `env?: Record<string, string>` field. Older daemons ignore unknown fields (JSON message validation only requires `type` + `seq`), so a stale daemon downgrades silently to the old behavior.

### Daemon merge

`PtyManager.spawn()` accepts `env?` in its `SessionConfig` and merges it over the inherited `process.env` on matching keys before passing to `pty.spawn`:

```ts
const baseEnv = process.env as Record<string, string>;
const mergedEnv = config.env ? { ...baseEnv, ...config.env } : baseEnv;
```

`daemon.ts handleSpawn` threads `msg.env` through from the protocol layer to `PtyManager.spawn`.

### Client forwarding

`ConnectionManager.spawn` auto-attaches a curated env map for loopback daemons only:

- Keys: `DISPLAY`, `WAYLAND_DISPLAY`, `XAUTHORITY`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR`, `XDG_SESSION_TYPE`, `XDG_CURRENT_DESKTOP`
- Loopback check: `host ∈ {127.0.0.1, ::1, localhost}`

Remote daemons get nothing. The client's `DISPLAY` cannot reach a different machine's X server, and sending Wayland-socket paths from the workstation to a remote host would just confuse logs.

Empty-string env vars are not forwarded (guarded with `typeof value === 'string' && value.length > 0`).

# Scope of this sprint

- Protocol surface: one optional field on `session:spawn`.
- Daemon: `PtyManager.spawn` env merge + `handleSpawn` threading.
- Client: `isLoopbackHost`, `collectGraphicalEnv` helpers in `connection-manager.ts`.

# Non-goals

- Remote GUI forwarding (xpra/waypipe): tracked separately in BACKLOG under v6.
- Dynamic env refresh after the client's env changes (e.g. user switches Wayland sessions mid-run): not needed — new sessions pick up the current env, existing sessions keep what they got.
- Daemon-side env config files or `PassEnvironment` unit-file changes: considered and rejected as less direct; client-side forwarding tolerates a daemon started pre-login (common failure mode for linger) without requiring the operator to re-run `systemctl --user import-environment`.

# Tests

- `tests/daemon/pty-manager.test.ts`:
  - env merge preserves inherited base env; config.env overrides on key collision.
  - default path (no env override) passes `process.env` through unchanged.
- `tests/main/connection-manager.test.ts`:
  - `isLoopbackHost` recognises 127.0.0.1, ::1, localhost; rejects other hosts.
  - `collectGraphicalEnv` returns only non-empty keys present in process.env.

Full suite: 374/374 pass.
