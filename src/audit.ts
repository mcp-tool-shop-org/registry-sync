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
  readPackageJson,
  hasDockerfile as checkDockerfile,
} from './providers/github.js';
import { getNpmPackageInfo } from './providers/npm.js';
import { listGhcrPackages } from './providers/ghcr.js';

const DEFAULT_CONCURRENCY = 5;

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

  // 3. Enrich each repo with package.json + Dockerfile info concurrently per repo
  const limit = pLimit(concurrency);
  const npmLimit = pLimit(concurrency);
  let scanned = 0;
  let checked = 0;
  const [containers, rows] = await Promise.all([
    config.targets.ghcr.enabled
      ? limit(() => {
          progress('Checking GHCR', 0, 0);
          return listGhcrPackages(config.org);
        })
      : [],
    Promise.all(repos.map(async (repo): Promise<AuditRow> => {
      const [owner] = repo.fullName.split('/');
      const [pkg, dockerfile] = await Promise.all([
        limit(() => readPackageJson(owner, repo.name)),
        limit(() => checkDockerfile(owner, repo.name)),
      ]);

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
      if (config.targets.npm.enabled && pkg?.private) {
        presence.push({ registry: 'npmjs', published: false, drift: 'private' });
      } else if (config.targets.npm.enabled && pkg?.name) {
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
      if (config.targets.npm.enabled) progress('Checking npm', ++checked, repos.length);
      return { repo: enrichedRepo, presence };
    })),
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
