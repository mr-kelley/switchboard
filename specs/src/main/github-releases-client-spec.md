---
title: GitHub Releases Client Specification
version: 0.1.0
maintained_by: claude
domain_tags: [electron, main-process, github, releases]
status: active
platform: claude-code
license: Apache-2.0
governs: src/main/github-releases-client.ts
---

# Purpose
Provide a reusable, main-process catalog of Switchboard's published GitHub releases so that future client features (daemon self-update in Sprint 28, client self-update in Sprint 29) can discover available versions without re-implementing fetch, caching, or rate-limit handling against the GitHub API.

The module is a *catalog*, not a *CDN*: it returns metadata describing releases and their assets but does not download the assets themselves. Callers use the returned `downloadUrl` directly when they want the bytes.

# Scope

## Covers
- Reading release metadata from `api.github.com`.
- In-memory TTL caching.
- Rate-limit detection + fallback to stale cached data.
- Error typing (`RateLimited`, `NetworkError`, `NotFound`).
- Repo coordinates resolution from `package.json#homepage` with a `SWITCHBOARD_RELEASES_REPO` env override.
- Optional `GITHUB_TOKEN` opt-in for a lifted rate limit.
- IPC exposure of the three queries via `github:releases:latest`, `github:releases:list-since`, `github:releases:by-tag`.

## Does Not Cover
- Downloading release assets. Callers use `AssetInfo.downloadUrl` with their own `fetch` (Sprint 28 streams tarballs through the mTLS WSS directly).
- Writing to GitHub (creating releases, uploading assets — stays in CI).
- Verification of asset signatures. Content-SHA checking against `AssetInfo.digest` is the caller's responsibility.
- Persistent on-disk caching. The cache is process-local and in-memory; it is discarded on client restart.

# Inputs

## Factory — `createGithubReleasesClient(options?: ClientOptions)`
- `owner?: string`, `repo?: string` — explicit coordinates, highest priority.
- `clientVersion?: string` — used in the `User-Agent` header.
- `token?: string` — explicit auth token; falls back to `process.env.GITHUB_TOKEN`.
- `ttlMs?: number` — cache TTL in milliseconds; defaults to 10 minutes.
- `fetchImpl?: typeof fetch` — override for tests.
- `packageJson?: { homepage?: string; version?: string }` — source for owner/repo and clientVersion fallbacks.

Resolution order for `owner`/`repo`:
1. Explicit `options.owner` + `options.repo`.
2. `SWITCHBOARD_RELEASES_REPO=owner/repo` env var.
3. `package.json#homepage` matching `github.com/<owner>/<repo>`.

If none of those produce both `owner` and `repo`, `createGithubReleasesClient` throws synchronously at construction time.

## Public methods
- `latest(): Promise<ReleaseInfo>` — `/repos/{owner}/{repo}/releases/latest`.
- `listSince(version: string): Promise<ReleaseInfo[]>` — `/repos/{owner}/{repo}/releases?per_page=30`, filtered to entries whose version compares greater than the supplied `version` (rc-aware semver-like ordering).
- `releaseByTag(tag: string): Promise<ReleaseInfo>` — `/repos/{owner}/{repo}/releases/tags/{tag}` (URL-encoded tag).
- `clearCache(): void` — drops all cached entries.

# Outputs

## `ReleaseInfo` (from `src/shared/release-types.ts`)
- `tag` — raw git tag, e.g. `v0.5.0-rc.16`.
- `version` — tag with a leading `v` stripped, e.g. `0.5.0-rc.16`.
- `publishedAt` — ISO-8601 from GitHub.
- `assets: AssetInfo[]`.
- `stale?: boolean` — present (`true`) when the value came from the fallback cache after a rate-limit event; absent on fresh responses.

## `AssetInfo`
- `name`, `size`, `contentType`, `downloadUrl`.
- `arch?: string` — parsed from the filename when it matches `switchboard-daemon-*-<platform>-<arch>.tar.gz`; `undefined` for AppImages or any other asset shape.
- `digest?: string` — GitHub's reported content SHA when present.

# Responsibilities

- Use Node's global `fetch` by default; `fetchImpl` override is for tests.
- Always send `User-Agent`, `Accept: application/vnd.github+json`, and `X-GitHub-Api-Version: 2022-11-28` headers.
- Attach `Authorization: Bearer {token}` only when a token is available (explicit or `GITHUB_TOKEN`).
- Cache per public-method call (keyed by `latest`, `tag:<tag>`, `since:<version>`); honor TTL; drop with `clearCache()`.
- On `429` or `403 + X-RateLimit-Remaining: 0`: throw `RateLimited { resetAt }`; if a stale cached value exists for the same key, return it with `stale: true` instead.
- On `404`: throw `NotFound { what }`.
- On fetch rejection or non-2xx without a typed mapping: throw `NetworkError { cause? }`.
- Preserve case-sensitive `rc` ordering: `0.5.0 > 0.5.0-rc.X > 0.5.0-rc.X-1`.

# Edge Cases / Fault Handling
- Missing `digest` field on an asset is normal (older releases, non-daemon assets) — leave `digest` undefined, do not throw.
- Unknown asset filename patterns yield `arch: undefined` without throwing.
- `SWITCHBOARD_RELEASES_REPO` with no `/` is ignored (falls through to homepage parsing).
- An unresolvable owner/repo throws *at construction*, not on first call — this surfaces configuration mistakes immediately rather than at update time.
- A stale cache entry past its TTL is normally ignored; only a `RateLimited` triggers its fallback use.

# IPC surface

Three main-process handlers registered by `src/main/ipc-handlers.ts`:
- `github:releases:latest` — no args.
- `github:releases:list-since` — `string` version (rejected when empty).
- `github:releases:by-tag` — `string` tag (rejected when empty).

Preload (`src/main/preload.ts`) exposes these as `window.switchboard.releases.latest()`, `.listSince(v)`, `.byTag(t)`.

Thrown errors cross the IPC boundary as electron-ified errors (`name` + `message`). Structured fields like `RateLimited.resetAt` do not survive; renderer callers that need those fields will need Sprint 28's follow-on error-shape refinement.

# Test Strategy

Unit tests at `tests/main/github-releases-client.test.ts`:
- `parseRepoFromHomepage` recognises https and git-style URLs; rejects non-GitHub hosts.
- `parseArchFromAssetName` recognises daemon tarballs with and without version, returns undefined for AppImages.
- `compareSemverLike` orders release > rc > rc-1; identical versions compare equal.
- `createGithubReleasesClient` throws when owner/repo cannot be resolved.
- `SWITCHBOARD_RELEASES_REPO` overrides the homepage.
- `latest()` parses arch on each asset and preserves `digest`.
- Cache: identical calls within TTL make one fetch; `clearCache()` forces a re-fetch.
- Headers always include `User-Agent`, `Accept`, `X-GitHub-Api-Version`; `Authorization` only when `GITHUB_TOKEN` is set.
- `RateLimited` is thrown on `403 + X-RateLimit-Remaining: 0`; stale cached values come back with `stale: true`.
- `NotFound` on 404; `NetworkError` on fetch rejection and on non-OK status without a typed mapping.
- `listSince(version)` filters by rc-aware semver comparison.
- `releaseByTag` URL-encodes the tag.

IPC tests at `tests/main/ipc-handlers.test.ts`:
- All three handlers register.
- `list-since` and `by-tag` reject empty args.
- Each handler routes to the injected client.

Preload tests at `tests/main/preload.test.ts`:
- `window.switchboard.releases.{latest,listSince,byTag}` are functions.

# Completion Criteria
- `tsc -p tsconfig.main.json` passes with no errors.
- `npm test` passes all tests enumerated under Test Strategy.
- `window.switchboard.releases.latest()` returns a plausible `ReleaseInfo` from DevTools when the client runs against `mrkelley/switchboard`.

# Change Control
Regenerate-not-patch. Update version and provenance on every change.

## Provenance
- source: Sprint 27 (`sprints/fleet/27-reorder-and-releases-client.md`); new module.
- time: 2026-12-04
- summary: Initial version. Catalog-only GitHub Releases client with TTL cache and typed errors; Sprint 28 is the first consumer.
