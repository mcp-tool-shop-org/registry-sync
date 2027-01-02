import { describe, it, expect, vi, beforeEach } from 'vitest';
import { audit } from '../src/audit.js';
import { listOrgRepos, probeReposBatch, readPackageJson, hasDockerfile } from '../src/providers/github.js';
import { getNpmPackageInfo } from '../src/providers/npm.js';
import { listGhcrPackages } from '../src/providers/ghcr.js';
import type { SyncConfig, RepoInfo, NpmPackageInfo, ContainerPackage } from '../src/types.js';
import type { ParsedPackageJson } from '../src/providers/github.js';

vi.mock('../src/providers/github.js');
vi.mock('../src/providers/npm.js');
vi.mock('../src/providers/ghcr.js');

const config: SyncConfig = {
  org: 'test-org',
  exclude: [],
  targets: { npm: { enabled: true }, ghcr: { enabled: true } },
};

function makeRepo(name: string, overrides?: Partial<RepoInfo>): RepoInfo {
  return {
    name,
    fullName: `test-org/${name}`,
    language: 'TypeScript',
    archived: false,
    isPrivate: false,
    pushedAt: '2026-01-01',
    topics: [],
    defaultBranch: 'main',
    hasPackageJson: false,
    hasDockerfile: false,
    ...overrides,
  };
}

interface MockOpts {
  repos?: RepoInfo[];
  packageJsons?: Record<string, ParsedPackageJson | null>;
  dockerfiles?: Record<string, boolean>;
  npmInfos?: Record<string, NpmPackageInfo | null>;
  containers?: ContainerPackage[];
}

function setupMocks(opts: MockOpts = {}) {
  vi.mocked(listOrgRepos).mockResolvedValue(opts.repos ?? []);
  vi.mocked(readPackageJson).mockImplementation(async (_owner, repo) =>
    opts.packageJsons?.[repo] ?? null,
  );
  vi.mocked(hasDockerfile).mockImplementation(async (_owner, repo) =>
    opts.dockerfiles?.[repo] ?? false,
  );
  vi.mocked(getNpmPackageInfo).mockImplementation(async (name) =>
    opts.npmInfos?.[name] ?? null,
  );
  vi.mocked(listGhcrPackages).mockResolvedValue(opts.containers ?? []);
}

beforeEach(() => { vi.resetAllMocks(); });

describe('audit', () => {
  it('queries npm and GHCR before the last scan completes', async () => {
    setupMocks({ repos: [makeRepo('fast'), makeRepo('slow')], packageJsons: { fast: { name: 'fast' } } });
    let release!: () => void;
    const pending = new Promise<boolean>(resolve => { release = () => resolve(false); });
    vi.mocked(hasDockerfile).mockImplementation(async (_, repo) => repo === 'slow' ? pending : false);
    const result = audit(config);
    await new Promise(resolve => setImmediate(resolve));
    const calls = [listGhcrPackages, getNpmPackageInfo].map(fn => vi.mocked(fn).mock.calls.length);
    release();
    await result;
    expect(calls).toEqual([1, 1]);
    console.log('GHCR and npm calls while scan blocked', calls);
  });
  it('returns AuditResult with correct org and repoCount', async () => {
    setupMocks({ repos: [makeRepo('a'), makeRepo('b')] });
    const result = await audit(config);
    expect(result.org).toBe('test-org');
    expect(result.repoCount).toBe(2);
    expect(result.generatedAt).toBeTruthy();
  });

  it('filters out archived repos', async () => {
    setupMocks({ repos: [makeRepo('live'), makeRepo('old', { archived: true })] });
    const result = await audit(config);
    expect(result.repoCount).toBe(1);
    expect(result.rows.every(r => r.repo.name !== 'old')).toBe(true);
  });

  it('filters out excluded repos', async () => {
    setupMocks({ repos: [makeRepo('tool'), makeRepo('brand')] });
    const result = await audit({ ...config, exclude: ['brand'] });
    expect(result.repoCount).toBe(1);
    expect(result.rows.every(r => r.repo.name !== 'brand')).toBe(true);
  });

  it('keeps archived repos when includeArchived is set', async () => {
    setupMocks({ repos: [makeRepo('live'), makeRepo('old', { archived: true })] });
    const result = await audit(config, undefined, { includeArchived: true });
    expect(result.repoCount).toBe(2);
    expect(result.rows.find(r => r.repo.name === 'old')?.repo.archived).toBe(true);
  });

  it('still drops excluded repos when includeArchived is set', async () => {
    setupMocks({ repos: [makeRepo('old', { archived: true }), makeRepo('brand', { archived: true })] });
    const result = await audit({ ...config, exclude: ['brand'] }, undefined, { includeArchived: true });
    expect(result.rows.map(r => r.repo.name)).toEqual(['old']);
  });

  it("matches an included archived repo's GHCR container instead of calling it an orphan", async () => {
    setupMocks({
      repos: [makeRepo('old', { archived: true })],
      containers: [{
        name: 'old', packageType: 'container',
        createdAt: '2026-01-01', updatedAt: '2026-01-15', visibility: 'public',
      }],
    });
    const result = await audit(config, undefined, { includeArchived: true });
    expect(result.orphans).toEqual([]);
    expect(result.rows[0].presence.find(p => p.registry === 'ghcr')?.published).toBe(true);
  });

  it('enriches repos with package.json info', async () => {
    setupMocks({
      repos: [makeRepo('tool')],
      packageJsons: { tool: { name: '@test/tool', version: '1.0.0' } },
    });
    const result = await audit(config);
    expect(result.rows[0].repo.hasPackageJson).toBe(true);
    expect(result.rows[0].repo.packageJsonName).toBe('@test/tool');
    expect(result.rows[0].repo.packageJsonVersion).toBe('1.0.0');
  });

  it('sets hasPackageJson false when readPackageJson returns null', async () => {
    setupMocks({ repos: [makeRepo('tool')] });
    const result = await audit(config);
    expect(result.rows[0].repo.hasPackageJson).toBe(false);
  });

  it('sets drift "current" when versions match', async () => {
    setupMocks({
      repos: [makeRepo('tool')],
      packageJsons: { tool: { name: '@test/tool', version: '1.0.0' } },
      npmInfos: { '@test/tool': { name: '@test/tool', latestVersion: '1.0.0', lastPublished: '2026-01-01' } },
    });
    const result = await audit(config);
    const npm = result.rows[0].presence.find(p => p.registry === 'npmjs');
    expect(npm?.drift).toBe('current');
    expect(npm?.published).toBe(true);
  });

  it('sets drift "behind" when repo version > npm version', async () => {
    setupMocks({
      repos: [makeRepo('tool')],
      packageJsons: { tool: { name: '@test/tool', version: '2.0.0' } },
      npmInfos: { '@test/tool': { name: '@test/tool', latestVersion: '1.0.0', lastPublished: '2026-01-01' } },
    });
    const result = await audit(config);
    expect(result.rows[0].presence[0].drift).toBe('behind');
  });

  it('sets drift "ahead" when npm version > repo version', async () => {
    setupMocks({
      repos: [makeRepo('tool')],
      packageJsons: { tool: { name: '@test/tool', version: '1.0.0' } },
      npmInfos: { '@test/tool': { name: '@test/tool', latestVersion: '2.0.0', lastPublished: '2026-01-01' } },
    });
    const result = await audit(config);
    expect(result.rows[0].presence[0].drift).toBe('ahead');
  });

  it('sets drift "missing" when npm returns null', async () => {
    setupMocks({
      repos: [makeRepo('tool')],
      packageJsons: { tool: { name: '@test/tool', version: '1.0.0' } },
    });
    const result = await audit(config);
    expect(result.rows[0].presence[0].drift).toBe('missing');
  });

  it('skips npm check when npm target disabled', async () => {
    setupMocks({
      repos: [makeRepo('tool')],
      packageJsons: { tool: { name: '@test/tool', version: '1.0.0' } },
    });
    const result = await audit(
      { ...config, targets: { npm: { enabled: false }, ghcr: { enabled: false } } },
    );
    const npm = result.rows[0].presence.find(p => p.registry === 'npmjs');
    expect(npm).toBeUndefined();
    expect(getNpmPackageInfo).not.toHaveBeenCalled();
  });

  it('skips npm for private packages', async () => {
    setupMocks({
      repos: [makeRepo('tool')],
      packageJsons: { tool: { name: '@test/tool', version: '1.0.0', private: true } },
    });
    const result = await audit(config);
    const npm = result.rows[0].presence.find(p => p.registry === 'npmjs');
    expect(npm?.drift).toBe('private');
    expect(vi.mocked(getNpmPackageInfo)).not.toHaveBeenCalled();
  });

  it('adds row with empty presence for repos without package.json', async () => {
    setupMocks({ repos: [makeRepo('tool')] });
    const result = await audit(config);
    expect(result.rows[0].presence.length).toBe(0);
  });

  it('matches GHCR container to repo by name', async () => {
    setupMocks({
      repos: [makeRepo('my-tool')],
      containers: [{
        name: 'my-tool', packageType: 'container',
        createdAt: '2026-01-01', updatedAt: '2026-01-15', visibility: 'public',
      }],
    });
    const result = await audit(config);
    const ghcr = result.rows[0].presence.find(p => p.registry === 'ghcr');
    expect(ghcr?.published).toBe(true);
    expect(ghcr?.drift).toBe('current');
  });

  it('adds orphan for unmatched GHCR containers', async () => {
    setupMocks({
      repos: [makeRepo('tool')],
      containers: [{
        name: 'orphan-pkg', packageType: 'container',
        createdAt: '2026-01-01', updatedAt: '2026-01-15', visibility: 'public',
      }],
    });
    const result = await audit(config);
    expect(result.orphans).toHaveLength(1);
    expect(result.orphans[0].packageName).toBe('orphan-pkg');
  });

  it('adds GHCR "missing" for repos with Dockerfile but no container', async () => {
    setupMocks({
      repos: [makeRepo('docker-tool'), makeRepo('published-docker')],
      dockerfiles: { 'docker-tool': true, 'published-docker': true },
      containers: [{
        name: 'published-docker', packageType: 'container',
        createdAt: '2026-01-01', updatedAt: '2026-01-15', visibility: 'public',
      }],
    });
    const result = await audit(config);
    const missingRow = result.rows.find((r) => r.repo.name === 'docker-tool');
    const ghcrMissing = missingRow?.presence.find((p) => p.registry === 'ghcr');
    expect(ghcrMissing?.drift).toBe('missing');
    expect(ghcrMissing?.published).toBe(false);

    const publishedRow = result.rows.find((r) => r.repo.name === 'published-docker');
    const ghcrEntries = publishedRow?.presence.filter((p) => p.registry === 'ghcr') ?? [];
    expect(ghcrEntries).toHaveLength(1);
    expect(ghcrEntries[0].drift).toBe('current');
  });

  it('does NOT add GHCR missing for repos without Dockerfile', async () => {
    setupMocks({ repos: [makeRepo('no-docker')] });
    const result = await audit(config);
    const ghcr = result.rows[0].presence.find(p => p.registry === 'ghcr');
    expect(ghcr).toBeUndefined();
  });

  it('sorts actionable rows (behind/missing) before current', async () => {
    setupMocks({
      repos: [makeRepo('a-current'), makeRepo('b-behind')],
      packageJsons: {
        'a-current': { name: '@test/a', version: '1.0.0' },
        'b-behind': { name: '@test/b', version: '2.0.0' },
      },
      npmInfos: {
        '@test/a': { name: '@test/a', latestVersion: '1.0.0', lastPublished: '2026-01-01' },
        '@test/b': { name: '@test/b', latestVersion: '1.0.0', lastPublished: '2026-01-01' },
      },
    });
    const result = await audit(config);
    expect(result.rows[0].repo.name).toBe('b-behind');
  });

  it('calls onProgress with correct phases', async () => {
    setupMocks({ repos: [makeRepo('tool')] });
    const phases: string[] = [];
    await audit(config, (p) => { phases.push(p.phase); });
    expect(phases).toContain('Listing repos');
    expect(phases).toContain('Scanning repos');
  });

  it('works when onProgress is undefined', async () => {
    setupMocks({ repos: [] });
    const result = await audit(config);
    expect(result.repoCount).toBe(0);
  });

  it('runs readPackageJson and hasDockerfile concurrently while honoring concurrency cap', async () => {
    let active = 0;
    let maxActive = 0;
    let pkgStarted!: () => void;
    let dockerStarted!: () => void;
    const bothStarted = Promise.all([
      new Promise<void>((r) => { pkgStarted = r; }),
      new Promise<void>((r) => { dockerStarted = r; }),
    ]);

    setupMocks({ repos: [makeRepo('r1'), makeRepo('r2'), makeRepo('r3')] });
    vi.mocked(readPackageJson).mockImplementation(async (_owner, repo) => {
      active++;
      maxActive = Math.max(maxActive, active);
      if (repo === 'r1') pkgStarted();
      await new Promise((r) => setTimeout(r, 15));
      active--;
      return null;
    });
    vi.mocked(hasDockerfile).mockImplementation(async (_owner, repo) => {
      active++;
      maxActive = Math.max(maxActive, active);
      if (repo === 'r1') dockerStarted();
      await new Promise((r) => setTimeout(r, 15));
      active--;
      return false;
    });

    const auditPromise = audit(config, undefined, { concurrency: 2 });
    await bothStarted;
    await auditPromise;

    expect(maxActive).toBe(2);
  });

  it('enforces concurrency=1 strictly across readPackageJson and hasDockerfile', async () => {
    let active = 0;
    let maxActive = 0;
    setupMocks({ repos: [makeRepo('r1'), makeRepo('r2')] });
    vi.mocked(readPackageJson).mockImplementation(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return null;
    });
    vi.mocked(hasDockerfile).mockImplementation(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return false;
    });

    await audit(config, undefined, { concurrency: 1 });
    expect(maxActive).toBe(1);
  });

  it('[a84d6959] uses batched GraphQL probeReposBatch instead of per-repo REST probes when available', async () => {
    setupMocks({
      repos: [makeRepo('pkg-a'), makeRepo('docker-b')],
      npmInfos: {
        '@test/pkg-a': { name: '@test/pkg-a', latestVersion: '1.0.0', lastPublished: '2026-01-01' },
      },
    });
    vi.mocked(probeReposBatch).mockResolvedValue(
      new Map([
        ['test-org/pkg-a', { packageJson: { name: '@test/pkg-a', version: '2.0.0' }, hasDockerfile: false }],
        ['test-org/docker-b', { packageJson: null, hasDockerfile: true }],
      ]),
    );

    const result = await audit(config);
    expect(probeReposBatch).toHaveBeenCalledTimes(1);
    expect(probeReposBatch).toHaveBeenCalledWith(
      [
        { owner: 'test-org', name: 'pkg-a' },
        { owner: 'test-org', name: 'docker-b' },
      ],
      { needPackageJson: true, needDockerfile: true },
    );
    expect(readPackageJson).not.toHaveBeenCalled();
    expect(hasDockerfile).not.toHaveBeenCalled();

    const pkgRow = result.rows.find((r) => r.repo.name === 'pkg-a');
    expect(pkgRow?.repo.hasPackageJson).toBe(true);
    expect(pkgRow?.presence.find((p) => p.registry === 'npmjs')?.drift).toBe('behind');

    const dockerRow = result.rows.find((r) => r.repo.name === 'docker-b');
    expect(dockerRow?.repo.hasDockerfile).toBe(true);
    expect(dockerRow?.presence.find((p) => p.registry === 'ghcr')?.drift).toBe('missing');
  });

  it('[1bd8f9ae] skips package.json probes when npm is disabled and skips Dockerfile probes when ghcr is disabled', async () => {
    setupMocks({
      repos: [makeRepo('tool')],
      packageJsons: { tool: { name: '@test/tool', version: '1.0.0' } },
      dockerfiles: { tool: true },
    });

    await audit({ ...config, targets: { npm: { enabled: true }, ghcr: { enabled: false } } });
    expect(probeReposBatch).toHaveBeenCalledWith(
      [{ owner: 'test-org', name: 'tool' }],
      { needPackageJson: true, needDockerfile: false },
    );
    expect(readPackageJson).toHaveBeenCalledTimes(1);
    expect(hasDockerfile).not.toHaveBeenCalled();
    expect(listGhcrPackages).not.toHaveBeenCalled();

    vi.clearAllMocks();
    setupMocks({
      repos: [makeRepo('tool')],
      packageJsons: { tool: { name: '@test/tool', version: '1.0.0' } },
      dockerfiles: { tool: true },
    });

    await audit({ ...config, targets: { npm: { enabled: false }, ghcr: { enabled: true } } });
    expect(probeReposBatch).toHaveBeenCalledWith(
      [{ owner: 'test-org', name: 'tool' }],
      { needPackageJson: false, needDockerfile: true },
    );
    expect(readPackageJson).not.toHaveBeenCalled();
    expect(hasDockerfile).toHaveBeenCalledTimes(1);
    expect(getNpmPackageInfo).not.toHaveBeenCalled();

    vi.clearAllMocks();
    setupMocks({ repos: [makeRepo('tool')] });
    await audit({ ...config, targets: { npm: { enabled: false }, ghcr: { enabled: false } } });
    expect(probeReposBatch).not.toHaveBeenCalled();
    expect(readPackageJson).not.toHaveBeenCalled();
    expect(hasDockerfile).not.toHaveBeenCalled();
  });
});
