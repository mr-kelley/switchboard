# Running multiple daemons on one host (per-user daemons)

Switchboard supports any number of daemons on a single host — the client
identifies daemons by per-process UUID, not by host, so distinct daemons
on the same box do not collide. Each daemon runs as a different Linux
user, on its own TCP port, with its own TLS material.

This page covers the operator workflow for setting up a second (third,
fourth…) user's daemon on a host that already has a working daemon for
its primary owner.

## When to use this

- A single workstation that hosts code for multiple users — pair each
  user's daemon independently from the same client.
- A shared build / CI / ops server where several humans want their own
  persistent sessions.
- A Raspberry Pi running an `ops` account alongside a `dev` account.

## Prerequisites

- The host already has Switchboard installed for its primary user, or a
  daemon tarball extracted somewhere readable by the target user.
- You can `sudo` on the host. The install helper runs as root so it can
  write into the target user's home and enable systemd lingering.
- You have a lab-CA-signed TLS bundle for the target user
  (`server.crt`, `server.key`, `ca.crt`). Cert issuance is out of scope
  for this script — the dedicated cert-init sprint will cover it; until
  then, issue certs out-of-band with your lab CA.

## Step-by-step

1. Pick an unused TCP port. The primary user's daemon binds `3717` by
   default; pick `3718`, `3719`, etc. for additional users.
2. Make the daemon binary readable by the target user. The two typical
   layouts:
   - **Shared install**: extract the daemon tarball into a world-readable
     location (`/opt/switchboard-daemon/`) and point every user at it.
   - **Per-user install**: extract the daemon tarball under the target
     user's `~/.switchboard/daemon/` (`chown -R` to that user).
3. Place the TLS bundle at `/home/<user>/.switchboard/tls/`:
   ```
   sudo mkdir -p /home/<user>/.switchboard/tls
   sudo cp server.crt server.key ca.crt /home/<user>/.switchboard/tls/
   sudo chown -R <user>:<user> /home/<user>/.switchboard
   sudo chmod 600 /home/<user>/.switchboard/tls/server.key
   ```
4. Run the install helper:
   ```
   sudo bash scripts/install-daemon-for-user.sh \
     --user <user> --port <port> \
     --daemon-script /path/to/daemon.js \
     --node-bin /path/to/node
   ```
   The helper writes `daemon.json` (with the chosen port), the systemd
   user unit, and enables lingering. If the TLS bundle is already in
   place and the target user's runtime dir is up, it also starts the
   service.
5. On the client workstation, Preferences → Daemons → Add Daemon:
   - Host: the shared hostname or IP.
   - Port: the port you picked.
   - Display name: a label that disambiguates this daemon from the
     primary user's (e.g. `hostname (ops)`). Blank defaults to the host,
     which is fine for a single daemon per host but confusing once there
     are two.
6. Click **Connect**. The client sees the daemon's fresh UUID and
   persists the pairing. Repeat for each additional user.

## Starting a daemon manually (if the helper could not)

If the target user has never logged in since boot, their user manager
may not be running:

```
sudo systemctl start user@$(id -u <user>).service
sudo -u <user> XDG_RUNTIME_DIR=/run/user/$(id -u <user>) \
  systemctl --user enable --now switchboard-daemon
sudo -u <user> XDG_RUNTIME_DIR=/run/user/$(id -u <user>) \
  systemctl --user status switchboard-daemon
```

Linger is already enabled by the helper, so subsequent boots start the
user manager (and this daemon) automatically.

## Removing a per-user daemon

```
sudo -u <user> XDG_RUNTIME_DIR=/run/user/$(id -u <user>) \
  systemctl --user disable --now switchboard-daemon
sudo rm /home/<user>/.config/systemd/user/switchboard-daemon.service
```

The TLS bundle and `daemon.json` are left in place — delete them by hand
if you want them gone. On the client, Preferences → Daemons → Remove.

## Known limitations

- No GUI flow inside Switchboard today: installation is a one-command
  shell invocation. A Preferences page that drives this is scoped as a
  v6 backlog item, dependent on the cert-init sprint.
- The helper does not generate or issue TLS certs. That's the cert-init
  sprint's job.
- If two daemons on the same host restart in the same millisecond, their
  UUIDs are still distinct (Node's `randomUUID` is random, not time-
  based), so there is no restart ordering requirement.
