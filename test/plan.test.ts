import { describe, it, expect } from 'vitest';
import { plan } from '../src/plan.js';
import type { AuditResult, SyncConfig } from '../src/types.js';

const config: SyncConfig = {
  org: 'test-org',
  exclude: [],
  targets: { npm: { enabled: true }, ghcr: { enabled: true } },
};

function makeAudit(overrides?: Partial<AuditResult>): AuditResult {
  return {
    org: 'test-org',
    generatedAt: '2026-01-01T00:00:00Z',
    repoCount: 0,
    rows: [],
    orphans: [],
    ...overrides,
  };
}

// An archived repo that would otherwise need an npm update and a GHCR workflow.
function archivedAudit(): AuditResult {
  return makeAudit({
    repoCount: 1,
    rows: [{
      repo: {
        name: 'old-tool', fullName: 'test-org/old-tool',
        language: null, archived: true, isPrivate: false,
        pushedAt: '2026-01-01', topics: [], defaultBranch: 'main',
        hasPackageJson: true, hasDockerfile: true,
        packageJsonName: '@test/old-tool', packageJsonVersion: '2.0.0',
      },
      presence: [
        { registry: 'npmjs', published: true, publishedVersion: '1.0.0', drift: 'behind' },
        { registry: 'ghcr', published: false, drift: 'missing' },
      ],
    }],
  });
}

describe('plan', () => {
  it('generates publish action for missing npm package', () => {
    const audit = makeAudit({
      repoCount: 1,
      rows: [
        {
          repo: {
            name: 'my-tool',
            fullName: 'test-org/my-tool',
            language: 'TypeScript',
            archived: false,
            isPrivate: false,
            pushedAt: '2026-01-01',
            topics: [],
            defaultBranch: 'main',
            hasPackageJson: true,
            hasDockerfile: false,
            packageJsonName: '@test/my-tool',
            packageJsonVersion: '1.0.0',
          },
          presence: [
            { registry: 'npmjs', published: false, drift: 'missing' },
          ],
        },
      ],
    });

    const result = plan(audit, config);
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0].type).toBe('publish');
    expect(result.actions[0].target).toBe('npmjs');
    expect(result.actions[0].risk).toBe('medium');
    expect(result.summary.publish).toBe(1);
  });

  it('generates update action for behind npm package', () => {
    const audit = makeAudit({
      repoCount: 1,
      rows: [
        {
          repo: {
            name: 'my-tool',
            fullName: 'test-org/my-tool',
            language: 'TypeScript',
            archived: false,
            isPrivate: false,
            pushedAt: '2026-01-01',
            topics: [],
            defaultBranch: 'main',
            hasPackageJson: true,
            hasDockerfile: false,
            packageJsonName: '@test/my-tool',
            packageJsonVersion: '1.2.0',
          },
          presence: [
            {
              registry: 'npmjs',
              published: true,
              publishedVersion: '1.1.0',
              drift: 'behind',
            },
          ],
        },
      ],
    });

    const result = plan(audit, config);
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0].type).toBe('update');
    expect(result.actions[0].fromVersion).toBe('1.1.0');
    expect(result.actions[0].toVersion).toBe('1.2.0');
    expect(result.summary.update).toBe(1);
  });

  it('generates scaffold-workflow for missing GHCR', () => {
    const audit = makeAudit({
      repoCount: 1,
      rows: [
        {
          repo: {
            name: 'my-tool',
            fullName: 'test-org/my-tool',
            language: 'Python',
            archived: false,
            isPrivate: false,
            pushedAt: '2026-01-01',
            topics: [],
            defaultBranch: 'main',
            hasPackageJson: false,
            hasDockerfile: true,
          },
          presence: [
            { registry: 'ghcr', published: false, drift: 'missing' },
          ],
        },
      ],
    });

    const result = plan(audit, config);
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0].type).toBe('scaffold-workflow');
    expect(result.actions[0].target).toBe('ghcr');
    expect(result.actions[0].defaultBranch).toBe('main');
    expect(result.summary.scaffold).toBe(1);
  });

  it('propagates non-main defaultBranch onto scaffold-workflow actions', () => {
    const audit = makeAudit({
      repoCount: 1,
      rows: [
        {
          repo: {
            name: 'my-tool',
            fullName: 'test-org/my-tool',
            language: 'Python',
            archived: false,
            isPrivate: false,
            pushedAt: '2026-01-01',
            topics: [],
            defaultBranch: 'master',
            hasPackageJson: false,
            hasDockerfile: true,
          },
          presence: [
            { registry: 'ghcr', published: false, drift: 'missing' },
          ],
        },
      ],
    });

    const result = plan(audit, config);
    expect(result.actions[0].defaultBranch).toBe('master');
  });

  it('[eeb09f5b] rejects traversal or malformed defaultBranch on GHCR scaffold-workflow rows', () => {
    const audit = makeAudit({
      repoCount: 1,
      rows: [
        {
          repo: {
            name: 'my-tool',
            fullName: 'test-org/my-tool',
            language: 'Python',
            archived: false,
            isPrivate: false,
            pushedAt: '2026-01-01',
            topics: [],
            defaultBranch: '../../repos/victim/repo/git/ref/heads/main',
            hasPackageJson: false,
            hasDockerfile: true,
          },
          presence: [
            { registry: 'ghcr', published: false, drift: 'missing' },
          ],
        },
      ],
    });

    expect(() => plan(audit, config)).toThrow(/defaultBranch/);
  });

  it('[eeb09f5b] leaves defaultBranch undefined when audit row has empty defaultBranch', () => {
    const audit = makeAudit({
      repoCount: 1,
      rows: [
        {
          repo: {
            name: 'my-tool',
            fullName: 'test-org/my-tool',
            language: 'Python',
            archived: false,
            isPrivate: false,
            pushedAt: '2026-01-01',
            topics: [],
            defaultBranch: '   ',
            hasPackageJson: false,
            hasDockerfile: true,
          },
          presence: [
            { registry: 'ghcr', published: false, drift: 'missing' },
          ],
        },
      ],
    });

    const result = plan(audit, config);
    expect(result.actions[0].defaultBranch).toBeUndefined();
  });

  it('generates prune action for orphans', () => {
    const audit = makeAudit({
      orphans: [
        {
          registry: 'ghcr',
          packageName: 'old-deleted-tool',
          lastPublished: '2025-01-01',
        },
      ],
    });

    const result = plan(audit, config);
    const pruneActions = result.actions.filter((a) => a.type === 'prune');
    expect(pruneActions).toHaveLength(1);
    expect(pruneActions[0].risk).toBe('high');
    expect(result.summary.prune).toBe(1);
  });

  it('sends prune issues to the .github tracking repo by default, and says so', () => {
    const result = plan(makeAudit({ orphans: [{ registry: 'ghcr', packageName: 'old-deleted-tool' }] }), config);
    expect(result.actions[0]).toMatchObject({
      type: 'prune',
      repo: 'old-deleted-tool',
      issueRepo: '.github',
      details: 'Orphaned ghcr package — no matching repo in the audit; issue goes to .github',
    });
  });

  it('sends prune issues to config.pruneRepo when it is set', () => {
    const audit = makeAudit({ orphans: [{ registry: 'ghcr', packageName: 'old-deleted-tool' }] });
    const result = plan(audit, { ...config, pruneRepo: 'registry-tracker' });
    expect(result.actions[0].issueRepo).toBe('registry-tracker');
    expect(result.actions[0].details).toContain('issue goes to registry-tracker');
  });

  it('refuses an explicit empty pruneRepo rather than silently defaulting', () => {
    const audit = makeAudit({ orphans: [{ registry: 'ghcr', packageName: 'old-deleted-tool' }] });
    expect(() => plan(audit, { ...config, pruneRepo: '' })).toThrow(/pruneRepo/);
  });

  it('rejects a pruneRepo that would alter the GitHub API URL path', () => {
    const audit = makeAudit({ orphans: [{ registry: 'ghcr', packageName: 'old-deleted-tool' }] });
    expect(() => plan(audit, { ...config, pruneRepo: '../other' })).toThrow(/pruneRepo/);
    expect(() => plan(audit, { ...config, pruneRepo: 'foo/bar' })).toThrow(/pruneRepo/);
  });

  it('generates skip for current packages', () => {
    const audit = makeAudit({
      repoCount: 1,
      rows: [
        {
          repo: {
            name: 'my-tool',
            fullName: 'test-org/my-tool',
            language: 'TypeScript',
            archived: false,
            isPrivate: false,
            pushedAt: '2026-01-01',
            topics: [],
            defaultBranch: 'main',
            hasPackageJson: true,
            hasDockerfile: false,
            packageJsonName: '@test/my-tool',
            packageJsonVersion: '1.0.0',
          },
          presence: [
            {
              registry: 'npmjs',
              published: true,
              publishedVersion: '1.0.0',
              drift: 'current',
            },
          ],
        },
      ],
    });

    const result = plan(audit, config);
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0].type).toBe('skip');
    expect(result.summary.skip).toBe(1);
  });

  it('respects target filter', () => {
    const audit = makeAudit({
      repoCount: 1,
      rows: [
        {
          repo: {
            name: 'my-tool',
            fullName: 'test-org/my-tool',
            language: 'TypeScript',
            archived: false,
            isPrivate: false,
            pushedAt: '2026-01-01',
            topics: [],
            defaultBranch: 'main',
            hasPackageJson: true,
            hasDockerfile: true,
          },
          presence: [
            { registry: 'npmjs', published: false, drift: 'missing' },
            { registry: 'ghcr', published: false, drift: 'missing' },
          ],
        },
      ],
    });

    const result = plan(audit, config, 'npmjs');
    const targets = result.actions.map((a) => a.target);
    expect(targets).toEqual(['npmjs']);
  });

  it('skips suspected VS Code extensions from npm publish', () => {
    const audit = makeAudit({
      repoCount: 2,
      rows: [
        {
          repo: {
            name: 'my-tool-vscode',
            fullName: 'test-org/my-tool-vscode',
            language: 'TypeScript',
            archived: false,
            isPrivate: false,
            pushedAt: '2026-01-01',
            topics: ['vscode-extension'],
            defaultBranch: 'main',
            hasPackageJson: true,
            hasDockerfile: false,
            packageJsonName: 'my-tool-vscode',
            packageJsonVersion: '1.0.0',
          },
          presence: [
            { registry: 'npmjs', published: false, drift: 'missing' },
          ],
        },
        {
          repo: {
            name: 'real-npm-lib',
            fullName: 'test-org/real-npm-lib',
            language: 'TypeScript',
            archived: false,
            isPrivate: false,
            pushedAt: '2026-01-01',
            topics: ['typescript'],
            defaultBranch: 'main',
            hasPackageJson: true,
            hasDockerfile: false,
            packageJsonName: '@test/real-npm-lib',
            packageJsonVersion: '1.0.0',
          },
          presence: [
            { registry: 'npmjs', published: false, drift: 'missing' },
          ],
        },
      ],
    });

    const result = plan(audit, config);
    const publish = result.actions.filter((a) => a.type === 'publish');
    const skip = result.actions.filter((a) => a.type === 'skip');
    expect(publish).toHaveLength(1);
    expect(publish[0].repo).toBe('real-npm-lib');
    expect(skip).toHaveLength(1);
    expect(skip[0].repo).toBe('my-tool-vscode');
    expect(skip[0].skipReason).toBe('suspected-vscode-extension');
    expect(skip[0].suggestedTarget).toBe('vscode-marketplace');
  });

  it('generates skip with medium risk for ahead (published > repo)', () => {
    const audit = makeAudit({
      repoCount: 1,
      rows: [
        {
          repo: {
            name: 'rolled-back',
            fullName: 'test-org/rolled-back',
            language: 'TypeScript',
            archived: false,
            isPrivate: false,
            pushedAt: '2026-01-01',
            topics: [],
            defaultBranch: 'main',
            hasPackageJson: true,
            hasDockerfile: false,
            packageJsonName: '@test/rolled-back',
            packageJsonVersion: '1.0.0',
          },
          presence: [
            {
              registry: 'npmjs',
              published: true,
              publishedVersion: '2.0.0',
              drift: 'ahead',
            },
          ],
        },
      ],
    });

    const result = plan(audit, config);
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0].type).toBe('skip');
    expect(result.actions[0].skipReason).toBe('ahead');
    expect(result.actions[0].risk).toBe('medium');
    expect(result.actions[0].details).toContain('rollback');
  });

  it('sorts actions: publish > update > scaffold > prune > skip', () => {
    const audit = makeAudit({
      repoCount: 3,
      rows: [
        {
          repo: {
            name: 'current-tool',
            fullName: 'test-org/current-tool',
            language: null,
            archived: false,
            isPrivate: false,
            pushedAt: '2026-01-01',
            topics: [],
            defaultBranch: 'main',
            hasPackageJson: true,
            hasDockerfile: false,
            packageJsonVersion: '1.0.0',
          },
          presence: [
            {
              registry: 'npmjs',
              published: true,
              publishedVersion: '1.0.0',
              drift: 'current',
            },
          ],
        },
        {
          repo: {
            name: 'missing-tool',
            fullName: 'test-org/missing-tool',
            language: null,
            archived: false,
            isPrivate: false,
            pushedAt: '2026-01-01',
            topics: [],
            defaultBranch: 'main',
            hasPackageJson: true,
            hasDockerfile: false,
            packageJsonVersion: '1.0.0',
          },
          presence: [
            { registry: 'npmjs', published: false, drift: 'missing' },
          ],
        },
        {
          repo: {
            name: 'behind-tool',
            fullName: 'test-org/behind-tool',
            language: null,
            archived: false,
            isPrivate: false,
            pushedAt: '2026-01-01',
            topics: [],
            defaultBranch: 'main',
            hasPackageJson: true,
            hasDockerfile: false,
            packageJsonVersion: '2.0.0',
          },
          presence: [
            {
              registry: 'npmjs',
              published: true,
              publishedVersion: '1.0.0',
              drift: 'behind',
            },
          ],
        },
      ],
      orphans: [{ registry: 'ghcr', packageName: 'orphan-pkg' }],
    });

    const result = plan(audit, config);
    const types = result.actions.map((a) => a.type);
    expect(types).toEqual(['publish', 'update', 'prune', 'skip']);
  });

  it('generates skip for excluded drift', () => {
    const audit = makeAudit({
      repoCount: 1,
      rows: [{
        repo: {
          name: 'excluded-tool', fullName: 'test-org/excluded-tool',
          language: null, archived: false, isPrivate: false,
          pushedAt: '2026-01-01', topics: [], defaultBranch: 'main',
          hasPackageJson: true, hasDockerfile: false,
        },
        presence: [{ registry: 'npmjs', published: false, drift: 'excluded' }],
      }],
    });
    const result = plan(audit, config);
    expect(result.actions[0].type).toBe('skip');
    expect(result.actions[0].skipReason).toBe('excluded');
    expect(result.actions[0].details).toContain('excluded');
  });

  it('generates skip for private drift', () => {
    const audit = makeAudit({
      repoCount: 1,
      rows: [{
        repo: {
          name: 'priv-tool', fullName: 'test-org/priv-tool',
          language: null, archived: false, isPrivate: false,
          pushedAt: '2026-01-01', topics: [], defaultBranch: 'main',
          hasPackageJson: true, hasDockerfile: false,
        },
        presence: [{ registry: 'npmjs', published: false, drift: 'private' }],
      }],
    });
    const result = plan(audit, config);
    expect(result.actions[0].type).toBe('skip');
    expect(result.actions[0].skipReason).toBe('private');
    expect(result.actions[0].details).toContain('private');
  });

  it('skips every registry of an archived repo, whatever its drift', () => {
    const result = plan(archivedAudit(), config);
    expect(result.actions.map(a => [a.type, a.target, a.skipReason, a.details])).toEqual([
      ['skip', 'npmjs', 'archived', 'Archived repo, read-only on GitHub (behind)'],
      ['skip', 'ghcr', 'archived', 'Archived repo, read-only on GitHub (missing)'],
    ]);
    expect(result.summary).toEqual({ publish: 0, update: 0, scaffold: 0, prune: 0, skip: 2 });
  });

  it('target filter applies to archived skips', () => {
    const result = plan(archivedAudit(), config, 'ghcr');
    expect(result.actions.map(a => [a.type, a.target, a.skipReason])).toEqual([
      ['skip', 'ghcr', 'archived'],
    ]);
  });

  it('target filter ghcr excludes npm actions', () => {
    const audit = makeAudit({
      repoCount: 1,
      rows: [{
        repo: {
          name: 'tool', fullName: 'test-org/tool',
          language: null, archived: false, isPrivate: false,
          pushedAt: '2026-01-01', topics: [], defaultBranch: 'main',
          hasPackageJson: true, hasDockerfile: true,
        },
        presence: [
          { registry: 'npmjs', published: false, drift: 'missing' },
          { registry: 'ghcr', published: false, drift: 'missing' },
        ],
      }],
    });
    const result = plan(audit, config, 'ghcr');
    expect(result.actions.every(a => a.target === 'ghcr')).toBe(true);
  });

  it('target filter also applies to orphan prune actions', () => {
    const audit = makeAudit({
      orphans: [
        { registry: 'ghcr', packageName: 'orphan-ghcr' },
        { registry: 'npmjs', packageName: 'orphan-npm' },
      ],
    });
    const result = plan(audit, config, 'ghcr');
    const pruneTargets = result.actions.filter(a => a.type === 'prune').map(a => a.target);
    expect(pruneTargets).toEqual(['ghcr']);
  });

  it('returns all zeros for empty audit', () => {
    const audit = makeAudit();
    const result = plan(audit, config);
    expect(result.actions).toEqual([]);
    expect(result.summary).toEqual({ publish: 0, update: 0, scaffold: 0, prune: 0, skip: 0 });
  });
});
