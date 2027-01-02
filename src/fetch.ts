import { SyncError, wrapError } from './errors.js';
import { getGitHubToken } from './auth.js';

const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const MAX_RETRIES = 3;
const BASE_DELAY = 1000;
/** Upper bound for any Retry-After or cooldown delay (60s; well below 32-bit Node.js timer max). */
export const MAX_RETRY_AFTER_MS = 60_000;
const MAX_COOLDOWN_WAITS = 8;

// --- Per-source reactive cooldown gate ---

const pausedUntil = new Map<string, number>();

function sleep(ms: number): Promise<void> {
  const safeMs = Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : 0;
  return new Promise<void>((r) => setTimeout(r, safeMs));
}

/** Clear all per-source cooldown windows (useful for unit-test isolation). */
export function resetCooldowns(): void {
  pausedUntil.clear();
}

/**
 * Parse a Retry-After header value (delta-seconds or HTTP-date) into milliseconds,
 * clamped to `[0, MAX_RETRY_AFTER_MS]`.
 * Returns 0 for missing, invalid, negative, or past values.
 */
export function parseRetryAfterMs(header: string | null): number {
  if (!header) return 0;
  const trimmed = header.trim();
  if (!trimmed) return 0;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (seconds <= 0) return 0;
    if (!Number.isFinite(seconds)) return MAX_RETRY_AFTER_MS;
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isFinite(parsedDate)) return 0;
  const delta = parsedDate - Date.now();
  if (delta <= 0) return 0;
  return Math.min(delta, MAX_RETRY_AFTER_MS);
}

function triggerCooldown(source: string, waitMs: number): void {
  if (!Number.isFinite(waitMs) || waitMs <= 0) return;
  const clampedWait = Math.min(waitMs, MAX_RETRY_AFTER_MS);
  const until = Date.now() + clampedWait;
  const existing = pausedUntil.get(source) ?? 0;
  if (until > existing) {
    pausedUntil.set(source, until);
  }
}

async function waitForCooldown(source: string): Promise<void> {
  for (let i = 0; i < MAX_COOLDOWN_WAITS; i++) {
    const remaining = (pausedUntil.get(source) ?? 0) - Date.now();
    if (remaining <= 0) return;
    await sleep(Math.min(remaining, MAX_RETRY_AFTER_MS));
  }
}

// --- Concurrency limiter ---

export function pLimit(concurrency: number) {
  let active = 0;
  const queue: (() => void)[] = [];

  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= concurrency) {
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

// --- GitHub API fetch ---

// Share the read cooldown without replaying non-idempotent writes.
export async function githubWrite(url: string, init: RequestInit): Promise<Response> {
  await waitForCooldown('github');
  const response = await fetch(url, init);
  if (response.status === 429 || response.status === 403 || response.status === 503) {
    const wait = parseRetryAfterMs(response.headers.get('retry-after'));
    if (wait || response.status === 429) triggerCooldown('github', wait || BASE_DELAY);
  }
  return response;
}

function resolveGitHubUrl(path: string): string {
  return path.startsWith('https://') ? path : `https://api.github.com${path}`;
}

async function githubRequest(
  url: string,
  method: 'GET' | 'HEAD' | 'POST',
  allowNotFound: boolean,
  body?: string,
): Promise<Response | null> {
  let lastError: SyncError | undefined;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    await waitForCooldown('github');
    const token = getGitHubToken();

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body,
      });
    } catch (err) {
      lastError = wrapError(err, 'GITHUB_API', 'Network error calling GitHub API');
      if (attempt === MAX_RETRIES) break;
      await sleep(BASE_DELAY * 2 ** attempt);
      continue;
    }

    if (allowNotFound && res.status === 404) return null;
    if (res.ok) return res;

    if (res.status === 403) {
      const remaining = res.headers.get('x-ratelimit-remaining');
      if (remaining === '0') {
        const resetAt = res.headers.get('x-ratelimit-reset');
        const resetDate = resetAt ? new Date(Number(resetAt) * 1000).toISOString() : 'unknown';
        throw new SyncError(
          'GITHUB_RATE_LIMIT',
          `GitHub API rate limit exceeded, resets at ${resetDate}`,
          'Wait for rate limit reset or use a token with higher limits',
        );
      }

      const retryAfterHeader = res.headers.get('retry-after');
      let isSecondary = Boolean(retryAfterHeader?.trim());
      if (!isSecondary && method !== 'HEAD') {
        const bodyText = await res.text().catch(() => '');
        isSecondary = /secondary rate limit|abuse detection/i.test(bodyText);
      }

      if (isSecondary) {
        const backoff = BASE_DELAY * 2 ** attempt;
        const retryMs = parseRetryAfterMs(retryAfterHeader);
        triggerCooldown('github', Math.max(backoff, retryMs));
        lastError = new SyncError(
          'GITHUB_API',
          `GitHub API ${res.status}: ${res.statusText} (${url})`,
          'Check token permissions and API status',
          { retryable: true },
        );
        if (attempt === MAX_RETRIES) break;
        continue;
      }
    }

    const retryable = RETRYABLE.has(res.status);
    lastError = new SyncError(
      'GITHUB_API',
      `GitHub API ${res.status}: ${res.statusText} (${url})`,
      'Check token permissions and API status',
      { retryable },
    );

    if (res.status === 429) {
      const backoff = BASE_DELAY * 2 ** attempt;
      const retryMs = parseRetryAfterMs(res.headers.get('retry-after'));
      triggerCooldown('github', Math.max(backoff, retryMs));
      if (attempt === MAX_RETRIES) break;
      continue;
    }

    if (!retryable || attempt === MAX_RETRIES) break;
    await sleep(BASE_DELAY * 2 ** attempt);
  }

  throw lastError!;
}

export async function fetchGitHub<T>(path: string): Promise<T | null> {
  const res = await githubRequest(resolveGitHubUrl(path), 'GET', true);
  if (!res) return null;
  return res.json() as Promise<T>;
}

/** Check GitHub resource existence via HEAD without fetching or parsing a response body. */
export async function headGitHub(path: string): Promise<boolean> {
  const res = await githubRequest(resolveGitHubUrl(path), 'HEAD', true);
  return res !== null;
}

/** Execute a GitHub GraphQL read query with the shared retry and cooldown policy. */
export async function fetchGitHubGraphQL<T>(
  query: string,
  variables?: Record<string, unknown>,
): Promise<T | null> {
  const payload = variables ? JSON.stringify({ query, variables }) : JSON.stringify({ query });
  const res = await githubRequest('https://api.github.com/graphql', 'POST', false, payload);
  const json = (await res!.json()) as { data?: T; errors?: Array<{ message?: string }> };
  if (!json || typeof json !== 'object' || !json.data) return null;
  return json.data;
}

/** Paginated GitHub API fetch — follows Link: <next> headers. */
export async function fetchGitHubPaginated<T>(path: string): Promise<T[]> {
  const results: T[] = [];
  let url: string | null = resolveGitHubUrl(path);

  while (url) {
    const res = await githubRequest(url, 'GET', false);
    const data = (await res!.json()) as T[];
    results.push(...data);

    // Parse Link header for next page (restrict to the GitHub API origin to prevent token leakage)
    const link: string | null = res!.headers.get('link');
    url = null;
    if (link) {
      const match: RegExpMatchArray | null = link.match(/<([^>]+)>;\s*rel="next"/);
      if (match) {
        try {
          const nextUrl = new URL(match[1]);
          if (nextUrl.origin === 'https://api.github.com') {
            url = nextUrl.toString();
          }
        } catch {
          // Ignore malformed Link URLs
        }
      }
    }
  }

  return results;
}

// --- npm registry fetch ---

export async function fetchNpm<T>(url: string): Promise<T | null> {
  let lastError: SyncError | undefined;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    await waitForCooldown('npm');

    let res: Response;
    try {
      res = await fetch(url, {
        headers: { Accept: 'application/vnd.npm.install.v1+json' },
      });
    } catch (err) {
      lastError = wrapError(err, 'NPM_API', 'Network error calling npm registry');
      if (attempt === MAX_RETRIES) break;
      await sleep(BASE_DELAY * 2 ** attempt);
      continue;
    }

    if (res.status === 404) return null;
    if (res.ok) return res.json() as Promise<T>;

    const retryable = RETRYABLE.has(res.status);
    lastError = new SyncError(
      'NPM_API',
      `npm API ${res.status}: ${res.statusText} (${url})`,
      'The package may not exist or npm may be rate-limiting',
      { retryable },
    );

    if (res.status === 429) {
      const backoff = BASE_DELAY * 2 ** attempt;
      const retryMs = parseRetryAfterMs(res.headers.get('retry-after'));
      triggerCooldown('npm', Math.max(backoff, retryMs));
      if (attempt === MAX_RETRIES) break;
      continue;
    }

    if (!retryable || attempt === MAX_RETRIES) break;
    await sleep(BASE_DELAY * 2 ** attempt);
  }

  throw lastError!;
}
