---
sprint: 27
title: Reorderable session groups + reusable GitHub Releases client
milestone: Fleet
status: implemented
issue: n/a (surfaced from the Sprint 28 planning discussion, 2026-12-04)
---

# Goal

Deliver two client-only features that together unblock the daemon self-update sprint and polish a long-standing sidebar papercut:

1. **Session group reordering.** The operator can drag group headers in the sidebar to any order; the order persists across restarts.
2. **Generic GitHub Releases client.** A reusable main-process module that reads release metadata and asset lists from `api.github.com`, exposed to the renderer via IPC. Sprint 28 (daemon self-update) and the future Sprint 29 (client self-update) both consume it.

Both deliverables are client-only (renderer + main). No daemon code is touched. The sprint stays in strict 1:1 branch mapping per `claude/claude.git-hygiene.md` (no DEC-000002 bundling needed — multiple deliverables in a single sprint is already permitted; see Sprint 23 for prior art).

# Problem

### Track 1 — unordered groups

Sessions within a group can already be reordered with dnd-kit (`SortableSessionTab.tsx`). Groups themselves cannot. On restart they appear in whatever first-seen order `ConnectionManager` happens to iterate, which places frequently-used daemons wherever they landed on pairing day. With 4+ paired hosts this is a real papercut for daily use.

### Track 2 — no shared release-metadata path

Sprint 28 needs to know "what versions are available for this arch" to show update-available indicators and let the operator pick a target. Sprint 29 needs the same for client AppImages. Neither sprint should re-implement fetch + cache + rate-limit handling against the GitHub API. One module, two consumers.

# Design

## Track 1 — Group reordering

### State

- `preferences.ts` grows `sessionGroupOrder: string[]` — an ordered list of group ids (group id is the daemon id, since groups are per-daemon today). Default `[]`; the resolver falls back to connection-order iteration when no explicit order is set.
- Persistence uses the existing open-map merge rule (DEC-000004). Saved `sessionGroupOrder` wholesale-adopts into empty defaults.

### UI

- `Sidebar.tsx` wraps the group list in a `DndContext` + `SortableContext` (second level — sessions still have their own inner `SortableContext` per group). Drag handles on the group header row.
- On drop: compute the new order, dispatch a preferences update, persist.
- Cross-group session drag (existing behavior from Sprint 20) continues to work unchanged — the two SortableContexts nest cleanly because they key on different sortable ids.

### Resolution rule

- If `sessionGroupOrder` is present and includes a group id, that position wins.
- Groups not listed in `sessionGroupOrder` (newly paired daemons) append to the end in connection-order.
- Deleted-daemon ids remain in `sessionGroupOrder` until the user removes the daemon from preferences; harmless, keeps restore-after-reconnect ordering stable.

## Track 2 — GitHub Releases client

### Location

- `src/main/github-releases-client.ts` — pure main-process module (uses Node's `fetch`; no renderer surface except via IPC).
- `src/shared/release-types.ts` — shared types (`ReleaseInfo`, `AssetInfo`).
- Spec: `specs/src/main/github-releases-client-spec.md`.

### Public interface

```ts
export interface ReleaseInfo {
  tag: string;          // 'v0.5.0-rc.16'
  version: string;      // '0.5.0-rc.16'
  publishedAt: string;  // ISO8601
  assets: AssetInfo[];
}

export interface AssetInfo {
  name: string;         // 'switchboard-daemon-0.5.0-rc.16-linux-arm64.tar.gz'
  arch?: string;        // parsed from filename when it matches the known pattern
  size: number;
  contentType: string;
  downloadUrl: string;  // absolute
  digest?: string;      // sha256 from the GitHub API 'digest' field when present
}

export interface GithubReleasesClient {
  latest(): Promise<ReleaseInfo>;
  listSince(version: string): Promise<ReleaseInfo[]>;
  releaseByTag(tag: string): Promise<ReleaseInfo>;
}
```

### Transport

- HTTPS to `https://api.github.com/repos/<owner>/<repo>/releases` and `/releases/latest`.
- Required headers: `User-Agent: switchboard-releases-client/<client-version>`, `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`.
- Optional: `Authorization: Bearer <token>` read from `GITHUB_TOKEN` env var. Lifts the rate limit from 60/hr to 5000/hr if ever needed. Default: unauthenticated — 60/hr is plenty for the lab.

### Repo coordinates

- Owner + repo parsed from `package.json#homepage` (`https://github.com/mrkelley/switchboard` → `mrkelley/switchboard`).
- Overridable via `SWITCHBOARD_RELEASES_REPO=owner/repo` env var for development against a fork.

### Caching

- In-memory TTL cache per endpoint (default 10 min). `listSince` cache-keys on the version argument; `latest` and `releaseByTag` cache-key on the endpoint.
- Cache cleared on explicit `refresh()` call (not in the public interface this sprint — follow-on sprint 28 may add a "Refresh releases" button).

### Rate-limit handling

- On `403` with `X-RateLimit-Remaining: 0`: throw `RateLimited { resetAt }`.
- Clients fall back to the last successful cached response if present (even when expired by TTL) so a rate-limit blip doesn't blank the UI. That fallback is caller-visible via a `stale: true` flag on the returned object.

### Error surface

```ts
export class RateLimited extends Error { resetAt: Date; }
export class NetworkError extends Error { cause?: unknown; }
export class NotFound extends Error { what: string; }
```

Callers decide how to render.

### IPC surface

- `ipcMain.handle('github:releases:latest', …)` → `ReleaseInfo`.
- `ipcMain.handle('github:releases:list-since', (_, version) => …)` → `ReleaseInfo[]`.
- `ipcMain.handle('github:releases:by-tag', (_, tag) => …)` → `ReleaseInfo`.
- Preload surface (`src/main/preload.ts` + spec update): `window.switchboard.releases.latest()`, `.listSince(version)`, `.releaseByTag(tag)`.

### What this sprint deliberately does NOT do

- Does NOT fetch tarballs or AppImages. Returns metadata only. Sprint 28 handles asset download using plain `fetch(downloadUrl)` — the client module is a *catalog*, not a *CDN*.
- Does NOT discover or trigger updates. Zero UI integration in this sprint beyond the IPC surface and an unused `window.switchboard.releases.*` API.
- Does NOT persist anything (cache is in-memory only).

# Scope

- `preferences.tsx` + persistence tests: `sessionGroupOrder`.
- `Sidebar.tsx` + tests: group-header dnd, new resolver rule.
- `src/main/github-releases-client.ts` + tests.
- `src/shared/release-types.ts`.
- `src/main/ipc-handlers.ts`: three new `github:releases:*` handlers.
- `src/main/preload.ts` + spec update.
- `specs/src/main/github-releases-client-spec.md` + spec index entry.

# Non-goals

- Any consumer of the GitHub client — Sprint 28 is the first.
- Signed release artifacts.
- Writing to GitHub (release creation stays in CI).
- Any daemon code.

# Dependencies

- None. This sprint is a prerequisite for Sprint 28 and a prerequisite for Sprint 29.

# Tests

### Unit

- `tests/renderer/state/preferences.test.tsx`: `sessionGroupOrder` round-trips through save/load; open-map merge adopts saved value wholesale into empty defaults (DEC-000004); unknown group ids survive save/load without being dropped.
- `tests/renderer/components/Sidebar.test.tsx`: group-header drag end updates preferences; order survives remount; new (not-yet-ordered) group appends in connection-order; nested session drag still works.
- `tests/main/github-releases-client.test.ts`: 
  - `latest()`, `listSince()`, `releaseByTag()` happy path with mocked `fetch`.
  - Cache: second call hits cache, no second fetch.
  - Rate limit: 403 with `X-RateLimit-Remaining: 0` throws `RateLimited` with the right `resetAt`; follow-up call returns stale cached result with `stale: true`.
  - Not found (404 on a bad tag) throws `NotFound`.
  - Repo coordinates resolved from `package.json#homepage`; `SWITCHBOARD_RELEASES_REPO` overrides.
  - Asset `arch` parsed from `switchboard-daemon-<v>-<arch>.tar.gz` filenames; AppImage assets have `arch: undefined`.

### Live verification

- Start the client, confirm `window.switchboard.releases.latest()` in DevTools returns a plausible `ReleaseInfo` for `v0.5.0-rc.15` or later.
- Rearrange groups by dragging headers; close and reopen the client; confirm order persists.

# Branch

- `work/<ts>/reorder-and-releases-client` → `stage/test/reorder-and-releases-client` → `main` (Profile B, 1:1 mapping).

# Decisions to log during implementation

- Class B — introducing `api.github.com` as a new external dependency (networked read from the client to GitHub). Log once the module lands with the commit SHA.
