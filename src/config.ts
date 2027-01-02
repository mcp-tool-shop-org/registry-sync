import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import type { SyncConfig } from './types.js';
import { SyncError } from './errors.js';

const CONFIG_FILENAME = 'registry-sync.config.json';

/** Where apply files prune issues: an orphaned package has no repo of its own. */
export const DEFAULT_PRUNE_REPO = '.github';

/** GitHub's repository-name rule: ASCII letters, digits, `.`, `_`, `-`. */
const REPO_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;

/** Characters forbidden in Git branch ref names or unsafe in GitHub API URLs. */
const UNSAFE_BRANCH_CHARS = /[\s?#%\\~^:*]/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates that `value` is a safe Git branch name for GitHub API ref paths.
 * Rejects empty strings, leading/trailing/empty slashes, dot segments (`.` / `..`),
 * `..` sequences, whitespace, ASCII control characters, URL/percent-encoding
 * metacharacters (`?`, `#`, `%`), and git-forbidden ref characters.
 */
export function validateBranchName(value: unknown, field = 'defaultBranch'): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.includes('..') ||
    value.includes('[') ||
    value.includes('@{') ||
    hasControlChar(value) ||
    UNSAFE_BRANCH_CHARS.test(value)
  ) {
    throw new SyncError(
      'CONFIG_INVALID',
      `Invalid ${field}: ${JSON.stringify(value)}`,
      `${field} must be a valid Git branch name without traversal segments, whitespace, control characters, or URL metacharacters.`,
    );
  }

  const segments = value.split('/');
  if (
    segments.some(
      (seg) =>
        seg.length === 0 ||
        seg.startsWith('.') ||
        seg.endsWith('.') ||
        seg.endsWith('.lock'),
    )
  ) {
    throw new SyncError(
      'CONFIG_INVALID',
      `Invalid ${field}: ${JSON.stringify(value)}`,
      `${field} must be a valid Git branch name without traversal segments, whitespace, control characters, or URL metacharacters.`,
    );
  }

  return value;
}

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateExcludeList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new SyncError(
      'CONFIG_INVALID',
      'Invalid exclude: must be an array of strings',
      'Set "exclude" to an array of repository name strings.',
    );
  }
  return [...value];
}

function validateTargetEnabled(
  targets: unknown,
  key: 'npm' | 'ghcr',
  fallback: boolean,
): boolean {
  if (targets === undefined) return fallback;
  if (!isPlainObject(targets)) {
    throw new SyncError(
      'CONFIG_INVALID',
      'Invalid targets: must be an object',
      'Set "targets" to an object with optional "npm" and "ghcr" settings.',
    );
  }
  const entry = targets[key];
  if (entry === undefined) return fallback;
  if (!isPlainObject(entry)) {
    throw new SyncError(
      'CONFIG_INVALID',
      `Invalid targets.${key}: must be an object`,
      `Set "targets.${key}" to an object like { "enabled": true }.`,
    );
  }
  if (entry.enabled === undefined) return fallback;
  if (typeof entry.enabled !== 'boolean') {
    throw new SyncError(
      'CONFIG_INVALID',
      `Invalid targets.${key}.enabled: must be a boolean`,
      `Set "targets.${key}.enabled" to true or false.`,
    );
  }
  return entry.enabled;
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
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      throw new SyncError(
        'CONFIG_INVALID',
        `Invalid config in ${filePath}: root must be a JSON object`,
        'Ensure the config file contains a JSON object.',
      );
    }

    const defaults = defaultConfig();
    const org =
      parsed.org === undefined ? defaults.org : validateRepoName(parsed.org, 'org');
    const exclude = validateExcludeList(parsed.exclude) ?? defaults.exclude;

    return {
      org,
      exclude,
      targets: {
        npm: { enabled: validateTargetEnabled(parsed.targets, 'npm', defaults.targets.npm.enabled) },
        ghcr: { enabled: validateTargetEnabled(parsed.targets, 'ghcr', defaults.targets.ghcr.enabled) },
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
