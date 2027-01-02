import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import {
  pLimit,
  githubWrite,
  fetchGitHub,
  fetchGitHubGraphQL,
  headGitHub,
  fetchGitHubPaginated,
  fetchNpm,
  resetCooldowns,
  parseRetryAfterMs,
  MAX_RETRY_AFTER_MS,
} from '../src/fetch.js';

vi.mock('../src/auth.js', () => ({ getGitHubToken: () => 'test-token' }));

// Use fake timers for the entire file to handle throttle + retry delays
beforeAll(() => { vi.useFakeTimers(); });
afterAll(() => { vi.useRealTimers(); });

let mockFetch: ReturnType<typeof vi.fn>;

it.each([[429, 1000], [403, 0], [503, 0]])('handles %i without retry-after', async (status, delay) => {
  mockFetch.mockResolvedValueOnce(new Response(null, { status }))
    .mockResolvedValueOnce(new Response(null, { status: 201 }));
  const start = Date.now();
  await githubWrite('https://example.org', { method: 'POST' });
  await flush(githubWrite('https://example.org', { method: 'POST' }));
  expect(Date.now() - start).toBe(delay);
});

it('defers writes after a throttle and never replays the original POST', async () => {
  mockFetch.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '2' } }))
    .mockResolvedValueOnce(new Response(null, { status: 201 }));
  const write = () => githubWrite('https://example.org/issues', { method: 'POST' });
  expect((await write()).status).toBe(429);
  const next = write();
  await vi.advanceTimersByTimeAsync(1999);
  expect(mockFetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect((await next).status).toBe(201);
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

beforeEach(async () => {
  mockFetch = vi.fn();
  vi.stubGlobal('fetch', mockFetch);
  resetCooldowns();
  await vi.runAllTimersAsync();
});

/** Start an async operation, flush all fake timers, then await the result. */
async function flush<T>(p: Promise<T>): Promise<T> {
  // Prevent "unhandled rejection" while we advance timers —
  // the rejection still propagates via `return p`.
  p.catch(() => {});
  await vi.runAllTimersAsync();
  return p;
}

// ---------------------------------------------------------------------------
// pLimit
// ---------------------------------------------------------------------------

describe('pLimit', () => {
  it('runs tasks sequentially with concurrency 1', async () => {
    const limit = pLimit(1);
    const events: string[] = [];

    const task = (id: number) => limit(async () => {
      events.push(`start-${id}`);
      await new Promise(r => setTimeout(r, 10));
      events.push(`end-${id}`);
      return id;
    });

    const promises = [task(1), task(2)];
    await vi.runAllTimersAsync();
    const results = await Promise.all(promises);

    expect(results).toEqual([1, 2]);
    expect(events).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
  });

  it('runs up to N tasks concurrently', async () => {
    const limit = pLimit(3);
    let concurrent = 0;
    let maxConcurrent = 0;

    const task = () => limit(async () => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise(r => setTimeout(r, 10));
      concurrent--;
    });

    const promises = [task(), task(), task(), task()];
    await vi.runAllTimersAsync();
    await Promise.all(promises);

    expect(maxConcurrent).toBe(3);
  });

  it('releases slot when task throws', async () => {
    const limit = pLimit(1);

    const p1 = limit(async () => { throw new Error('fail'); });
    p1.catch(() => {}); // prevent unhandled rejection before timers advance
    const p2 = limit(async () => 'ok');

    await vi.runAllTimersAsync();
    await expect(p1).rejects.toThrow('fail');
    expect(await p2).toBe('ok');
  });

  it('forwards return values', async () => {
    const limit = pLimit(2);
    const result = await limit(async () => 42);
    expect(result).toBe(42);
  });
});

// ---------------------------------------------------------------------------
// fetchGitHub
// ---------------------------------------------------------------------------

describe('fetchGitHub', () => {
  it('returns parsed JSON on 200', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: 1 }), { status: 200 }));
    const result = await flush(fetchGitHub('/test'));
    expect(result).toEqual({ data: 1 });
  });

  it('returns null on 404', async () => {
    mockFetch.mockResolvedValueOnce(new Response('', { status: 404 }));
    const result = await flush(fetchGitHub('/test'));
    expect(result).toBeNull();
  });

  it('throws GITHUB_RATE_LIMIT on 403 with x-ratelimit-remaining: 0', async () => {
    mockFetch.mockResolvedValueOnce(new Response('', {
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' },
    }));
    try {
      await flush(fetchGitHub('/test'));
      expect.fail('should throw');
    } catch (err: any) {
      expect(err.code).toBe('GITHUB_RATE_LIMIT');
      expect(err.message).toContain('2023');
    }
  });

  it('shows unknown when x-ratelimit-reset header is absent', async () => {
    mockFetch.mockResolvedValueOnce(new Response('', {
      status: 403,
      headers: { 'x-ratelimit-remaining': '0' },
    }));
    try {
      await flush(fetchGitHub('/test'));
      expect.fail('should throw');
    } catch (err: any) {
      expect(err.code).toBe('GITHUB_RATE_LIMIT');
      expect(err.message).toContain('unknown');
    }
  });

  it('throws GITHUB_API on 403 without rate limit', async () => {
    mockFetch.mockResolvedValueOnce(new Response('', { status: 403, statusText: 'Forbidden' }));
    try {
      await flush(fetchGitHub('/test'));
      expect.fail('should throw');
    } catch (err: any) {
      expect(err.code).toBe('GITHUB_API');
    }
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('retries on 429 then succeeds', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response('', { status: 429, statusText: 'Too Many' }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const result = await flush(fetchGitHub('/test'));
    expect(result).toEqual({ ok: true });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it.each([500, 502, 503, 504])('retries on %i then succeeds', async (status) => {
    mockFetch
      .mockResolvedValueOnce(new Response('', { status, statusText: 'Error' }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const result = await flush(fetchGitHub('/test'));
    expect(result).toEqual({ ok: true });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('does NOT retry on 400', async () => {
    mockFetch.mockResolvedValueOnce(new Response('', { status: 400, statusText: 'Bad Request' }));
    try {
      await flush(fetchGitHub('/test'));
      expect.fail('should throw');
    } catch (err: any) {
      expect(err.code).toBe('GITHUB_API');
    }
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('does NOT retry on 401', async () => {
    mockFetch.mockResolvedValueOnce(new Response('', { status: 401, statusText: 'Unauthorized' }));
    try {
      await flush(fetchGitHub('/test'));
      expect.fail('should throw');
    } catch (err: any) {
      expect(err.code).toBe('GITHUB_API');
    }
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('respects retry-after header', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '5' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const result = await flush(fetchGitHub('/test'));
    expect(result).toEqual({ ok: true });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('throws after MAX_RETRIES on retryable errors', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response('', { status: 500, statusText: 'Error' }))
      .mockResolvedValueOnce(new Response('', { status: 500, statusText: 'Error' }))
      .mockResolvedValueOnce(new Response('', { status: 500, statusText: 'Error' }))
      .mockResolvedValueOnce(new Response('', { status: 500, statusText: 'Error' }));
    try {
      await flush(fetchGitHub('/test'));
      expect.fail('should throw');
    } catch (err: any) {
      expect(err.code).toBe('GITHUB_API');
    }
    expect(mockFetch).toHaveBeenCalledTimes(4); // initial + 3 retries
  });

  it('throws on network error after MAX_RETRIES', async () => {
    mockFetch
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockRejectedValueOnce(new Error('ECONNREFUSED'));
    try {
      await flush(fetchGitHub('/test'));
      expect.fail('should throw');
    } catch (err: any) {
      expect(err.code).toBe('GITHUB_API');
    }
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('prepends GitHub API URL to relative paths', async () => {
    mockFetch.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await flush(fetchGitHub('/repos/test'));
    expect(mockFetch.mock.calls[0][0]).toBe('https://api.github.com/repos/test');
  });

  it('passes through absolute URLs', async () => {
    mockFetch.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await flush(fetchGitHub('https://api.github.com/custom'));
    expect(mockFetch.mock.calls[0][0]).toBe('https://api.github.com/custom');
  });

  it('sends correct headers', async () => {
    mockFetch.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await flush(fetchGitHub('/test'));
    const headers = mockFetch.mock.calls[0][1].headers;
    expect(headers.Authorization).toBe('Bearer test-token');
    expect(headers.Accept).toBe('application/vnd.github+json');
    expect(headers['X-GitHub-Api-Version']).toBe('2022-11-28');
  });
});

// ---------------------------------------------------------------------------
// fetchGitHubPaginated
// ---------------------------------------------------------------------------

describe('fetchGitHubPaginated', () => {
  it('returns items from single page', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify([{ id: 1 }]), { status: 200 }));
    const result = await flush(fetchGitHubPaginated('/test'));
    expect(result).toEqual([{ id: 1 }]);
  });

  it('follows Link next header across pages', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response(JSON.stringify([{ id: 1 }]), {
        status: 200,
        headers: { link: '<https://api.github.com/test?page=2>; rel="next"' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{ id: 2 }]), { status: 200 }));
    const result = await flush(fetchGitHubPaginated('/test'));
    expect(result).toEqual([{ id: 1 }, { id: 2 }]);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('throws on non-OK response', async () => {
    mockFetch.mockResolvedValueOnce(new Response('', { status: 403, statusText: 'Forbidden' }));
    try {
      await flush(fetchGitHubPaginated('/test'));
      expect.fail('should throw');
    } catch (err: any) {
      expect(err.code).toBe('GITHUB_API');
    }
  });

  it('works with absolute URL', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }));
    await flush(fetchGitHubPaginated('https://api.github.com/custom'));
    expect(mockFetch.mock.calls[0][0]).toBe('https://api.github.com/custom');
  });
});

// ---------------------------------------------------------------------------
// fetchNpm
// ---------------------------------------------------------------------------

describe('fetchNpm', () => {
  it('returns parsed JSON on 200', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ name: 'test' }), { status: 200 }));
    const result = await flush(fetchNpm('https://registry.npmjs.org/test'));
    expect(result).toEqual({ name: 'test' });
  });

  it('returns null on 404', async () => {
    mockFetch.mockResolvedValueOnce(new Response('', { status: 404 }));
    const result = await flush(fetchNpm('https://registry.npmjs.org/test'));
    expect(result).toBeNull();
  });

  it('retries on 429', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response('', { status: 429, statusText: 'Too Many' }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const result = await flush(fetchNpm('https://registry.npmjs.org/test'));
    expect(result).toEqual({ ok: true });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('does NOT retry on 400', async () => {
    mockFetch.mockResolvedValueOnce(new Response('', { status: 400, statusText: 'Bad' }));
    try {
      await flush(fetchNpm('https://registry.npmjs.org/test'));
      expect.fail('should throw');
    } catch (err: any) {
      expect(err.code).toBe('NPM_API');
    }
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('throws after MAX_RETRIES exhausted', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response('', { status: 500, statusText: 'Error' }))
      .mockResolvedValueOnce(new Response('', { status: 500, statusText: 'Error' }))
      .mockResolvedValueOnce(new Response('', { status: 500, statusText: 'Error' }))
      .mockResolvedValueOnce(new Response('', { status: 500, statusText: 'Error' }));
    try {
      await flush(fetchNpm('https://registry.npmjs.org/test'));
      expect.fail('should throw');
    } catch (err: any) {
      expect(err.code).toBe('NPM_API');
    }
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('throws on network error after retries', async () => {
    mockFetch
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockRejectedValueOnce(new Error('ECONNREFUSED'));
    try {
      await flush(fetchNpm('https://registry.npmjs.org/test'));
      expect.fail('should throw');
    } catch (err: any) {
      expect(err.code).toBe('NPM_API');
    }
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('sends npm Accept header', async () => {
    mockFetch.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await flush(fetchNpm('https://registry.npmjs.org/test'));
    expect(mockFetch.mock.calls[0][1].headers.Accept).toBe('application/vnd.npm.install.v1+json');
  });

  it('dispatches concurrent npm requests immediately without 400ms serial delay', async () => {
    const startTimes: number[] = [];
    mockFetch.mockImplementation(async () => {
      startTimes.push(Date.now());
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const t0 = Date.now();
    await Promise.all([
      fetchNpm('https://registry.npmjs.org/a'),
      fetchNpm('https://registry.npmjs.org/b'),
      fetchNpm('https://registry.npmjs.org/c'),
    ]);

    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(startTimes).toEqual([t0, t0, t0]);
  });

  it('pauses sibling npm callers until Retry-After cooldown expires on 429', async () => {
    const callTimes: number[] = [];
    mockFetch
      .mockImplementationOnce(async () => {
        callTimes.push(Date.now());
        return new Response('', { status: 429, headers: { 'retry-after': '3' } });
      })
      .mockImplementation(async () => {
        callTimes.push(Date.now());
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });

    const t0 = Date.now();
    const p1 = fetchNpm('https://registry.npmjs.org/first');
    // Allow p1's 429 response microtasks to settle and set cooldown
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const p2 = fetchNpm('https://registry.npmjs.org/sibling');

    // Sibling must NOT fire immediately during cooldown
    await vi.advanceTimersByTimeAsync(2999);
    expect(callTimes).toHaveLength(1);

    // Once cooldown expires at 3000ms, both p1 retry and sibling proceed
    await vi.advanceTimersByTimeAsync(1);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ ok: true });
    expect(r2).toEqual({ ok: true });
    expect(callTimes).toHaveLength(3);
    expect(callTimes[1] - t0).toBeGreaterThanOrEqual(3000);
    expect(callTimes[2] - t0).toBeGreaterThanOrEqual(3000);
  });
});

// ---------------------------------------------------------------------------
// parseRetryAfterMs
// ---------------------------------------------------------------------------

describe('parseRetryAfterMs', () => {
  it('parses numeric seconds', () => {
    expect(parseRetryAfterMs('5')).toBe(5000);
    expect(parseRetryAfterMs(' 2.5 ')).toBe(2500);
  });

  it('parses future HTTP-date values', () => {
    const target = Math.ceil((Date.now() + 4000) / 1000) * 1000;
    const future = new Date(target).toUTCString();
    expect(parseRetryAfterMs(future)).toBe(target - Date.now());
  });

  it('returns 0 for null, empty, zero, negative, past, or invalid values', () => {
    expect(parseRetryAfterMs(null)).toBe(0);
    expect(parseRetryAfterMs('')).toBe(0);
    expect(parseRetryAfterMs('   ')).toBe(0);
    expect(parseRetryAfterMs('0')).toBe(0);
    expect(parseRetryAfterMs('-5')).toBe(0);
    expect(parseRetryAfterMs('NaN')).toBe(0);
    expect(parseRetryAfterMs('Infinity')).toBe(0);
    expect(parseRetryAfterMs('not-a-date')).toBe(0);
    expect(parseRetryAfterMs('5abc')).toBe(0);
    const past = new Date(Date.now() - 5000).toUTCString();
    expect(parseRetryAfterMs(past)).toBe(0);
  });

  it('[14029ca9] clamps unbounded numeric and far-future HTTP-date values to MAX_RETRY_AFTER_MS', () => {
    expect(parseRetryAfterMs('999999999')).toBe(MAX_RETRY_AFTER_MS);
    expect(parseRetryAfterMs('2147483648')).toBe(MAX_RETRY_AFTER_MS);
    expect(parseRetryAfterMs('9'.repeat(400))).toBe(MAX_RETRY_AFTER_MS);
    expect(parseRetryAfterMs('Wed, 01 Jan 2099 00:00:00 GMT')).toBe(MAX_RETRY_AFTER_MS);
  });
});

describe('[14029ca9] bounded Retry-After cooldown & retry limits', () => {
  it('clamps oversized 429 Retry-After on fetchGitHub without timer overflow or spin', async () => {
    const callTimes: number[] = [];
    mockFetch
      .mockImplementationOnce(async () => {
        callTimes.push(Date.now());
        return new Response('', { status: 429, headers: { 'retry-after': '9999999999' } });
      })
      .mockImplementationOnce(async () => {
        callTimes.push(Date.now());
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });

    const t0 = Date.now();
    const p = fetchGitHub('/clamped-429');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(MAX_RETRY_AFTER_MS - 1);
    expect(callTimes).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toEqual({ ok: true });
    expect(callTimes).toHaveLength(2);
    expect(callTimes[1] - t0).toBe(MAX_RETRY_AFTER_MS);
  });

  it('clamps far-future HTTP-date Retry-After on 403 secondary rate limit and bounds retries', async () => {
    const farFuture = 'Wed, 01 Jan 2099 00:00:00 GMT';
    mockFetch
      .mockResolvedValueOnce(new Response('', { status: 403, headers: { 'retry-after': farFuture } }))
      .mockResolvedValueOnce(new Response('', { status: 403, headers: { 'retry-after': farFuture } }))
      .mockResolvedValueOnce(new Response('', { status: 403, headers: { 'retry-after': farFuture } }))
      .mockResolvedValueOnce(new Response('', { status: 403, headers: { 'retry-after': farFuture } }));

    const t0 = Date.now();
    await expect(flush(fetchGitHub('/clamped-date'))).rejects.toMatchObject({ code: 'GITHUB_API' });
    expect(mockFetch).toHaveBeenCalledTimes(4);
    expect(Date.now() - t0).toBe(3 * MAX_RETRY_AFTER_MS);
  });

  it('clamps oversized 429 Retry-After on fetchNpm', async () => {
    const callTimes: number[] = [];
    mockFetch
      .mockImplementationOnce(async () => {
        callTimes.push(Date.now());
        return new Response('', { status: 429, headers: { 'retry-after': '9999999999' } });
      })
      .mockImplementationOnce(async () => {
        callTimes.push(Date.now());
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });

    const t0 = Date.now();
    const result = await flush(fetchNpm('https://registry.npmjs.org/clamped'));
    expect(result).toEqual({ ok: true });
    expect(callTimes).toHaveLength(2);
    expect(callTimes[1] - t0).toBe(MAX_RETRY_AFTER_MS);
  });

  it('clamps oversized 503 Retry-After on githubWrite cooldown', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'retry-after': '9999999999' } }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));

    const t0 = Date.now();
    expect((await githubWrite('https://example.org/issues', { method: 'POST' })).status).toBe(503);
    const next = await flush(githubWrite('https://example.org/issues', { method: 'POST' }));
    expect(next.status).toBe(201);
    expect(Date.now() - t0).toBe(MAX_RETRY_AFTER_MS);
  });
});

// ---------------------------------------------------------------------------
// Concurrency, reactive cooldown, paginated retry & headGitHub
// ---------------------------------------------------------------------------

describe('concurrency & reactive cooldown (github)', () => {
  it('dispatches concurrent fetchGitHub requests immediately without 100ms serial delay', async () => {
    const startTimes: number[] = [];
    mockFetch.mockImplementation(async () => {
      startTimes.push(Date.now());
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const t0 = Date.now();
    await Promise.all([fetchGitHub('/a'), fetchGitHub('/b'), fetchGitHub('/c')]);

    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(startTimes).toEqual([t0, t0, t0]);
  });

  it('pauses sibling GitHub callers until Retry-After cooldown expires on 429', async () => {
    const callTimes: number[] = [];
    mockFetch
      .mockImplementationOnce(async () => {
        callTimes.push(Date.now());
        return new Response('', { status: 429, headers: { 'retry-after': '4' } });
      })
      .mockImplementation(async () => {
        callTimes.push(Date.now());
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });

    const t0 = Date.now();
    const p1 = fetchGitHub('/first');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const p2 = fetchGitHub('/sibling');

    await vi.advanceTimersByTimeAsync(3999);
    expect(callTimes).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ ok: true });
    expect(r2).toEqual({ ok: true });
    expect(callTimes).toHaveLength(3);
    expect(callTimes[1] - t0).toBeGreaterThanOrEqual(4000);
    expect(callTimes[2] - t0).toBeGreaterThanOrEqual(4000);
  });

  it('retries 403 secondary rate limit with retry-after and advances cooldown', async () => {
    const callTimes: number[] = [];
    mockFetch
      .mockImplementationOnce(async () => {
        callTimes.push(Date.now());
        return new Response('You have exceeded a secondary rate limit.', {
          status: 403,
          headers: { 'x-ratelimit-remaining': '42', 'retry-after': '2' },
        });
      })
      .mockImplementationOnce(async () => {
        callTimes.push(Date.now());
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });

    const t0 = Date.now();
    const result = await flush(fetchGitHub('/secondary'));
    expect(result).toEqual({ ok: true });
    expect(callTimes).toHaveLength(2);
    expect(callTimes[1] - t0).toBeGreaterThanOrEqual(2000);
  });

  it('retries 403 secondary rate limit detected from response body without retry-after', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response('You have triggered an abuse detection mechanism', {
        status: 403,
        headers: { 'x-ratelimit-remaining': '42' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const result = await flush(fetchGitHub('/abuse'));
    expect(result).toEqual({ ok: true });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('retries fetchGitHubPaginated on 429 and 503 and preserves Link origin validation', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '1' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{ id: 1 }]), {
        status: 200,
        headers: { link: '<https://api.github.com/items?page=2>; rel="next"' },
      }))
      .mockResolvedValueOnce(new Response('', { status: 503, statusText: 'Unavailable' }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{ id: 2 }]), {
        status: 200,
        // Untrusted origin must be ignored so token is never leaked
        headers: { link: '<https://evil.example.com/items?page=3>; rel="next"' },
      }));

    const result = await flush(fetchGitHubPaginated('/items'));
    expect(result).toEqual([{ id: 1 }, { id: 2 }]);
    expect(mockFetch).toHaveBeenCalledTimes(4);
    expect(mockFetch.mock.calls.every(([u]) => String(u).startsWith('https://api.github.com/'))).toBe(true);
  });

  it('ignores malformed Link headers in fetchGitHubPaginated', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify([{ id: 1 }]), {
      status: 200,
      headers: { link: '<not a valid url>; rel="next"' },
    }));

    const result = await flush(fetchGitHubPaginated('/items'));
    expect(result).toEqual([{ id: 1 }]);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('does not shorten an active cooldown when a shorter Retry-After arrives', async () => {
    const callTimes: number[] = [];
    mockFetch
      .mockImplementationOnce(async () => {
        callTimes.push(Date.now());
        return new Response('', { status: 429, headers: { 'retry-after': '10' } });
      })
      .mockImplementationOnce(async () => {
        callTimes.push(Date.now());
        return new Response('', { status: 429, headers: { 'retry-after': '1' } });
      })
      .mockImplementation(async () => {
        callTimes.push(Date.now());
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });

    const t0 = Date.now();
    const p1 = fetchGitHub('/long');
    const p2 = fetchGitHub('/short');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(9999);
    expect(callTimes).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([p1, p2]);
    expect(callTimes[2] - t0).toBeGreaterThanOrEqual(10000);
  });

  it('throws GITHUB_API after exhausting retries on 429 and secondary 403', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '1' } }))
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '1' } }))
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '1' } }))
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '1' } }));
    await expect(flush(fetchGitHub('/rl-exhaust'))).rejects.toMatchObject({ code: 'GITHUB_API' });
    expect(mockFetch).toHaveBeenCalledTimes(4);

    mockFetch.mockReset();
    resetCooldowns();
    mockFetch
      .mockResolvedValueOnce(new Response('secondary rate limit', { status: 403, headers: { 'x-ratelimit-remaining': '10' } }))
      .mockResolvedValueOnce(new Response('secondary rate limit', { status: 403, headers: { 'x-ratelimit-remaining': '10' } }))
      .mockResolvedValueOnce(new Response('secondary rate limit', { status: 403, headers: { 'x-ratelimit-remaining': '10' } }))
      .mockResolvedValueOnce(new Response('secondary rate limit', { status: 403, headers: { 'x-ratelimit-remaining': '10' } }));
    await expect(flush(fetchGitHub('/sec-exhaust'))).rejects.toMatchObject({ code: 'GITHUB_API' });
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('treats 403 as non-retryable if reading response body rejects', async () => {
    const res = new Response('', { status: 403, statusText: 'Forbidden' });
    res.text = () => Promise.reject(new Error('stream error'));
    mockFetch.mockResolvedValueOnce(res);

    await expect(flush(fetchGitHub('/forbidden-bad-body'))).rejects.toMatchObject({ code: 'GITHUB_API' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('throws NPM_API after exhausting retries on 429', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '1' } }))
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '1' } }))
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '1' } }))
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '1' } }));
    await expect(flush(fetchNpm('https://registry.npmjs.org/rl-exhaust'))).rejects.toMatchObject({ code: 'NPM_API' });
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });
});

describe('headGitHub', () => {
  it('sends HEAD request and returns true on 200 without reading body', async () => {
    const jsonSpy = vi.fn();
    const res = new Response(null, { status: 200 });
    res.json = jsonSpy;
    mockFetch.mockResolvedValueOnce(res);

    const exists = await flush(headGitHub('/repos/org/repo/contents/Dockerfile'));
    expect(exists).toBe(true);
    expect(mockFetch.mock.calls[0][0]).toBe('https://api.github.com/repos/org/repo/contents/Dockerfile');
    expect(mockFetch.mock.calls[0][1].method).toBe('HEAD');
    expect(mockFetch.mock.calls[0][1].headers.Authorization).toBe('Bearer test-token');
    expect(jsonSpy).not.toHaveBeenCalled();
  });

  it('returns false on 404', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    const exists = await flush(headGitHub('/repos/org/repo/contents/Dockerfile'));
    expect(exists).toBe(false);
  });

  it('throws GITHUB_RATE_LIMIT on 403 with x-ratelimit-remaining: 0', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, {
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' },
    }));
    try {
      await flush(headGitHub('/repos/org/repo/contents/Dockerfile'));
      expect.fail('should throw');
    } catch (err: any) {
      expect(err.code).toBe('GITHUB_RATE_LIMIT');
    }
  });

  it('retries on 429 and 502 then returns true', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '1' } }))
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const exists = await flush(headGitHub('/repos/org/repo/contents/Dockerfile'));
    expect(exists).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
});

// ---------------------------------------------------------------------------
// fetchGitHubGraphQL
// ---------------------------------------------------------------------------

describe('fetchGitHubGraphQL', () => {
  it('posts GraphQL query with JSON content-type and returns data', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: { r0: { dockerfile: { __typename: 'Blob' } } } }), { status: 200 }),
    );
    const data = await flush(fetchGitHubGraphQL<{ r0: unknown }>('query { r0: viewer { login } }', { n: 1 }));
    expect(data).toEqual({ r0: { dockerfile: { __typename: 'Blob' } } });
    expect(mockFetch.mock.calls[0][0]).toBe('https://api.github.com/graphql');
    expect(mockFetch.mock.calls[0][1].method).toBe('POST');
    expect(mockFetch.mock.calls[0][1].headers['Content-Type']).toBe('application/json');
  });

  it('returns null when response JSON lacks data', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ errors: [{ message: 'bad query' }] }), { status: 200 }),
    );
    const data = await flush(fetchGitHubGraphQL('query { bad }'));
    expect(data).toBeNull();
  });
});
