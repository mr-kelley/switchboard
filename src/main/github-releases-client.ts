import type { AssetInfo, ReleaseInfo } from '../shared/release-types';

const GITHUB_API_ROOT = 'https://api.github.com';
const DEFAULT_TTL_MS = 10 * 60 * 1000;
const CLIENT_UA_NAME = 'switchboard-releases-client';

export class RateLimited extends Error {
  readonly resetAt: Date;
  constructor(resetAt: Date) {
    super(`GitHub API rate limit exceeded; resets at ${resetAt.toISOString()}`);
    this.name = 'RateLimited';
    this.resetAt = resetAt;
  }
}

export class NetworkError extends Error {
  readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'NetworkError';
    this.cause = cause;
  }
}

export class NotFound extends Error {
  readonly what: string;
  constructor(what: string) {
    super(`${what} not found`);
    this.name = 'NotFound';
    this.what = what;
  }
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

interface ClientOptions {
  owner?: string;
  repo?: string;
  clientVersion?: string;
  token?: string;
  ttlMs?: number;
  fetchImpl?: typeof fetch;
  packageJson?: { homepage?: string; version?: string };
}

function parseRepoFromHomepage(homepage: string | undefined): { owner: string; repo: string } | null {
  if (!homepage) return null;
  const m = homepage.match(/github\.com[/:]([^/]+)\/([^/#?]+)/);
  if (!m) return null;
  return { owner: m[1], repo: m[2].replace(/\.git$/, '') };
}

function parseArchFromAssetName(name: string): string | undefined {
  const m = name.match(/switchboard-daemon-[^-]+(?:-[^-]+)*-((?:linux|darwin|win32)-[a-z0-9]+)\.tar\.gz$/);
  if (m) return m[1];
  const mm = name.match(/switchboard-daemon-((?:linux|darwin|win32)-[a-z0-9]+)\.tar\.gz$/);
  if (mm) return mm[1];
  return undefined;
}

function tagToVersion(tag: string): string {
  return tag.startsWith('v') ? tag.slice(1) : tag;
}

interface RawAsset {
  name: string;
  size: number;
  content_type: string;
  browser_download_url: string;
  digest?: string;
}

interface RawRelease {
  tag_name: string;
  published_at: string;
  assets: RawAsset[];
}

function assetFromRaw(raw: RawAsset): AssetInfo {
  return {
    name: raw.name,
    arch: parseArchFromAssetName(raw.name),
    size: raw.size,
    contentType: raw.content_type,
    downloadUrl: raw.browser_download_url,
    digest: raw.digest,
  };
}

function releaseFromRaw(raw: RawRelease): ReleaseInfo {
  return {
    tag: raw.tag_name,
    version: tagToVersion(raw.tag_name),
    publishedAt: raw.published_at,
    assets: (raw.assets ?? []).map(assetFromRaw),
  };
}

export function compareSemverLike(a: string, b: string): number {
  const parse = (v: string): [number[], string] => {
    const [core, pre = ''] = v.split('-', 2);
    const nums = core.split('.').map((n) => Number.parseInt(n, 10) || 0);
    return [nums, pre];
  };
  const [an, ap] = parse(a);
  const [bn, bp] = parse(b);
  for (let i = 0; i < Math.max(an.length, bn.length); i++) {
    const av = an[i] ?? 0;
    const bv = bn[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  if (ap === bp) return 0;
  if (!ap) return 1;
  if (!bp) return -1;
  return ap < bp ? -1 : 1;
}

export interface GithubReleasesClient {
  latest(): Promise<ReleaseInfo>;
  listSince(version: string): Promise<ReleaseInfo[]>;
  releaseByTag(tag: string): Promise<ReleaseInfo>;
  clearCache(): void;
}

export function createGithubReleasesClient(options: ClientOptions = {}): GithubReleasesClient {
  const envRepo = process.env.SWITCHBOARD_RELEASES_REPO;
  let owner = options.owner;
  let repo = options.repo;

  if (!owner || !repo) {
    if (envRepo && envRepo.includes('/')) {
      const [o, r] = envRepo.split('/', 2);
      owner = owner ?? o;
      repo = repo ?? r;
    } else {
      const parsed = parseRepoFromHomepage(options.packageJson?.homepage);
      if (parsed) {
        owner = owner ?? parsed.owner;
        repo = repo ?? parsed.repo;
      }
    }
  }

  if (!owner || !repo) {
    throw new Error(
      'github-releases-client: could not determine owner/repo. ' +
      'Pass { owner, repo } explicitly, set SWITCHBOARD_RELEASES_REPO=owner/repo, ' +
      'or provide a package.json with a github.com homepage.',
    );
  }

  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const token = options.token ?? process.env.GITHUB_TOKEN;
  const clientVersion = options.clientVersion ?? options.packageJson?.version ?? '0.0.0';
  const fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));

  const cache = new Map<string, CacheEntry<ReleaseInfo | ReleaseInfo[]>>();

  const buildHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = {
      'User-Agent': `${CLIENT_UA_NAME}/${clientVersion}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  };

  async function request(path: string): Promise<unknown> {
    const url = `${GITHUB_API_ROOT}${path}`;
    let response: Response;
    try {
      response = await fetchImpl(url, { headers: buildHeaders() });
    } catch (err) {
      throw new NetworkError(`fetch to ${url} failed`, err);
    }
    if (response.status === 404) {
      throw new NotFound(path);
    }
    if (response.status === 403 && response.headers.get('X-RateLimit-Remaining') === '0') {
      const resetUnix = Number.parseInt(response.headers.get('X-RateLimit-Reset') ?? '', 10);
      const resetAt = Number.isFinite(resetUnix) ? new Date(resetUnix * 1000) : new Date(Date.now() + 60_000);
      throw new RateLimited(resetAt);
    }
    if (!response.ok) {
      throw new NetworkError(`GitHub API ${url} returned HTTP ${response.status}`);
    }
    try {
      return await response.json();
    } catch (err) {
      throw new NetworkError(`failed to parse JSON from ${url}`, err);
    }
  }

  function readCache<T>(key: string, acceptStale: boolean): T | undefined {
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (acceptStale || entry.expiresAt > Date.now()) {
      return entry.value as T;
    }
    return undefined;
  }

  function writeCache(key: string, value: ReleaseInfo | ReleaseInfo[]): void {
    cache.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  function markStale<T extends ReleaseInfo | ReleaseInfo[]>(value: T): T {
    if (Array.isArray(value)) {
      return value.map((r) => ({ ...r, stale: true })) as T;
    }
    return { ...value, stale: true } as T;
  }

  async function latest(): Promise<ReleaseInfo> {
    const key = 'latest';
    const fresh = readCache<ReleaseInfo>(key, false);
    if (fresh) return fresh;
    try {
      const raw = (await request(`/repos/${owner}/${repo}/releases/latest`)) as RawRelease;
      const info = releaseFromRaw(raw);
      writeCache(key, info);
      return info;
    } catch (err) {
      if (err instanceof RateLimited) {
        const stale = readCache<ReleaseInfo>(key, true);
        if (stale) return markStale(stale);
      }
      throw err;
    }
  }

  async function listSince(version: string): Promise<ReleaseInfo[]> {
    const key = `since:${version}`;
    const fresh = readCache<ReleaseInfo[]>(key, false);
    if (fresh) return fresh;
    try {
      const raw = (await request(`/repos/${owner}/${repo}/releases?per_page=30`)) as RawRelease[];
      const all = raw.map(releaseFromRaw);
      const newer = all.filter((r) => compareSemverLike(r.version, version) > 0);
      writeCache(key, newer);
      return newer;
    } catch (err) {
      if (err instanceof RateLimited) {
        const stale = readCache<ReleaseInfo[]>(key, true);
        if (stale) return markStale(stale);
      }
      throw err;
    }
  }

  async function releaseByTag(tag: string): Promise<ReleaseInfo> {
    const key = `tag:${tag}`;
    const fresh = readCache<ReleaseInfo>(key, false);
    if (fresh) return fresh;
    try {
      const raw = (await request(`/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`)) as RawRelease;
      const info = releaseFromRaw(raw);
      writeCache(key, info);
      return info;
    } catch (err) {
      if (err instanceof RateLimited) {
        const stale = readCache<ReleaseInfo>(key, true);
        if (stale) return markStale(stale);
      }
      throw err;
    }
  }

  return {
    latest,
    listSince,
    releaseByTag,
    clearCache: () => cache.clear(),
  };
}

export const __test_internals = {
  parseRepoFromHomepage,
  parseArchFromAssetName,
  compareSemverLike,
};
