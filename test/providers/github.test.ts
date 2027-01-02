import { describe, it, expect, vi, beforeEach } from 'vitest';
import { listOrgRepos, readFileContent, readPackageJson, hasDockerfile, probeReposBatch } from '../../src/providers/github.js';
import { fetchGitHub, fetchGitHubGraphQL, fetchGitHubPaginated, headGitHub } from '../../src/fetch.js';
import { SyncError } from '../../src/errors.js';

vi.mock('../../src/fetch.js');

beforeEach(() => { vi.resetAllMocks(); });

describe('listOrgRepos', () => {
  it('maps GitHub API fields to RepoInfo shape', async () => {
    vi.mocked(fetchGitHubPaginated).mockResolvedValue([
      {
        name: 'my-tool',
        full_name: 'org/my-tool',
        language: 'TypeScript',
        archived: false,
        private: false,
        pushed_at: '2026-01-01',
        topics: ['mcp'],
        default_branch: 'main',
        fork: false,
      },
    ]);
    const repos = await listOrgRepos('org');
    expect(repos).toHaveLength(1);
    expect(repos[0]).toMatchObject({
      name: 'my-tool',
      fullName: 'org/my-tool',
      language: 'TypeScript',
      isPrivate: false,
      topics: ['mcp'],
      defaultBranch: 'main',
      hasPackageJson: false,
      hasDockerfile: false,
    });
  });

  it('filters out forked repos', async () => {
    vi.mocked(fetchGitHubPaginated).mockResolvedValue([
      { name: 'real', full_name: 'org/real', language: null, archived: false, private: false, pushed_at: '', topics: [], default_branch: 'main', fork: false },
      { name: 'forked', full_name: 'org/forked', language: null, archived: false, private: false, pushed_at: '', topics: [], default_branch: 'main', fork: true },
    ]);
    const repos = await listOrgRepos('org');
    expect(repos).toHaveLength(1);
    expect(repos[0].name).toBe('real');
  });

  it('defaults topics to empty array when undefined', async () => {
    vi.mocked(fetchGitHubPaginated).mockResolvedValue([
      { name: 'x', full_name: 'org/x', language: null, archived: false, private: false, pushed_at: '', default_branch: 'main', fork: false },
    ]);
    const repos = await listOrgRepos('org');
    expect(repos[0].topics).toEqual([]);
  });
});

describe('readFileContent', () => {
  it('returns decoded base64 content', async () => {
    vi.mocked(fetchGitHub).mockResolvedValue({
      type: 'file',
      content: Buffer.from('hello world').toString('base64'),
    });
    const result = await readFileContent('org', 'repo', 'README.md');
    expect(result).toBe('hello world');
  });

  it('returns null when fetchGitHub returns null (404)', async () => {
    vi.mocked(fetchGitHub).mockResolvedValue(null);
    expect(await readFileContent('org', 'repo', 'missing.txt')).toBeNull();
  });

  it('returns null when type is not file', async () => {
    vi.mocked(fetchGitHub).mockResolvedValue({ type: 'dir', content: '' });
    expect(await readFileContent('org', 'repo', 'src')).toBeNull();
  });

  it('returns null when content is missing', async () => {
    vi.mocked(fetchGitHub).mockResolvedValue({ type: 'file' });
    expect(await readFileContent('org', 'repo', 'empty')).toBeNull();
  });
});

describe('readPackageJson', () => {
  it('returns parsed JSON when package.json exists', async () => {
    vi.mocked(fetchGitHub).mockResolvedValue({
      type: 'file',
      content: Buffer.from(JSON.stringify({ name: '@test/pkg', version: '1.0.0' })).toString('base64'),
    });
    const result = await readPackageJson('org', 'repo');
    expect(result).toMatchObject({ name: '@test/pkg', version: '1.0.0' });
  });

  it('returns null when file does not exist', async () => {
    vi.mocked(fetchGitHub).mockResolvedValue(null);
    expect(await readPackageJson('org', 'repo')).toBeNull();
  });

  it('returns null on invalid JSON', async () => {
    vi.mocked(fetchGitHub).mockResolvedValue({
      type: 'file',
      content: Buffer.from('not json').toString('base64'),
    });
    expect(await readPackageJson('org', 'repo')).toBeNull();
  });
});

describe('hasDockerfile', () => {
  it('returns true when Dockerfile exists via headGitHub', async () => {
    vi.mocked(headGitHub).mockResolvedValue(true);
    expect(await hasDockerfile('org', 'repo')).toBe(true);
    expect(headGitHub).toHaveBeenCalledWith('/repos/org/repo/contents/Dockerfile');
    expect(fetchGitHub).not.toHaveBeenCalled();
  });

  it('returns false when Dockerfile does not exist via headGitHub', async () => {
    vi.mocked(headGitHub).mockResolvedValue(false);
    expect(await hasDockerfile('org', 'repo')).toBe(false);
    expect(headGitHub).toHaveBeenCalledWith('/repos/org/repo/contents/Dockerfile');
    expect(fetchGitHub).not.toHaveBeenCalled();
  });
});

describe('probeReposBatch', () => {
  it('batches package.json and Dockerfile lookups into a single GraphQL request', async () => {
    vi.mocked(fetchGitHubGraphQL).mockResolvedValue({
      r0: {
        packageJson: { text: JSON.stringify({ name: '@org/a', version: '1.2.3' }) },
        dockerfile: null,
      },
      r1: {
        packageJson: { text: 'not-json' },
        dockerfile: { __typename: 'Blob' },
      },
    });

    const result = await probeReposBatch(
      [
        { owner: 'org', name: 'a' },
        { owner: 'org', name: 'b' },
      ],
      { needPackageJson: true, needDockerfile: true },
    );

    expect(fetchGitHubGraphQL).toHaveBeenCalledTimes(1);
    const query = vi.mocked(fetchGitHubGraphQL).mock.calls[0][0];
    expect(query).toContain('HEAD:package.json');
    expect(query).toContain('HEAD:Dockerfile');
    expect(result?.get('org/a')).toEqual({
      packageJson: { name: '@org/a', version: '1.2.3' },
      hasDockerfile: false,
    });
    expect(result?.get('org/b')).toEqual({
      packageJson: null,
      hasDockerfile: true,
    });
  });

  it('omits disabled probes from the GraphQL query and short-circuits when both disabled', async () => {
    const empty = await probeReposBatch([{ owner: 'org', name: 'a' }], {
      needPackageJson: false,
      needDockerfile: false,
    });
    expect(fetchGitHubGraphQL).not.toHaveBeenCalled();
    expect(empty?.get('org/a')).toEqual({ packageJson: null, hasDockerfile: false });

    vi.mocked(fetchGitHubGraphQL).mockResolvedValue({
      r0: { dockerfile: { __typename: 'Blob' } },
    });
    const ghcrOnly = await probeReposBatch([{ owner: 'org', name: 'a' }], {
      needPackageJson: false,
      needDockerfile: true,
    });
    expect(vi.mocked(fetchGitHubGraphQL).mock.calls[0][0]).not.toContain('HEAD:package.json');
    expect(vi.mocked(fetchGitHubGraphQL).mock.calls[0][0]).toContain('HEAD:Dockerfile');
    expect(ghcrOnly?.get('org/a')).toEqual({ packageJson: null, hasDockerfile: true });

    vi.mocked(fetchGitHubGraphQL).mockResolvedValueOnce({
      r0: { packageJson: { text: JSON.stringify({ name: '@org/a', version: '1.0.0' }) } },
    });
    const npmOnly = await probeReposBatch([{ owner: 'org', name: 'a' }], {
      needPackageJson: true,
      needDockerfile: false,
    });
    expect(npmOnly?.get('org/a')).toEqual({
      packageJson: { name: '@org/a', version: '1.0.0' },
      hasDockerfile: false,
    });
  });

  it('returns null on non-rate-limit GraphQL errors and rethrows GITHUB_RATE_LIMIT', async () => {
    vi.mocked(fetchGitHubGraphQL).mockRejectedValueOnce(
      new SyncError('GITHUB_API', 'GraphQL unavailable', 'retry'),
    );
    expect(
      await probeReposBatch([{ owner: 'org', name: 'a' }], {
        needPackageJson: true,
        needDockerfile: false,
      }),
    ).toBeNull();

    vi.mocked(fetchGitHubGraphQL).mockResolvedValueOnce(null);
    expect(
      await probeReposBatch([{ owner: 'org', name: 'a' }], {
        needPackageJson: true,
        needDockerfile: false,
      }),
    ).toBeNull();

    vi.mocked(fetchGitHubGraphQL).mockRejectedValueOnce(
      new SyncError('GITHUB_RATE_LIMIT', 'rate limit exceeded', 'wait'),
    );
    await expect(
      probeReposBatch([{ owner: 'org', name: 'a' }], {
        needPackageJson: true,
        needDockerfile: false,
      }),
    ).rejects.toThrow('rate limit exceeded');
  });
});
