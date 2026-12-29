import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getNpmPackageInfo } from '../../src/providers/npm.js';

describe('getNpmPackageInfo', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('requests /latest and maps package info for published package', async () => {
    const mockResponse = {
      name: '@mcptoolshop/registry-stats',
      version: '1.2.4',
      modified: '2026-01-15T00:00:00Z',
    };

    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify(mockResponse), { status: 200 }),
    );

    const result = await getNpmPackageInfo('@mcptoolshop/registry-stats');
    expect(result).toEqual({
      name: '@mcptoolshop/registry-stats',
      latestVersion: '1.2.4',
      lastPublished: '2026-01-15T00:00:00Z',
    });
    expect(vi.mocked(globalThis.fetch).mock.calls[0][0]).toBe(
      'https://registry.npmjs.org/%40mcptoolshop%2Fregistry-stats/latest',
    );
  });

  it('returns null for unpublished scoped package (404)', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response('Not Found', { status: 404 }),
    );

    const result = await getNpmPackageInfo('@mcptoolshop/nonexistent');
    expect(result).toBeNull();
    expect(vi.mocked(globalThis.fetch).mock.calls[0][0]).toBe(
      'https://registry.npmjs.org/%40mcptoolshop%2Fnonexistent/latest',
    );
  });

  it('returns null if version field is missing', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ name: 'test' }), {
        status: 200,
      }),
    );

    const result = await getNpmPackageInfo('test');
    expect(result).toBeNull();
  });

  it('returns empty string for lastPublished when modified field is absent', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ name: 'test', version: '1.0.0' }), {
        status: 200,
      }),
    );

    const result = await getNpmPackageInfo('test');
    expect(result!.lastPublished).toBe('');
  });

  it('encodes scoped package names correctly on /latest endpoint', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({
        name: '@scope/pkg',
        version: '1.0.0',
        modified: '2026-01-01',
      }), { status: 200 }),
    );

    await getNpmPackageInfo('@scope/pkg');
    const calledUrl = vi.mocked(globalThis.fetch).mock.calls[0][0] as string;
    expect(calledUrl).toBe('https://registry.npmjs.org/%40scope%2Fpkg/latest');
  });

  it('encodes package names with special characters on /latest endpoint', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response('Not Found', { status: 404 }),
    );

    await getNpmPackageInfo('@my-scope/my.pkg');
    const calledUrl = vi.mocked(globalThis.fetch).mock.calls[0][0] as string;
    expect(calledUrl).toBe('https://registry.npmjs.org/%40my-scope%2Fmy.pkg/latest');
  });
});
