/** Shared types for GitHub Releases metadata. */

export interface AssetInfo {
  name: string;
  arch?: string;
  size: number;
  contentType: string;
  downloadUrl: string;
  digest?: string;
}

export interface ReleaseInfo {
  tag: string;
  version: string;
  publishedAt: string;
  assets: AssetInfo[];
  stale?: boolean;
}

export type ReleaseError =
  | { kind: 'rate-limited'; resetAt: string }
  | { kind: 'network'; message: string }
  | { kind: 'not-found'; what: string };
