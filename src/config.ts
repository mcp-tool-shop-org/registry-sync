import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import type { SyncConfig } from './types.js';
import { SyncError } from './errors.js';

const CONFIG_FILENAME = 'registry-sync.config.json';

/** Where apply files prune issues: an orphaned package has no repo of its own. */
export const DEFAULT_PRUNE_REPO = '.github';

/** GitHub's repository-name rule: ASCII letters, digits, `.`, `_`, `-`. */
const REPO_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;

/**
 * Validates that `value` is safe to drop into a GitHub API path segment as a
 * repository name, rejecting anything that could alter the URL (`/`, `..`,
 * whitespace, encoded characters, or an empty string). Throws `CONFIG_INVALID`
 * (naming `field` in the message) when it isn't.
 */
export function validateRepoName(value: unknown, field = 'repo name'): string {
  if (
    typeof value !== 'string' ||
    value === '.' ||
    value === '..' ||
    !REPO_NAME_PATTERN.test(value)
  ) {
    throw new SyncError(
      'CONFIG_INVALID',
      `Invalid ${field}: ${JSON.stringify(value)}`,
      `${field} must be a non-empty repository name matching GitHub's rules ` +
        '(letters, digits, ".", "_", "-" only), and not "." or "..".',
    );
  }

  return value;
}

/**
 * Validates a `pruneRepo` config value.
 *
 * - `undefined` (the field was omitted) returns `DEFAULT_PRUNE_REPO`.
 * - Anything else — including an explicit empty string, a non-string, or a
 *   value that fails `validateRepoName` — throws `CONFIG_INVALID`.
 */
export function validatePruneRepo(value: unknown): string {
  if (value === undefined) return DEFAULT_PRUNE_REPO;
  return validateRepoName(value, 'pruneRepo');
}

export function defaultConfig(): SyncConfig {
  return {
    org: 'mcp-tool-shop-org',
    exclude: ['.github', 'brand', 'mcp-tool-shop.github.io'],
    targets: {
      npm: { enabled: true },
      ghcr: { enabled: true },
    },
    pruneRepo: DEFAULT_PRUNE_REPO,
  };
}

export function loadConfig(startDir?: string): SyncConfig {
  const dir = startDir || process.cwd();
  const filePath = findConfigUp(dir);
  if (!filePath) return defaultConfig();

  try {
    const raw = readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<SyncConfig>;
    const defaults = defaultConfig();

    return {
      org: parsed.org || defaults.org,
      exclude: parsed.exclude || defaults.exclude,
      targets: {
        npm: { enabled: parsed.targets?.npm?.enabled ?? defaults.targets.npm.enabled },
        ghcr: { enabled: parsed.targets?.ghcr?.enabled ?? defaults.targets.ghcr.enabled },
      },
      pruneRepo: validatePruneRepo(parsed.pruneRepo),
    };
  } catch (err) {
    if (err instanceof SyncError) throw err;
    throw new SyncError(
      'CONFIG_INVALID',
      `Failed to parse ${filePath}`,
      'Ensure the config file is valid JSON',
      { cause: err instanceof Error ? err : undefined },
    );
  }
}

function findConfigUp(startDir: string): string | null {
  let dir = startDir;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const candidate = join(dir, CONFIG_FILENAME);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function starterConfig(): string {
  return JSON.stringify(defaultConfig(), null, 2) + '\n';
}
