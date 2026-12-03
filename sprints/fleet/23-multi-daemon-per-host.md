---
sprint: 23
title: Multi-daemon per host — display name + install helper
milestone: Fleet
status: implemented
issue: n/a (surfaced from daily use, 2026-12-03)
---

# Goal
An operator can run more than one Switchboard daemon on the same host — one per local user, on distinct ports — and pair each from a single Switchboard client without the daemons colliding or appearing identical in the sidebar.

# Problem

Switchboard already supports multiple daemons on one host at the protocol layer:

- `daemonId` is a per-process `randomUUID()` (`src/daemon/daemon.ts`), so two daemons on the same box never share identity.
- `DaemonConnectionConfig` persists host + port as distinct fields.
- The Add Daemon form already accepts host + port independently.

Two gaps made this unfriendly in practice:

1. **Display-name clash.** The Add Daemon form passed `host.trim()` as both host and display name. Two per-user daemons on `myhost` both read as "myhost" in the sidebar, so the operator could not tell them apart.
2. **No scripted install path** for a second user's daemon on the same host. `LocalDaemon.start()` hardcodes `LOCALHOST_DAEMON_ID = 'localhost'` and only installs one systemd user service — for the current user. An operator wanting a second user's daemon had to hand-write a unit file, drop certs into the other user's home, enable lingering, and start the service — all by hand.

# Design

### Phase A — display name field (client UI)

`PreferencesModal.tsx` DaemonSection: new optional "display name" input below the host + port row. `handleAdd` passes `displayName.trim() || host.trim()` as the connection name. Blank preserves today's behavior (single-daemon hosts are unaffected); non-blank disambiguates multi-daemon hosts.

### Phase B — install helper script (`scripts/install-daemon-for-user.sh`)

Runs as root. Produces everything a second user's daemon needs except TLS certs (cert issuance is deferred to the cert-init sprint):

- `/home/<user>/.switchboard/daemon.json` with the chosen port (preserves existing fields on re-run).
- `/home/<user>/.switchboard/tls/` created with 0700 perms, waiting for the operator to drop in the lab-CA-signed cert bundle.
- `/home/<user>/.config/systemd/user/switchboard-daemon.service` (0644) pointing at an operator-provided daemon.js + node binary.
- `loginctl enable-linger <user>` so the service survives logout.
- Attempts `daemon-reload` + `enable --now` when the target user's `/run/user/<uid>` exists and the TLS bundle is complete; otherwise prints the exact next-step commands.

Owner/permissions are set via `install -o <uid> -g <gid>` so everything the target user needs is theirs, immediately.

### Documentation

`docs/setup/multi-user-daemons.md` — operator-facing walkthrough: when to use this, prerequisites, step-by-step, manual recovery if the user manager isn't up, removal, known limitations.

### Backlog updates

- v6 BACKLOG row for **Preferences UI for multi-user local daemons** (depends on cert-init sprint for the per-user TLS bundle).
- v6 BACKLOG row for **Remote GUI forwarding** (unrelated — added in the same discussion but tracked separately).

# Scope of this sprint

- One input field + one `addAndConnect` label change in the Add Daemon form.
- `scripts/install-daemon-for-user.sh` + a docs page.
- No daemon code changes — the protocol and connection manager already support N daemons per host.

# Non-goals

- GUI-driven install-for-another-user from Preferences: punted to v6, tracked in BACKLOG. Needs cert-init to generate the per-user TLS bundle before the UX reads as "one form and a click."
- Cross-user process escalation inside Electron (pkexec etc.): rejected as scope creep and fragile across desktops.
- TLS cert issuance for the target user: owned by the cert-init sprint.

# Tests

`tests/renderer/components/PreferencesModal.test.tsx`:

- Add Daemon with no display-name uses the host as the label (back-compat path).
- Add Daemon with a `display name (optional)` value passes the trimmed name as the connection's label.

Both pair with existing tests covering the Daemons section. Full suite: 361/361 pass on this branch (sanitization + env-forwarding tests land on sprints 24/25).

The install script is shell; smoke-testing it requires root + a disposable user account, which is out of reach for vitest. A README-grade smoke-test recipe is in `docs/setup/multi-user-daemons.md`.
