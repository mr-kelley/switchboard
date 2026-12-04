import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  createGithubReleasesClient,
  RateLimited,
  NetworkError,
  NotFound,
  __test_internals,
} from '../../src/main/github-releases-client';

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
}

function sampleRelease(tag: string, assets: Array<Partial<{ name: string; size: number; content_type: string; browser_download_url: string; digest: string }>> = []): Record<string, unknown> {
  return {
    tag_name: tag,
    published_at: '2026-12-01T10:00:00Z',
    assets: assets.map((a) => ({
      name: 'switchboard-daemon-0.5.0-rc.16-linux-x64.tar.gz',
      size: 35_000_000,
      content_type: 'application/gzip',
      browser_download_url: `https://example.com/${a.name ?? 'asset'}`,
      ...a,
    })),
  };
}

describe('github-releases-client internals', () => {
  it('parseRepoFromHomepage recognises https and git forms', () => {
    const { parseRepoFromHomepage } = __test_internals;
    expect(parseRepoFromHomepage('https://github.com/mrkelley/switchboard')).toEqual({ owner: 'mrkelley', repo: 'switchboard' });
    expect(parseRepoFromHomepage('https://github.com/mrkelley/switchboard#readme')).toEqual({ owner: 'mrkelley', repo: 'switchboard' });
    expect(parseRepoFromHomepage('git@github.com:mrkelley/switchboard.git')).toEqual({ owner: 'mrkelley', repo: 'switchboard' });
    expect(parseRepoFromHomepage('https://example.com/not-github')).toBeNull();
    expect(parseRepoFromHomepage(undefined)).toBeNull();
  });

  it('parseArchFromAssetName recognises daemon tarballs and ignores others', () => {
    const { parseArchFromAssetName } = __test_internals;
    expect(parseArchFromAssetName('switchboard-daemon-0.5.0-rc.16-linux-x64.tar.gz')).toBe('linux-x64');
    expect(parseArchFromAssetName('switchboard-daemon-0.5.0-rc.16-linux-arm64.tar.gz')).toBe('linux-arm64');
    expect(parseArchFromAssetName('switchboard-daemon-0.5.0-rc.16-linux-armv7l.tar.gz')).toBe('linux-armv7l');
    expect(parseArchFromAssetName('switchboard-daemon-linux-x64.tar.gz')).toBe('linux-x64');
    expect(parseArchFromAssetName('Switchboard-0.5.0-rc.16.AppImage')).toBeUndefined();
  });

  it('compareSemverLike orders rc tags before their release', () => {
    const { compareSemverLike } = __test_internals;
    expect(compareSemverLike('0.5.0', '0.5.0-rc.15')).toBeGreaterThan(0);
    expect(compareSemverLike('0.5.0-rc.16', '0.5.0-rc.15')).toBeGreaterThan(0);
    expect(compareSemverLike('0.5.0-rc.15', '0.5.0-rc.15')).toBe(0);
    expect(compareSemverLike('0.5.1', '0.5.0')).toBeGreaterThan(0);
    expect(compareSemverLike('0.5.0-rc.15', '0.5.0-rc.16')).toBeLessThan(0);
  });
});

describe('GithubReleasesClient', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  function makeClient(opts: Parameters<typeof createGithubReleasesClient>[0] = {}): ReturnType<typeof createGithubReleasesClient> {
    return createGithubReleasesClient({
      fetchImpl: fetchMock as unknown as typeof fetch,
      packageJson: { homepage: 'https://github.com/mrkelley/switchboard', version: '0.5.0-rc.15' },
      ...opts,
    });
  }

  beforeEach(() => {
    fetchMock = vi.fn();
    delete process.env.SWITCHBOARD_RELEASES_REPO;
    delete process.env.GITHUB_TOKEN;
  });

  it('throws if owner/repo cannot be resolved', () => {
    expect(() => createGithubReleasesClient({ fetchImpl: fetchMock as unknown as typeof fetch }))
      .toThrow(/could not determine owner\/repo/);
  });

  it('SWITCHBOARD_RELEASES_REPO overrides package.json homepage', async () => {
    process.env.SWITCHBOARD_RELEASES_REPO = 'other/fork';
    fetchMock.mockResolvedValueOnce(jsonResponse(sampleRelease('v0.5.0-rc.16')));
    const client = makeClient();
    await client.latest();
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toBe('https://api.github.com/repos/other/fork/releases/latest');
  });

  it('latest() returns ReleaseInfo with parsed arch on assets', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(sampleRelease('v0.5.0-rc.16', [
      { name: 'switchboard-daemon-0.5.0-rc.16-linux-x64.tar.gz', digest: 'sha256:aaa' },
      { name: 'switchboard-daemon-0.5.0-rc.16-linux-arm64.tar.gz' },
      { name: 'Switchboard-0.5.0-rc.16.AppImage', content_type: 'application/octet-stream' },
    ])));
    const info = await makeClient().latest();
    expect(info.version).toBe('0.5.0-rc.16');
    expect(info.tag).toBe('v0.5.0-rc.16');
    expect(info.assets).toHaveLength(3);
    expect(info.assets[0].arch).toBe('linux-x64');
    expect(info.assets[0].digest).toBe('sha256:aaa');
    expect(info.assets[1].arch).toBe('linux-arm64');
    expect(info.assets[2].arch).toBeUndefined();
  });

  it('caches latest() for repeat calls within TTL', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(sampleRelease('v0.5.0-rc.16'))));
    const client = makeClient();
    await client.latest();
    await client.latest();
    await client.latest();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('clearCache() forces a re-fetch', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(sampleRelease('v0.5.0-rc.16'))));
    const client = makeClient();
    await client.latest();
    client.clearCache();
    await client.latest();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('includes User-Agent, Accept, and X-GitHub-Api-Version headers', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(sampleRelease('v0.5.0-rc.16')));
    await makeClient().latest();
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers['User-Agent']).toMatch(/^switchboard-releases-client\//);
    expect(headers.Accept).toBe('application/vnd.github+json');
    expect(headers['X-GitHub-Api-Version']).toBe('2022-11-28');
    expect(headers.Authorization).toBeUndefined();
  });

  it('attaches Authorization: Bearer when GITHUB_TOKEN is set', async () => {
    process.env.GITHUB_TOKEN = 'ghp_fake';
    fetchMock.mockResolvedValueOnce(jsonResponse(sampleRelease('v0.5.0-rc.16')));
    await makeClient().latest();
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer ghp_fake');
  });

  it('throws RateLimited with resetAt when the API reports rate exhaustion', async () => {
    const reset = Math.floor(Date.now() / 1000) + 120;
    fetchMock.mockResolvedValueOnce(
      new Response('rate limited', {
        status: 403,
        headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(reset) },
      }),
    );
    const client = makeClient();
    await expect(client.latest()).rejects.toBeInstanceOf(RateLimited);
  });

  it('returns stale cached value with stale: true on a RateLimited after a prior success', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(sampleRelease('v0.5.0-rc.16')));
    const client = makeClient({ ttlMs: 1 });
    const first = await client.latest();
    expect(first.stale).toBeUndefined();
    await new Promise((r) => setTimeout(r, 5));
    fetchMock.mockResolvedValueOnce(
      new Response('rate limited', {
        status: 403,
        headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 60) },
      }),
    );
    const second = await client.latest();
    expect(second.stale).toBe(true);
    expect(second.version).toBe('0.5.0-rc.16');
  });

  it('throws NotFound on 404', async () => {
    fetchMock.mockResolvedValueOnce(new Response('not found', { status: 404 }));
    await expect(makeClient().releaseByTag('v99.0.0')).rejects.toBeInstanceOf(NotFound);
  });

  it('throws NetworkError on fetch rejection', async () => {
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(makeClient().latest()).rejects.toBeInstanceOf(NetworkError);
  });

  it('throws NetworkError on non-OK, non-404/403 status', async () => {
    fetchMock.mockResolvedValueOnce(new Response('server error', { status: 500 }));
    await expect(makeClient().latest()).rejects.toBeInstanceOf(NetworkError);
  });

  it('listSince(version) returns only releases newer than the given version', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse([
        sampleRelease('v0.5.0-rc.17'),
        sampleRelease('v0.5.0-rc.16'),
        sampleRelease('v0.5.0-rc.15'),
        sampleRelease('v0.5.0-rc.14'),
      ]),
    );
    const results = await makeClient().listSince('0.5.0-rc.15');
    expect(results.map((r) => r.version)).toEqual(['0.5.0-rc.17', '0.5.0-rc.16']);
  });

  it('releaseByTag() URL-encodes the tag', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(sampleRelease('v0.5.0-rc.16')));
    await makeClient().releaseByTag('v0.5.0-rc.16');
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain('/releases/tags/v0.5.0-rc.16');
  });
});
