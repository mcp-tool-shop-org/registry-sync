import { fetchGitHub, fetchGitHubGraphQL, fetchGitHubPaginated, headGitHub } from '../fetch.js';
import { validateRepoName } from '../config.js';
import { SyncError } from '../errors.js';
import type { RepoInfo } from '../types.js';

// --- Raw GitHub API response shapes ---

interface GitHubRepo {
  name: string;
  full_name: string;
  language: string | null;
  archived: boolean;
  private: boolean;
  pushed_at: string;
  topics?: string[];
  default_branch: string;
  fork: boolean;
}

interface GitHubContent {
  type: string;
  content?: string;
  encoding?: string;
}

interface GraphQLRepoProbeNode {
  packageJson?: { text?: string } | null;
  dockerfile?: { __typename?: string } | null;
}

export interface RepoProbeTarget {
  owner: string;
  name: string;
}

export interface RepoProbeOptions {
  needPackageJson: boolean;
  needDockerfile: boolean;
}

export interface RepoProbeResult {
  packageJson: ParsedPackageJson | null;
  hasDockerfile: boolean;
}

function parsePackageJsonContent(content: string | null | undefined): ParsedPackageJson | null {
  if (!content) return null;
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as ParsedPackageJson;
  } catch {
    return null;
  }
}

// --- Public API ---

export async function listOrgRepos(org: string): Promise<RepoInfo[]> {
  const validOrg = validateRepoName(org, 'org');
  const raw = await fetchGitHubPaginated<GitHubRepo>(
    `/orgs/${validOrg}/repos?per_page=100&type=sources&sort=full_name`,
  );

  return raw
    .filter((r) => !r.fork)
    .map((r) => ({
      name: r.name,
      fullName: r.full_name,
      language: r.language,
      archived: r.archived,
      isPrivate: r.private,
      pushedAt: r.pushed_at,
      topics: r.topics ?? [],
      defaultBranch: r.default_branch,
      hasPackageJson: false,
      hasDockerfile: false,
    }));
}

export async function readFileContent(
  owner: string,
  repo: string,
  path: string,
): Promise<string | null> {
  const validOwner = validateRepoName(owner, 'owner');
  const validRepo = validateRepoName(repo, 'repo');
  const encodedPath = path
    .split('/')
    .filter((seg) => seg.length > 0)
    .map(encodeURIComponent)
    .join('/');
  const data = await fetchGitHub<GitHubContent>(
    `/repos/${validOwner}/${validRepo}/contents/${encodedPath}`,
  );
  if (!data || data.type !== 'file' || !data.content) return null;
  return Buffer.from(data.content, 'base64').toString('utf-8');
}

export interface ParsedPackageJson {
  name?: string;
  version?: string;
  private?: boolean;
  bin?: Record<string, string> | string;
  keywords?: string[];
  description?: string;
}

export async function readPackageJson(
  owner: string,
  repo: string,
): Promise<ParsedPackageJson | null> {
  const content = await readFileContent(owner, repo, 'package.json');
  return parsePackageJsonContent(content);
}

export async function hasDockerfile(
  owner: string,
  repo: string,
): Promise<boolean> {
  const validOwner = validateRepoName(owner, 'owner');
  const validRepo = validateRepoName(repo, 'repo');
  return headGitHub(`/repos/${validOwner}/${validRepo}/contents/Dockerfile`);
}

/**
 * Probe package.json and/or Dockerfile across a batch of repositories in a single
 * GitHub GraphQL request. Returns null if GraphQL is unavailable so callers can
 * fall back to per-repo REST probes.
 */
export async function probeReposBatch(
  repos: RepoProbeTarget[],
  options: RepoProbeOptions,
): Promise<Map<string, RepoProbeResult> | null> {
  const results = new Map<string, RepoProbeResult>();
  if (repos.length === 0 || (!options.needPackageJson && !options.needDockerfile)) {
    for (const r of repos) {
      results.set(`${r.owner}/${r.name}`, { packageJson: null, hasDockerfile: false });
    }
    return results;
  }

  const fields: string[] = [];
  if (options.needPackageJson) {
    fields.push('packageJson: object(expression: "HEAD:package.json") { ... on Blob { text } }');
  }
  if (options.needDockerfile) {
    fields.push('dockerfile: object(expression: "HEAD:Dockerfile") { __typename }');
  }
  const fieldBlock = fields.join(' ');

  const aliases = repos.map((r, idx) => {
    const validOwner = validateRepoName(r.owner, 'owner');
    const validName = validateRepoName(r.name, 'repo');
    return `r${idx}: repository(owner: ${JSON.stringify(validOwner)}, name: ${JSON.stringify(validName)}) { ${fieldBlock} }`;
  });
  const query = `query { ${aliases.join(' ')} }`;

  let data: Record<string, GraphQLRepoProbeNode | null> | null;
  try {
    data = await fetchGitHubGraphQL<Record<string, GraphQLRepoProbeNode | null>>(query);
  } catch (err) {
    if (err instanceof SyncError && err.code === 'GITHUB_RATE_LIMIT') {
      throw err;
    }
    return null;
  }

  if (!data) return null;

  for (let idx = 0; idx < repos.length; idx++) {
    const repo = repos[idx];
    const node = data[`r${idx}`];
    results.set(`${repo.owner}/${repo.name}`, {
      packageJson: options.needPackageJson ? parsePackageJsonContent(node?.packageJson?.text) : null,
      hasDockerfile: options.needDockerfile ? Boolean(node?.dockerfile) : false,
    });
  }
  return results;
}

