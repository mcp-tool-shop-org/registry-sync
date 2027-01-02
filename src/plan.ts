import type {
  AuditResult,
  AuditRow,
  SyncConfig,
  PlanResult,
  PlannedAction,
  RegistryTarget,
} from './types.js';
import { validateBranchName, validatePruneRepo } from './config.js';

/**
 * Detects if a repo is a VS Code extension (should not be published to npm).
 * Rules:
 *  - topics include 'vscode-extension' (high confidence)
 *  - repo name ends with '-vscode'
 *  - package name ends with '-vscode' or starts with 'vscode-'
 */
function isSuspectedVscodeExtension(row: AuditRow): boolean {
  const topics = row.repo.topics.map((t) => t.toLowerCase());
  if (topics.includes('vscode-extension')) return true;

  const repoName = row.repo.name.toLowerCase();
  if (repoName.endsWith('-vscode')) return true;

  const pkgName = (row.repo.packageJsonName || '').toLowerCase();
  if (pkgName.endsWith('-vscode') || pkgName.startsWith('vscode-')) return true;

  return false;
}

export function plan(
  auditResult: AuditResult,
  config: SyncConfig,
  targetFilter?: RegistryTarget | 'all',
): PlanResult {
  const actions: PlannedAction[] = [];
  const filter = targetFilter || 'all';

  for (const row of auditResult.rows) {
    for (const presence of row.presence) {
      // Apply target filter
      if (filter !== 'all' && presence.registry !== filter) continue;

      // GitHub makes archived repos read-only, so any issue or PR apply opened there would fail.
      if (row.repo.archived) {
        actions.push({
          type: 'skip',
          target: presence.registry,
          repo: row.repo.name,
          details: `Archived repo, read-only on GitHub (${presence.drift})`,
          risk: 'low',
          skipReason: 'archived',
        });
        continue;
      }

      switch (presence.drift) {
        case 'behind':
          actions.push({
            type: 'update',
            target: presence.registry,
            repo: row.repo.name,
            fromVersion: presence.publishedVersion,
            toVersion: row.repo.packageJsonVersion,
            details: `Published ${presence.publishedVersion} < repo ${row.repo.packageJsonVersion}`,
            risk: 'low',
          });
          break;

        case 'missing':
          if (presence.registry === 'npmjs') {
            // Check if this is a VS Code extension — skip npm publish
            if (isSuspectedVscodeExtension(row)) {
              actions.push({
                type: 'skip',
                target: presence.registry,
                repo: row.repo.name,
                details: 'Suspected VS Code extension — not an npm publish target',
                risk: 'low',
                skipReason: 'suspected-vscode-extension',
                suggestedTarget: 'vscode-marketplace',
              });
            } else {
              actions.push({
                type: 'publish',
                target: presence.registry,
                repo: row.repo.name,
                toVersion: row.repo.packageJsonVersion,
                details: `Not yet published to npmjs (repo has v${row.repo.packageJsonVersion || 'unknown'})`,
                risk: 'medium',
              });
            }
          } else if (presence.registry === 'ghcr') {
            const rawBranch =
              typeof row.repo.defaultBranch === 'string'
                ? row.repo.defaultBranch.trim()
                : row.repo.defaultBranch;
            const defaultBranch =
              rawBranch === undefined || rawBranch === ''
                ? undefined
                : validateBranchName(rawBranch, 'defaultBranch');
            actions.push({
              type: 'scaffold-workflow',
              target: presence.registry,
              repo: row.repo.name,
              defaultBranch,
              details: 'Dockerfile exists but no GHCR image published',
              risk: 'medium',
            });
          }
          break;

        case 'ahead':
          actions.push({
            type: 'skip',
            target: presence.registry,
            repo: row.repo.name,
            details: `Published ${presence.publishedVersion} > repo ${row.repo.packageJsonVersion ?? 'unknown'} (rollback or hotfix?)`,
            risk: 'medium',
            skipReason: 'ahead',
          });
          break;

        case 'current':
        case 'private':
        case 'excluded':
          actions.push({
            type: 'skip',
            target: presence.registry,
            repo: row.repo.name,
            details:
              presence.drift === 'current'
                ? `Up to date (${presence.publishedVersion})`
                : `Skipped (${presence.drift})`,
            risk: 'low',
            skipReason: presence.drift,
          });
          break;
      }
    }
  }

  // Add orphan prune actions. An orphan has no repo of its own to hold the issue,
  // so it goes to the tracking repo, and the plan says so.
  // Re-validated here (not just in loadConfig) so a programmatically built
  // config that bypasses loadConfig can't smuggle a path-breaking value
  // into the GitHub issues URL built in apply.ts.
  const pruneRepo = validatePruneRepo(config.pruneRepo);
  for (const orphan of auditResult.orphans) {
    if (filter !== 'all' && orphan.registry !== filter) continue;
    actions.push({
      type: 'prune',
      target: orphan.registry,
      repo: orphan.packageName,
      issueRepo: pruneRepo,
      details: `Orphaned ${orphan.registry} package — no matching repo in the audit; issue goes to ${pruneRepo}`,
      risk: 'high',
    });
  }

  // Sort: actionable first (publish > update > scaffold > prune > skip)
  const typeOrder: Record<string, number> = {
    publish: 0,
    update: 1,
    'scaffold-workflow': 2,
    prune: 3,
    skip: 4,
  };
  actions.sort((a, b) => (typeOrder[a.type] ?? 5) - (typeOrder[b.type] ?? 5));

  const summary = {
    publish: actions.filter((a) => a.type === 'publish').length,
    update: actions.filter((a) => a.type === 'update').length,
    scaffold: actions.filter((a) => a.type === 'scaffold-workflow').length,
    prune: actions.filter((a) => a.type === 'prune').length,
    skip: actions.filter((a) => a.type === 'skip').length,
  };

  return {
    org: auditResult.org,
    generatedAt: new Date().toISOString(),
    actions,
    summary,
  };
}
