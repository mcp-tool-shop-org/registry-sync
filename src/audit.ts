import type {
  SyncConfig,
  AuditResult,
  AuditRow,
  RepoInfo,
  RegistryPresence,
  OrphanEntry,
} from './types.js';
import { pLimit } from './fetch.js';
import { compareSemver } from './semver.js';
import {
  listOrgRepos,
  probeReposBatch,
  readPackageJson,
  hasDockerfile as checkDockerfile,
} from './providers/github.js';
import type { ParsedPackageJson } from './providers/github.js';
import { getNpmPackageInfo } from './providers/npm.js';
import { listGhcrPackages } from './providers/ghcr.js';

const DEFAULT_CONCURRENCY = 5;
const GRAPHQL_PROBE_BATCH_SIZE = 25;

export interface AuditProgress {
  phase: string;
  current: number;
  total: number;
}

export interface AuditOptions {
  concurrency?: number;
  /** Keep archived repos in the audit. plan() turns their actions into skips. */
  includeArchived?: boolean;
}

export async function audit(
  config: SyncConfig,
  onProgress?: (p: AuditProgress) => void,
  options?: AuditOptions,
): Promise<AuditResult> {
  const concurrency = options?.concurrency ?? DEFAULT_CONCURRENCY;
  const progress = (phase: string, current: number, total: number) =>
    onProgress?.({ phase, current, total });

  // 1. List all org repos
  progress('Listing repos', 0, 0);
  const allRepos = await listOrgRepos(config.org);
  progress('Listing repos', allRepos.length, allRepos.length);

  // 2. Filter
  const repos = allRepos.filter(
    (r) => (options?.includeArchived || !r.archived) && !config.exclude.includes(r.name),
  );

  // 3. Enrich each repo with only the enabled target probes (batched via GraphQL, REST fallback)
  const needNpm = config.targets.npm.enabled;
  const needGhcr = config.targets.ghcr.enabled;
  const limit = pLimit(concurrency);
  const npmLimit = pLimit(concurrency);
  let scanned = 0;
  let checked = 0;

  const buildRow = async (
    repo: RepoInfo,
    pkg: ParsedPackageJson | null,
    dockerfile: boolean,
  ): Promise<AuditRow> => {
    const enrichedRepo: RepoInfo = {
      ...repo,
      hasPackageJson: pkg !== null,
      hasDockerfile: dockerfile,
      packageJsonName: pkg?.name,
      packageJsonVersion: pkg?.version,
      packageJsonPrivate: pkg?.private,
    };

    progress('Scanning repos', ++scanned, repos.length);
    const presence: RegistryPresence[] = [];
    if (needNpm && pkg?.private) {
      presence.push({ registry: 'npmjs', published: false, drift: 'private' });
    } else if (needNpm && pkg?.name) {
      // Start npm as soon as this repository is ready.
      const name = pkg.name;
      const npmInfo = await npmLimit(() => getNpmPackageInfo(name));
      if (npmInfo) {
        const cmp = compareSemver(
          pkg.version || '0.0.0',
          npmInfo.latestVersion,
        );
        const drift = cmp === 1 ? 'behind' : cmp === 0 ? 'current' : 'ahead';
        presence.push({
          registry: 'npmjs',
          published: true,
          publishedVersion: npmInfo.latestVersion,
          lastPublished: npmInfo.lastPublished,
          drift,
        });
      } else {
        presence.push({
          registry: 'npmjs',
          published: false,
          drift: 'missing',
        });
      }
    }
    if (needNpm) progress('Checking npm', ++checked, repos.length);
    return { repo: enrichedRepo, presence };
  };

  const scanChunks = async (): Promise<AuditRow[]> => {
    if (!needNpm && !needGhcr) {
      return Promise.all(repos.map((repo) => buildRow(repo, null, false)));
    }

    const chunks: RepoInfo[][] = [];
    for (let i = 0; i < repos.length; i += GRAPHQL_PROBE_BATCH_SIZE) {
      chunks.push(repos.slice(i, i + GRAPHQL_PROBE_BATCH_SIZE));
    }

    const chunkRows = await Promise.all(
      chunks.map(async (chunk): Promise<AuditRow[]> => {
        const targets = chunk.map((repo) => {
          const [owner] = repo.fullName.split('/');
          return { owner, name: repo.name };
        });
        const batchProbes = await limit(() =>
          probeReposBatch(targets, {
            needPackageJson: needNpm,
            needDockerfile: needGhcr,
          }),
        );

        if (batchProbes) {
          return Promise.all(
            chunk.map((repo, idx) => {
              const key = `${targets[idx].owner}/${targets[idx].name}`;
              const probe = batchProbes.get(key);
              return buildRow(
                repo,
                probe?.packageJson ?? null,
                probe?.hasDockerfile ?? false,
              );
            }),
          );
        }

        // Fallback to per-repo REST probes only for enabled targets.
        return Promise.all(
          chunk.map(async (repo) => {
            const [owner] = repo.fullName.split('/');
            const [pkg, dockerfile] = await Promise.all([
              needNpm ? limit(() => readPackageJson(owner, repo.name)) : Promise.resolve(null),
              needGhcr ? limit(() => checkDockerfile(owner, repo.name)) : Promise.resolve(false),
            ]);
            return buildRow(repo, pkg, dockerfile);
          }),
        );
      }),
    );

    return chunkRows.flat();
  };

  const [containers, rows] = await Promise.all([
    needGhcr
      ? limit(() => {
          progress('Checking GHCR', 0, 0);
          return listGhcrPackages(config.org);
        })
      : [],
    scanChunks(),
  ]);

  // 4. Check GHCR presence
  const orphans: OrphanEntry[] = [];

  if (config.targets.ghcr.enabled) {
    const repoNames = new Set(rows.map(r => r.repo.name));

    for (const container of containers) {
      // Normalize: GHCR names may use nested paths like "claude-toolstack/gateway"
      const baseName = container.name.split('/')[0];

      if (repoNames.has(baseName) || repoNames.has(container.name)) {
        // Find matching row and add GHCR presence
        const row = rows.find(
          (r) => r.repo.name === baseName || r.repo.name === container.name,
        );
        if (row) {
          row.presence.push({
            registry: 'ghcr',
            published: true,
            lastPublished: container.updatedAt,
            drift: 'current', // Can't easily compare container versions in v1
          });
        }
      } else {
        orphans.push({
          registry: 'ghcr',
          packageName: container.name,
          lastPublished: container.updatedAt,
        });
      }
    }

    // Add GHCR "missing" for repos with Dockerfile but no container
    for (const row of rows) {
      if (
        row.repo.hasDockerfile &&
        !row.presence.some((p) => p.registry === 'ghcr')
      ) {
        row.presence.push({
          registry: 'ghcr',
          published: false,
          drift: 'missing',
        });
      }
    }

    progress('Checking GHCR', containers.length, containers.length);
  }

  // Sort rows: actionable first, then alphabetical
  rows.sort((a, b) => {
    const aScore = a.presence.some((p) => p.drift === 'behind' || p.drift === 'missing') ? 0 : 1;
    const bScore = b.presence.some((p) => p.drift === 'behind' || p.drift === 'missing') ? 0 : 1;
    if (aScore !== bScore) return aScore - bScore;
    return a.repo.name.localeCompare(b.repo.name);
  });

  return {
    org: config.org,
    generatedAt: new Date().toISOString(),
    repoCount: rows.length,
    rows,
    orphans,
  };
}
