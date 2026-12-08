import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fc from 'fast-check';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareSemver, isDrift } from '../src/semver.js';
import {
  defaultConfig,
  loadConfig,
  validatePruneRepo,
  validateRepoName,
} from '../src/config.js';
import { plan } from '../src/plan.js';
import { diff } from '../src/diff.js';
import { apply } from '../src/apply.js';
import { parseArgs, loadAuditFromFile } from '../src/cli.js';
import { SyncError } from '../src/errors.js';
import {
  formatAuditTable,
  formatPlanTable,
} from '../src/format/table.js';
import {
  formatAuditMarkdown,
  formatPlanMarkdown,
} from '../src/format/markdown.js';
import {
  formatAuditJson,
  formatPlanJson,
} from '../src/format/json.js';
import {
  formatDiffTable,
  formatDiffJson,
  formatDiffMarkdown,
} from '../src/format/diff.js';
import {
  listOrgRepos,
  readFileContent,
  readPackageJson,
  hasDockerfile,
} from '../src/providers/github.js';
import { listGhcrPackages, getGhcrPackage } from '../src/providers/ghcr.js';
import { fetchGitHubPaginated } from '../src/fetch.js';
import type {
  AuditResult,
  AuditRow,
  DriftStatus,
  OrphanEntry,
  RegistryPresence,
  RegistryTarget,
} from '../src/types.js';

vi.mock('../src/auth.js', () => ({ getGitHubToken: () => 'fuzz-token' }));

const SEED = 20261208;
const NUM_RUNS = 150;

// ---------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------

const safeRepoNameArb = fc
  .stringMatching(/^[A-Za-z0-9._-]{1,32}$/)
  .filter((s) => s !== '.' && s !== '..');

const semverTupleArb = fc.tuple(
  fc.integer({ min: 0, max: 999 }),
  fc.integer({ min: 0, max: 999 }),
  fc.integer({ min: 0, max: 999 }),
);

const semverStringArb = fc
  .tuple(
    fc.boolean(),
    semverTupleArb,
    fc.option(fc.stringMatching(/^[A-Za-z0-9.]{1,12}$/), { nil: undefined }),
    fc.option(fc.stringMatching(/^[A-Za-z0-9.]{1,12}$/), { nil: undefined }),
  )
  .map(([hasV, [maj, min, pat], pre, build]) => {
    let v = `${hasV ? 'v' : ''}${maj}.${min}.${pat}`;
    if (pre) v += `-${pre}`;
    if (build) v += `+${build}`;
    return v;
  });

const driftStatusArb: fc.Arbitrary<DriftStatus> = fc.constantFrom(
  'current',
  'behind',
  'ahead',
  'missing',
  'orphan',
  'private',
  'excluded',
);

const registryTargetArb: fc.Arbitrary<RegistryTarget> = fc.constantFrom(
  'npmjs',
  'ghcr',
);

const presenceArb: fc.Arbitrary<RegistryPresence> = fc.record({
  registry: registryTargetArb,
  published: fc.boolean(),
  publishedVersion: fc.option(semverStringArb, { nil: undefined }),
  lastPublished: fc.option(fc.constant('2026-01-01T00:00:00Z'), { nil: undefined }),
  drift: driftStatusArb,
});

const repoNameIncludingSpecialsArb = fc.oneof(
  safeRepoNameArb,
  fc.constantFrom('__proto__', 'constructor', 'toString', 'valueOf'),
);

const auditRowArb: fc.Arbitrary<AuditRow> = fc
  .tuple(
    repoNameIncludingSpecialsArb,
    fc.boolean(),
    fc.boolean(),
    fc.boolean(),
    fc.boolean(),
    fc.array(fc.string({ maxLength: 20 }), { maxLength: 3 }),
    fc.option(semverStringArb, { nil: undefined }),
    fc.array(presenceArb, { maxLength: 2 }),
  )
  .map(
    ([
      name,
      archived,
      isPrivate,
      hasPackageJson,
      hasDockerfileFlag,
      topics,
      pkgVersion,
      rawPresence,
    ]) => {
      // Deduplicate registries per row just like real audit rows
      const seen = new Set<RegistryTarget>();
      const presence = rawPresence.filter((p) => {
        if (seen.has(p.registry)) return false;
        seen.add(p.registry);
        return true;
      });
      return {
        repo: {
          name,
          fullName: `test-org/${name}`,
          language: 'TypeScript',
          archived,
          isPrivate,
          pushedAt: '2026-01-01T00:00:00Z',
          topics,
          defaultBranch: 'main',
          hasPackageJson,
          hasDockerfile: hasDockerfileFlag,
          packageJsonName: hasPackageJson ? `@test/${name}` : undefined,
          packageJsonVersion: hasPackageJson ? pkgVersion : undefined,
        },
        presence,
      };
    },
  );

const orphanArb: fc.Arbitrary<OrphanEntry> = fc.record({
  registry: registryTargetArb,
  packageName: repoNameIncludingSpecialsArb,
  lastPublished: fc.option(fc.constant('2026-01-01T00:00:00Z'), { nil: undefined }),
});

const auditResultArb: fc.Arbitrary<AuditResult> = fc
  .tuple(
    safeRepoNameArb,
    fc.array(auditRowArb, { maxLength: 12 }),
    fc.array(orphanArb, { maxLength: 6 }),
  )
  .map(([org, rawRows, orphans]) => {
    const seenNames = new Set<string>();
    const rows = rawRows.filter((r) => {
      if (seenNames.has(r.repo.name)) return false;
      seenNames.add(r.repo.name);
      return true;
    });
    return {
      org,
      generatedAt: '2026-01-01T00:00:00Z',
      repoCount: rows.length,
      rows,
      orphans,
    };
  });

const hostilePathArb = fc.oneof(
  fc.constantFrom(
    '',
    '.',
    '..',
    '../evil',
    'a/b',
    'a\\b',
    'repo?x=1',
    'repo#frag',
    'repo%2fother',
    'repo name',
    'repo\0null',
    'repo\nline',
  ),
  fc
    .string({ minLength: 1, maxLength: 40 })
    .filter((s) => s === '.' || s === '..' || !/^[A-Za-z0-9._-]+$/.test(s)),
);

// ---------------------------------------------------------------------------
// 1. Semver property-based fuzzing
// ---------------------------------------------------------------------------

describe('fuzz: semver', () => {
  it('satisfies total-order axioms for valid semvers', () => {
    fc.assert(
      fc.property(semverStringArb, semverStringArb, semverStringArb, (a, b, c) => {
        expect(compareSemver(a, a)).toBe(0);
        const ab = compareSemver(a, b);
        const ba = compareSemver(b, a);
        expect(ab).not.toBeNull();
        expect(ba).not.toBeNull();
        expect(ab).toBe(ba === 0 ? 0 : -ba!);
        expect(isDrift(a, b)).toBe(ab === 1);

        const bc = compareSemver(b, c);
        const ac = compareSemver(a, c);
        if (ab! <= 0 && bc! <= 0) {
          expect(ac! <= 0).toBe(true);
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('never crashes on arbitrary strings or non-strings and rejects malformed inputs', () => {
    fc.assert(
      fc.property(fc.anything(), fc.anything(), (a, b) => {
        const res = compareSemver(a as string, b as string);
        expect([null, -1, 0, 1]).toContain(res);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );

    const malformed = [
      '',
      '.',
      '..',
      '1.2.',
      '1..3',
      '-1.2.3',
      '1.-2.3',
      '1.2.Infinity',
      '1.2.1e5',
      '0x1.0x2.0x3',
      '1.2.3beta',
      '1.2.99999999999999999999',
    ];
    for (const bad of malformed) {
      expect(compareSemver(bad, '1.0.0')).toBeNull();
      expect(isDrift(bad, '1.0.0')).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Config & repo/org name validation fuzzing
// ---------------------------------------------------------------------------

describe('fuzz: config & validation', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'regsync-fuzz-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    delete (Object.prototype as Record<string, unknown>).polluted;
  });

  it('validateRepoName accepts all valid GitHub repo names and rejects any unsafe string', () => {
    fc.assert(
      fc.property(safeRepoNameArb, (name) => {
        expect(validateRepoName(name, 'repo')).toBe(name);
        expect(validatePruneRepo(name)).toBe(name);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );

    fc.assert(
      fc.property(hostilePathArb, (bad) => {
        expect(() => validateRepoName(bad, 'repo')).toThrow(SyncError);
        expect(() => validatePruneRepo(bad)).toThrow(SyncError);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('loadConfig resists malformed JSON, invalid field types, path traversal, and prototype pollution', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (payload) => {
        writeFileSync(join(tmpDir, 'registry-sync.config.json'), JSON.stringify(payload));
        try {
          const cfg = loadConfig(tmpDir);
          expect(typeof cfg.org).toBe('string');
          expect(Array.isArray(cfg.exclude)).toBe(true);
          expect(typeof cfg.targets.npm.enabled).toBe('boolean');
          expect(typeof cfg.targets.ghcr.enabled).toBe('boolean');
        } catch (err) {
          expect(err).toBeInstanceOf(SyncError);
          expect((err as SyncError).code).toBe('CONFIG_INVALID');
        }
        expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );

    // Explicit prototype pollution & malformed config edge cases
    const badConfigs = [
      '{"__proto__": {"polluted": true}, "org": "valid-org"}',
      '{"org": "../evil"}',
      '{"org": ""}',
      '{"exclude": "not-an-array"}',
      '{"exclude": [123]}',
      '{"targets": null}',
      '{"targets": {"npm": "yes"}}',
      '{"targets": {"ghcr": {"enabled": "true"}}}',
      '[]',
      'null',
      '"hello"',
    ];
    for (const raw of badConfigs) {
      writeFileSync(join(tmpDir, 'registry-sync.config.json'), raw);
      if (raw.includes('valid-org')) {
        const cfg = loadConfig(tmpDir);
        expect(cfg.org).toBe('valid-org');
        expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
      } else {
        expect(() => loadConfig(tmpDir)).toThrow(SyncError);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Plan, Diff, and Formatters property-based fuzzing
// ---------------------------------------------------------------------------

describe('fuzz: plan, diff, and formatters', () => {
  afterEach(() => {
    delete (Object.prototype as Record<string, unknown>).polluted;
  });

  it('plan maintains action-order, summary invariants, and archived read-only guarantee', () => {
    const typeOrder: Record<string, number> = {
      publish: 0,
      update: 1,
      'scaffold-workflow': 2,
      prune: 3,
      skip: 4,
    };

    fc.assert(
      fc.property(
        auditResultArb,
        fc.constantFrom<RegistryTarget | 'all'>('all', 'npmjs', 'ghcr'),
        (auditRes, targetFilter) => {
          const cfg = { ...defaultConfig(), org: auditRes.org };
          const result = plan(auditRes, cfg, targetFilter);

          // Summary matches action counts exactly
          expect(result.summary.publish).toBe(
            result.actions.filter((a) => a.type === 'publish').length,
          );
          expect(result.summary.update).toBe(
            result.actions.filter((a) => a.type === 'update').length,
          );
          expect(result.summary.scaffold).toBe(
            result.actions.filter((a) => a.type === 'scaffold-workflow').length,
          );
          expect(result.summary.prune).toBe(
            result.actions.filter((a) => a.type === 'prune').length,
          );
          expect(result.summary.skip).toBe(
            result.actions.filter((a) => a.type === 'skip').length,
          );

          // Monotonic sort order
          for (let i = 1; i < result.actions.length; i++) {
            expect(typeOrder[result.actions[i - 1].type]).toBeLessThanOrEqual(
              typeOrder[result.actions[i].type],
            );
          }

          // Archived repos never emit actionable mutations
          const archivedNames = new Set(
            auditRes.rows.filter((r) => r.repo.archived).map((r) => r.repo.name),
          );
          for (const action of result.actions) {
            if (action.type !== 'prune' && archivedNames.has(action.repo)) {
              expect(action.type).toBe('skip');
              expect(action.skipReason).toBe('archived');
            }
            if (targetFilter !== 'all') {
              expect(action.target).toBe(targetFilter);
            }
          }

          // Formatters never crash and JSON round-trips
          expect(typeof formatAuditTable(auditRes)).toBe('string');
          expect(typeof formatAuditMarkdown(auditRes)).toBe('string');
          expect(JSON.parse(formatAuditJson(auditRes)).org).toBe(auditRes.org);
          expect(typeof formatPlanTable(result)).toBe('string');
          expect(typeof formatPlanMarkdown(result)).toBe('string');
          expect(JSON.parse(formatPlanJson(result)).org).toBe(auditRes.org);
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('diff preserves reflexivity, summary consistency, and formatter safety', () => {
    fc.assert(
      fc.property(auditResultArb, auditResultArb, (before, after) => {
        const selfDiff = diff(before, before);
        expect(selfDiff.summary.newDrift).toBe(0);
        expect(selfDiff.summary.resolved).toBe(0);
        expect(selfDiff.summary.worsened).toBe(0);
        expect(selfDiff.summary.newRepos).toBe(0);
        expect(selfDiff.summary.removedRepos).toBe(0);
        expect(selfDiff.summary.newOrphans).toBe(0);
        expect(selfDiff.summary.removedOrphans).toBe(0);

        const d = diff(before, after);
        expect(d.summary.newDrift).toBe(
          d.entries.filter((e) => e.change === 'new_drift').length,
        );
        expect(d.summary.resolved).toBe(
          d.entries.filter((e) => e.change === 'resolved').length,
        );
        expect(d.summary.worsened).toBe(
          d.entries.filter((e) => e.change === 'worsened').length,
        );
        expect(d.summary.unchanged).toBe(
          d.entries.filter((e) => e.change === 'unchanged').length,
        );
        expect(d.summary.newRepos).toBe(
          d.entries.filter((e) => e.change === 'new_repo').length,
        );
        expect(d.summary.removedRepos).toBe(
          d.entries.filter((e) => e.change === 'removed_repo').length,
        );
        expect(d.summary.newOrphans).toBe(d.orphans.added.length);
        expect(d.summary.removedOrphans).toBe(d.orphans.removed.length);

        expect(typeof formatDiffTable(d)).toBe('string');
        expect(typeof formatDiffMarkdown(d)).toBe('string');
        expect(JSON.parse(formatDiffJson(d)).org).toBe(after.org);
        expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );

    // Tolerates missing optional arrays on hand-constructed objects
    const sparse = { org: 'o', generatedAt: 't', repoCount: 0 } as unknown as AuditResult;
    expect(diff(sparse, sparse).entries).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 4. CLI arg parsing & audit file loading fuzzing
// ---------------------------------------------------------------------------

describe('fuzz: cli parseArgs & loadAuditFromFile', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'regsync-cli-fuzz-'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit');
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parseArgs never throws unexpected errors on arbitrary argv arrays', () => {
    const flagTokenArb = fc.oneof(
      fc.constantFrom(
        '--org',
        '--format',
        '-f',
        '--target',
        '--type',
        '-t',
        '--confirm',
        '--include-archived',
        '--concurrency',
        '-c',
        '--from',
        '--before',
        '--out',
        '-o',
        '--limit',
        '--json',
        '--help',
        '-h',
        '--version',
        '-v',
      ),
      fc.string({ maxLength: 20 }),
    );

    fc.assert(
      fc.property(fc.array(flagTokenArb, { maxLength: 16 }), (argv) => {
        try {
          const parsed = parseArgs(argv);
          expect(typeof parsed.command).toBe('string');
        } catch (err) {
          expect(err).toBeInstanceOf(Error);
          expect((err as Error).message).toBe('process.exit');
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('loadAuditFromFile validates JSON structure strictly before returning', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (payload) => {
        const file = join(tmpDir, 'audit.json');
        writeFileSync(file, JSON.stringify(payload));
        try {
          const loaded = loadAuditFromFile(file);
          expect(typeof loaded.org).toBe('string');
          expect(loaded.org.length).toBeGreaterThan(0);
          expect(Array.isArray(loaded.rows)).toBe(true);
          expect(Array.isArray(loaded.orphans)).toBe(true);
        } catch (err) {
          expect(err).toBeInstanceOf(SyncError);
          expect((err as SyncError).code).toBe('INPUT_INVALID_FILE');
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );

    const file = join(tmpDir, 'valid-no-orphans.json');
    writeFileSync(
      file,
      JSON.stringify({
        org: 'demo',
        generatedAt: '2026-01-01T00:00:00Z',
        repoCount: 0,
        rows: [],
      }),
    );
    expect(loadAuditFromFile(file).orphans).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 5. Path-traversal & SSRF / token-leak security fuzzing
// ---------------------------------------------------------------------------

describe('fuzz: path traversal & SSRF protection', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('apply refuses path-traversal org or repo across all actionable types without calling fetch', async () => {
    await fc.assert(
      fc.asyncProperty(
        hostilePathArb,
        fc.constantFrom<'publish' | 'update' | 'scaffold-workflow' | 'prune'>(
          'publish',
          'update',
          'scaffold-workflow',
          'prune',
        ),
        async (badSegment, actionType) => {
          const mockFetch = vi.mocked(globalThis.fetch);
          mockFetch.mockClear();

          const badRepoPlan = {
            org: 'safe-org',
            generatedAt: '2026-01-01T00:00:00Z',
            actions: [
              {
                type: actionType,
                target: 'npmjs' as const,
                repo: badSegment,
                details: 'fuzz',
                risk: 'high' as const,
              },
            ],
            summary: { publish: 1, update: 0, scaffold: 0, prune: 0, skip: 0 },
          };
          const res1 = await apply(badRepoPlan, { ...defaultConfig(), org: 'safe-org' });
          expect(mockFetch).not.toHaveBeenCalled();
          expect(res1.summary.failed).toBe(1);

          const badOrgPlan = {
            ...badRepoPlan,
            org: badSegment,
            actions: [
              {
                type: actionType,
                target: 'npmjs' as const,
                repo: 'safe-repo',
                details: 'fuzz',
                risk: 'high' as const,
              },
            ],
          };
          const res2 = await apply(badOrgPlan, { ...defaultConfig(), org: badSegment });
          expect(mockFetch).not.toHaveBeenCalled();
          expect(res2.summary.failed).toBe(1);
        },
      ),
      { seed: SEED, numRuns: 50 },
    );
  });

  it('providers reject path-traversal org and repo names before issuing network calls', async () => {
    await fc.assert(
      fc.asyncProperty(hostilePathArb, async (bad) => {
        const mockFetch = vi.mocked(globalThis.fetch);
        mockFetch.mockClear();

        await expect(listOrgRepos(bad)).rejects.toThrow(SyncError);
        await expect(readFileContent(bad, 'safe-repo', 'README.md')).rejects.toThrow(SyncError);
        await expect(readFileContent('safe-org', bad, 'README.md')).rejects.toThrow(SyncError);
        await expect(readPackageJson(bad, 'safe-repo')).rejects.toThrow(SyncError);
        await expect(hasDockerfile(bad, 'safe-repo')).rejects.toThrow(SyncError);
        await expect(listGhcrPackages(bad)).rejects.toThrow(SyncError);
        await expect(getGhcrPackage(bad, 'pkg')).rejects.toThrow(SyncError);

        expect(mockFetch).not.toHaveBeenCalled();
      }),
      { seed: SEED, numRuns: 40 },
    );

    // Non-object package.json payloads return null cleanly
    for (const nonObj of ['null', '[]', '"str"', '42']) {
      vi.mocked(globalThis.fetch).mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: 'file',
            content: Buffer.from(nonObj).toString('base64'),
          }),
          { status: 200 },
        ),
      );
      expect(await readPackageJson('safe-org', 'safe-repo')).toBeNull();
    }
  });

  it('fetchGitHubPaginated ignores Link rel="next" headers pointing off api.github.com', async () => {
    const evilOrigins = [
      'https://evil.example.com/steal-token',
      'http://api.github.com/downgrade',
      'https://api.github.com.evil.com/spoof',
      'not-a-url',
    ];
    for (const evilUrl of evilOrigins) {
      const mockFetch = vi.mocked(globalThis.fetch);
      mockFetch.mockReset();
      mockFetch.mockResolvedValueOnce(
        new Response(JSON.stringify([{ id: 1 }]), {
          status: 200,
          headers: { link: `<${evilUrl}>; rel="next"` },
        }),
      );
      const data = await fetchGitHubPaginated('/orgs/safe-org/repos');
      expect(data).toEqual([{ id: 1 }]);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    }
  });
});
