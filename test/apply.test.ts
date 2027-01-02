import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { apply } from '../src/apply.js';
import { fetchGitHub } from '../src/fetch.js';
import type { PlanResult, SyncConfig } from '../src/types.js';

vi.mock('../src/fetch.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/fetch.js')>(),
  fetchGitHub: vi.fn(),
}));
vi.mock('../src/auth.js', () => ({ getGitHubToken: () => 'test-token-123' }));

const config: SyncConfig = {
  org: 'test-org',
  exclude: [],
  targets: { npm: { enabled: true }, ghcr: { enabled: true } },
};

function makePlan(overrides?: Partial<PlanResult>): PlanResult {
  return {
    org: 'test-org',
    generatedAt: '2026-01-01T00:00:00Z',
    actions: [],
    summary: { publish: 0, update: 0, scaffold: 0, prune: 0, skip: 0 },
    ...overrides,
  };
}

describe('apply', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', vi.fn());
    process.env.GITHUB_TOKEN = 'test-token-123';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.GITHUB_TOKEN;
  });

  it('skips actions with type "skip"', async () => {
    const plan = makePlan({
      actions: [
        {
          type: 'skip',
          target: 'npmjs',
          repo: 'my-tool',
          details: 'Up to date',
          risk: 'low',
          skipReason: 'current',
        },
      ],
      summary: { publish: 0, update: 0, scaffold: 0, prune: 0, skip: 1 },
    });

    const result = await apply(plan, config);
    expect(result.results).toHaveLength(0);
    expect(result.summary.skipped).toBe(1);
    expect(result.summary.succeeded).toBe(0);
  });

  it('creates issue for publish action', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ html_url: 'https://github.com/test-org/my-tool/issues/1' }), {
        status: 201,
      }),
    );

    const plan = makePlan({
      actions: [
        {
          type: 'publish',
          target: 'npmjs',
          repo: 'my-tool',
          toVersion: '1.0.0',
          details: 'Not yet published',
          risk: 'medium',
        },
      ],
      summary: { publish: 1, update: 0, scaffold: 0, prune: 0, skip: 0 },
    });

    const result = await apply(plan, config);
    expect(result.results).toHaveLength(1);
    expect(result.results[0].success).toBe(true);
    expect(result.results[0].url).toBe('https://github.com/test-org/my-tool/issues/1');
    expect(result.summary.succeeded).toBe(1);

    const call = vi.mocked(globalThis.fetch).mock.calls[0];
    expect(call[0]).toBe('https://api.github.com/repos/test-org/my-tool/issues');
    const body = JSON.parse(call[1]!.body as string);
    expect(body.title).toContain('Publish');
    expect(body.labels).toEqual(['registry-sync']);
  });

  it('creates issue for update action with version info', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ html_url: 'https://github.com/test-org/my-tool/issues/2' }), {
        status: 201,
      }),
    );

    const plan = makePlan({
      actions: [
        {
          type: 'update',
          target: 'npmjs',
          repo: 'my-tool',
          fromVersion: '1.0.0',
          toVersion: '1.1.0',
          details: 'Published 1.0.0 < repo 1.1.0',
          risk: 'low',
        },
      ],
      summary: { publish: 0, update: 1, scaffold: 0, prune: 0, skip: 0 },
    });

    const result = await apply(plan, config);
    expect(result.results[0].success).toBe(true);

    const body = JSON.parse((vi.mocked(globalThis.fetch).mock.calls[0][1]!.body as string));
    expect(body.title).toContain('1.0.0');
    expect(body.title).toContain('1.1.0');
  });

  // An orphan has no repo, so an issue filed under its package name could only 404.
  it('files a prune issue in the tracking repo the plan names', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ html_url: 'https://github.com/test-org/.github/issues/7' }), {
        status: 201,
      }),
    );

    const plan = makePlan({
      actions: [
        {
          type: 'prune',
          target: 'ghcr',
          repo: 'orphan-pkg',
          issueRepo: '.github',
          details: 'Orphaned ghcr package — no matching repo in the audit; issue goes to .github',
          risk: 'high',
        },
      ],
      summary: { publish: 0, update: 0, scaffold: 0, prune: 1, skip: 0 },
    });

    const result = await apply(plan, config);
    expect(result.results[0]).toMatchObject({ success: true, url: 'https://github.com/test-org/.github/issues/7' });
    expect(result.summary.succeeded).toBe(1);

    const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
    expect(url).toBe('https://api.github.com/repos/test-org/.github/issues');
    const body = JSON.parse(init!.body as string);
    expect(body.title).toBe('registry-sync: Orphaned ghcr package orphan-pkg');
    expect(body.body).toContain('`orphan-pkg` is published to ghcr, but no repository in the audit matches it');
  });

  it('names the repo it called when a prune issue cannot be filed', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(new Response('{}', { status: 404 }));

    const plan = makePlan({
      actions: [
        {
          type: 'prune',
          target: 'ghcr',
          repo: 'orphan-pkg',
          issueRepo: 'registry-tracker',
          details: 'Orphaned ghcr package — no matching repo in the audit; issue goes to registry-tracker',
          risk: 'high',
        },
      ],
      summary: { publish: 0, update: 0, scaffold: 0, prune: 1, skip: 0 },
    });

    const result = await apply(plan, config);
    expect(result.results[0]).toMatchObject({
      success: false,
      error: 'Failed to create issue on test-org/registry-tracker: 404',
    });
    expect(result.summary).toEqual({ succeeded: 0, failed: 1, skipped: 0 });
  });

  it('retries without labels on 422', async () => {
    const mockFetch = vi.mocked(globalThis.fetch);
    // First call returns 422 (label doesn't exist)
    mockFetch.mockResolvedValueOnce(
      new Response('Validation Failed', { status: 422 }),
    );
    // Retry without labels succeeds
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ html_url: 'https://github.com/test-org/my-tool/issues/3' }), {
        status: 201,
      }),
    );

    const plan = makePlan({
      actions: [
        {
          type: 'publish',
          target: 'npmjs',
          repo: 'my-tool',
          toVersion: '1.0.0',
          details: 'Not yet published',
          risk: 'medium',
        },
      ],
      summary: { publish: 1, update: 0, scaffold: 0, prune: 0, skip: 0 },
    });

    const result = await apply(plan, config);
    expect(result.results[0].success).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // Second call should NOT have labels
    const retryBody = JSON.parse(mockFetch.mock.calls[1][1]!.body as string);
    expect(retryBody.labels).toBeUndefined();
  });

  it('reports failure when issue creation fails', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response('Server Error', { status: 500 }),
    );

    const plan = makePlan({
      actions: [
        {
          type: 'publish',
          target: 'npmjs',
          repo: 'my-tool',
          toVersion: '1.0.0',
          details: 'Not published',
          risk: 'medium',
        },
      ],
      summary: { publish: 1, update: 0, scaffold: 0, prune: 0, skip: 0 },
    });

    const result = await apply(plan, config);
    expect(result.results[0].success).toBe(false);
    expect(result.results[0].error).toBeDefined();
    expect(result.summary.failed).toBe(1);
  });

  it('respects --limit option', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ html_url: 'https://github.com/test-org/a/issues/1' }), {
        status: 201,
      }),
    );

    const plan = makePlan({
      actions: [
        { type: 'publish', target: 'npmjs', repo: 'tool-a', details: '', risk: 'medium' },
        { type: 'publish', target: 'npmjs', repo: 'tool-b', details: '', risk: 'medium' },
        { type: 'publish', target: 'npmjs', repo: 'tool-c', details: '', risk: 'medium' },
      ],
      summary: { publish: 3, update: 0, scaffold: 0, prune: 0, skip: 0 },
    });

    const result = await apply(plan, config, undefined, { limit: 1 });
    expect(result.results).toHaveLength(1);
    expect(result.summary.succeeded).toBe(1);
  });

  it('reports progress during apply', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ html_url: 'https://github.com/test-org/a/issues/1' }), {
        status: 201,
      }),
    );

    const plan = makePlan({
      actions: [
        { type: 'publish', target: 'npmjs', repo: 'tool-a', details: '', risk: 'medium' },
        { type: 'publish', target: 'npmjs', repo: 'tool-b', details: '', risk: 'medium' },
      ],
      summary: { publish: 2, update: 0, scaffold: 0, prune: 0, skip: 0 },
    });

    const progress: { current: number; total: number }[] = [];
    await apply(plan, config, (p) => progress.push({ ...p }));
    expect(progress).toEqual([
      { current: 1, total: 2 },
      { current: 2, total: 2 },
    ]);
  });

  // --- scaffold-workflow (createWorkflowPR) path ---

  it('creates workflow PR for scaffold-workflow action', async () => {
    // fetchGitHub mock for getting repo info + ref
    vi.mocked(fetchGitHub)
      .mockResolvedValueOnce({ default_branch: 'main' })
      .mockResolvedValueOnce({ object: { sha: 'abc123' } });
    // Raw fetch for branch creation, file creation, PR creation
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(new Response('', { status: 201 }))
      .mockResolvedValueOnce(new Response('', { status: 201 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ html_url: 'https://github.com/test-org/my-tool/pull/1' }), { status: 201 }),
      );

    const plan = makePlan({
      actions: [
        { type: 'scaffold-workflow', target: 'ghcr', repo: 'my-tool', details: 'No GHCR', risk: 'medium' },
      ],
      summary: { publish: 0, update: 0, scaffold: 1, prune: 0, skip: 0 },
    });

    const result = await apply(plan, config);
    expect(result.results[0].success).toBe(true);
    expect(result.results[0].url).toBe('https://github.com/test-org/my-tool/pull/1');
  });

  it('skips GET /repos/{org}/{repo} when defaultBranch is provided on scaffold-workflow', async () => {
    vi.mocked(fetchGitHub).mockResolvedValueOnce({ object: { sha: 'def456' } });
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(new Response('', { status: 201 }))
      .mockResolvedValueOnce(new Response('', { status: 201 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ html_url: 'https://github.com/test-org/my-tool/pull/9' }), { status: 201 }),
      );

    const plan = makePlan({
      actions: [
        {
          type: 'scaffold-workflow',
          target: 'ghcr',
          repo: 'my-tool',
          defaultBranch: ' develop ',
          details: 'No GHCR',
          risk: 'medium',
        },
      ],
      summary: { publish: 0, update: 0, scaffold: 1, prune: 0, skip: 0 },
    });

    const result = await apply(plan, config);
    expect(result.results[0].success).toBe(true);
    expect(result.results[0].url).toBe('https://github.com/test-org/my-tool/pull/9');
    expect(fetchGitHub).toHaveBeenCalledTimes(1);
    expect(fetchGitHub).toHaveBeenCalledWith('/repos/test-org/my-tool/git/ref/heads/develop');

    const prBody = JSON.parse(vi.mocked(globalThis.fetch).mock.calls[2][1]!.body as string);
    expect(prBody.base).toBe('develop');
  });

  it('[eeb09f5b] encodes valid slash-separated defaultBranch segments safely', async () => {
    vi.mocked(fetchGitHub).mockResolvedValueOnce({ object: { sha: 'def456' } });
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(new Response('', { status: 201 }))
      .mockResolvedValueOnce(new Response('', { status: 201 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ html_url: 'https://github.com/test-org/my-tool/pull/10' }), { status: 201 }),
      );

    const plan = makePlan({
      actions: [
        {
          type: 'scaffold-workflow',
          target: 'ghcr',
          repo: 'my-tool',
          defaultBranch: 'release/v1.0',
          details: 'No GHCR',
          risk: 'medium',
        },
      ],
      summary: { publish: 0, update: 0, scaffold: 1, prune: 0, skip: 0 },
    });

    const result = await apply(plan, config);
    expect(result.results[0].success).toBe(true);
    expect(fetchGitHub).toHaveBeenCalledWith('/repos/test-org/my-tool/git/ref/heads/release/v1.0');
  });

  it.each([
    ['../../repos/victim-org/victim-repo/git/ref/heads/main'],
    ['main/../../issues'],
    ['/main'],
    ['./main'],
    ['main?foo=bar'],
    ['main#frag'],
    ['main%2f..%2fother'],
    ['main branch'],
    ['main\r\nX-Injected: 1'],
    [123 as unknown as string],
  ])('[eeb09f5b] refuses traversal or invalid defaultBranch %p without calling GitHub API', async (badBranch) => {
    const plan = makePlan({
      actions: [
        {
          type: 'scaffold-workflow',
          target: 'ghcr',
          repo: 'my-tool',
          defaultBranch: badBranch,
          details: 'No GHCR',
          risk: 'medium',
        },
      ],
      summary: { publish: 0, update: 0, scaffold: 1, prune: 0, skip: 0 },
    });

    const result = await apply(plan, config);
    expect(fetchGitHub).not.toHaveBeenCalled();
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
    expect(result.summary.failed).toBe(1);
    expect(result.results[0].success).toBe(false);
    expect(result.results[0].error).toMatch(/defaultBranch/);
  });

  it('[eeb09f5b] refuses a traversal default_branch returned by GET /repos/{org}/{repo}', async () => {
    vi.mocked(fetchGitHub).mockResolvedValueOnce({ default_branch: '../../evil' });

    const plan = makePlan({
      actions: [
        {
          type: 'scaffold-workflow',
          target: 'ghcr',
          repo: 'my-tool',
          details: 'No GHCR',
          risk: 'medium',
        },
      ],
      summary: { publish: 0, update: 0, scaffold: 1, prune: 0, skip: 0 },
    });

    const result = await apply(plan, config);
    expect(fetchGitHub).toHaveBeenCalledTimes(1);
    expect(fetchGitHub).toHaveBeenCalledWith('/repos/test-org/my-tool');
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
    expect(result.summary.failed).toBe(1);
    expect(result.results[0].success).toBe(false);
    expect(result.results[0].error).toMatch(/defaultBranch/);
  });

  it('tolerates 422 on branch creation (branch already exists)', async () => {
    vi.mocked(fetchGitHub)
      .mockResolvedValueOnce({ default_branch: 'main' })
      .mockResolvedValueOnce({ object: { sha: 'abc123' } });
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(new Response('', { status: 422 })) // branch exists
      .mockResolvedValueOnce(new Response('', { status: 201 })) // file
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ html_url: 'https://github.com/test-org/tool/pull/2' }), { status: 201 }),
      );

    const plan = makePlan({
      actions: [
        { type: 'scaffold-workflow', target: 'ghcr', repo: 'tool', details: '', risk: 'medium' },
      ],
      summary: { publish: 0, update: 0, scaffold: 1, prune: 0, skip: 0 },
    });

    const result = await apply(plan, config);
    expect(result.results[0].success).toBe(true);
  });

  it('fails when workflow file creation fails', async () => {
    vi.mocked(fetchGitHub)
      .mockResolvedValueOnce({ default_branch: 'main' })
      .mockResolvedValueOnce({ object: { sha: 'abc123' } });
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(new Response('', { status: 201 })) // branch ok
      .mockResolvedValueOnce(new Response('', { status: 500 })); // file fail

    const plan = makePlan({
      actions: [
        { type: 'scaffold-workflow', target: 'ghcr', repo: 'tool', details: '', risk: 'medium' },
      ],
      summary: { publish: 0, update: 0, scaffold: 1, prune: 0, skip: 0 },
    });

    const result = await apply(plan, config);
    expect(result.results[0].success).toBe(false);
    expect(result.results[0].error).toBeDefined();
  });

  it('fails when PR creation fails', async () => {
    vi.mocked(fetchGitHub)
      .mockResolvedValueOnce({ default_branch: 'main' })
      .mockResolvedValueOnce({ object: { sha: 'abc123' } });
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(new Response('', { status: 201 })) // branch
      .mockResolvedValueOnce(new Response('', { status: 201 })) // file
      .mockResolvedValueOnce(new Response('', { status: 500 })); // PR fail

    const plan = makePlan({
      actions: [
        { type: 'scaffold-workflow', target: 'ghcr', repo: 'tool', details: '', risk: 'medium' },
      ],
      summary: { publish: 0, update: 0, scaffold: 1, prune: 0, skip: 0 },
    });

    const result = await apply(plan, config);
    expect(result.results[0].success).toBe(false);
  });

  // --- createIssue edge cases ---

  it('fails with APPLY_FAILED when 422 retry also fails', async () => {
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(new Response('', { status: 422 }))
      .mockResolvedValueOnce(new Response('', { status: 500 }));

    const plan = makePlan({
      actions: [
        { type: 'publish', target: 'npmjs', repo: 'my-tool', details: '', risk: 'medium' },
      ],
      summary: { publish: 1, update: 0, scaffold: 0, prune: 0, skip: 0 },
    });

    const result = await apply(plan, config);
    expect(result.results[0].success).toBe(false);
    expect(result.summary.failed).toBe(1);
  });

  it('issue body for publish contains npm pack instructions', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ html_url: 'https://github.com/test-org/tool/issues/1' }), { status: 201 }),
    );

    const plan = makePlan({
      actions: [
        { type: 'publish', target: 'npmjs', repo: 'tool', toVersion: '1.0.0', details: '', risk: 'medium' },
      ],
      summary: { publish: 1, update: 0, scaffold: 0, prune: 0, skip: 0 },
    });

    await apply(plan, config);
    const body = JSON.parse(vi.mocked(globalThis.fetch).mock.calls[0][1]!.body as string);
    expect(body.body).toContain('npm pack');
    expect(body.body).toContain('registry-sync');
  });

  it('issue body for update contains version info', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ html_url: 'https://github.com/test-org/tool/issues/1' }), { status: 201 }),
    );

    const plan = makePlan({
      actions: [
        { type: 'update', target: 'npmjs', repo: 'tool', fromVersion: '1.0.0', toVersion: '2.0.0', details: '', risk: 'low' },
      ],
      summary: { publish: 0, update: 1, scaffold: 0, prune: 0, skip: 0 },
    });

    await apply(plan, config);
    const body = JSON.parse(vi.mocked(globalThis.fetch).mock.calls[0][1]!.body as string);
    expect(body.body).toContain('1.0.0');
    expect(body.body).toContain('2.0.0');
  });

  it('issue body for prune contains orphaned language', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ html_url: 'https://github.com/test-org/.github/issues/1' }), { status: 201 }),
    );

    const plan = makePlan({
      actions: [
        { type: 'prune', target: 'ghcr', repo: 'pkg', issueRepo: '.github', details: 'Orphaned', risk: 'high' },
      ],
      summary: { publish: 0, update: 0, scaffold: 0, prune: 1, skip: 0 },
    });

    await apply(plan, config);
    const body = JSON.parse(vi.mocked(globalThis.fetch).mock.calls[0][1]!.body as string);
    expect(body.body).toContain('no repository in the audit matches it');
  });

  it('refuses a path-breaking issueRepo instead of building a malicious URL', async () => {
    const mockFetch = vi.mocked(globalThis.fetch);

    const plan = makePlan({
      actions: [
        {
          type: 'prune',
          target: 'ghcr',
          repo: 'pkg',
          issueRepo: '../other-org-repo',
          details: 'Orphaned',
          risk: 'high',
        },
      ],
      summary: { publish: 0, update: 0, scaffold: 0, prune: 1, skip: 0 },
    });

    const result = await apply(plan, config);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(result.summary.failed).toBe(1);
    expect(result.results[0].success).toBe(false);
    expect(result.results[0].error).toMatch(/issueRepo/);
  });

  // --- executeAction dispatch ---

  it('returns undefined for unknown action types', async () => {
    const plan = makePlan({
      actions: [
        { type: 'unknown-action' as any, target: 'npmjs', repo: 'x', details: '', risk: 'low' },
      ],
      summary: { publish: 0, update: 0, scaffold: 0, prune: 0, skip: 0 },
    });

    const result = await apply(plan, config);
    expect(result.results[0].success).toBe(true);
    expect(result.results[0].url).toBeUndefined();
  });

  it('bounds independent writes and retains plan order for 50 actions', async () => {
    const plan = makePlan({
      actions: Array.from({ length: 50 }, (_, i) => ({
        repo: 'r' + (i % 25), target: i < 30 ? 'npmjs' : 'ghcr',
        type: i < 30 ? 'publish' : 'scaffold-workflow',
        defaultBranch: 'main', details: '', risk: 'medium',
      })),
    });
    vi.mocked(fetchGitHub).mockResolvedValue({ object: { sha: 'abc123' } });
    const active = new Set<string>();
    let peak = 0;
    vi.mocked(globalThis.fetch).mockImplementation(async input => {
      const key = new URL(String(input)).pathname.split('/')[3];
      expect(active.has(key)).toBe(false);
      active.add(key);
      peak = Math.max(peak, active.size);
      await new Promise(resolve => setImmediate(resolve));
      active.delete(key);
      return Response.json({ html_url: 'https://example.org/' + key }, { status: 201 });
    });
    const result = await apply(plan, config, undefined, { concurrency: 3 });
    expect(result.summary.succeeded).toBe(50);
    expect(result.results.map(r => r.action)).toEqual(plan.actions);
    expect(peak).toBe(3);
    expect(globalThis.fetch).toHaveBeenCalledTimes(90);
    expect(fetchGitHub).toHaveBeenCalledTimes(20);
    console.log('50 actions, 110 calls, peak writes', peak);
  });

  // --- Mixed success/failure ---

  it('continues after failure (does not abort remaining actions)', async () => {
    const mockFetch = vi.mocked(globalThis.fetch);
    mockFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ html_url: 'https://github.com/test-org/a/issues/1' }), { status: 201 }))
      .mockResolvedValueOnce(new Response('', { status: 500 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ html_url: 'https://github.com/test-org/c/issues/1' }), { status: 201 }));

    const plan = makePlan({
      actions: [
        { type: 'publish', target: 'npmjs', repo: 'a', details: '', risk: 'medium' },
        { type: 'publish', target: 'npmjs', repo: 'b', details: '', risk: 'medium' },
        { type: 'publish', target: 'npmjs', repo: 'c', details: '', risk: 'medium' },
      ],
      summary: { publish: 3, update: 0, scaffold: 0, prune: 0, skip: 0 },
    });

    const result = await apply(plan, config);
    expect(result.summary.succeeded).toBe(2);
    expect(result.summary.failed).toBe(1);
    expect(result.results).toHaveLength(3);
  });
});
