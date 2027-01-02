import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultConfig,
  loadConfig,
  starterConfig,
  validateBranchName,
  validatePruneRepo,
  validateRepoName,
} from '../src/config.js';
import { SyncError } from '../src/errors.js';

describe('defaultConfig', () => {
  it('returns expected defaults', () => {
    const config = defaultConfig();
    expect(config.org).toBe('mcp-tool-shop-org');
    expect(config.exclude).toContain('.github');
    expect(config.exclude).toContain('brand');
    expect(config.targets.npm.enabled).toBe(true);
    expect(config.targets.ghcr.enabled).toBe(true);
    expect(config.pruneRepo).toBe('.github');
  });
});

describe('loadConfig', () => {
  it('returns defaults when no config file exists', () => {
    // Use a directory that definitely has no config file
    const config = loadConfig('/tmp');
    expect(config.org).toBe('mcp-tool-shop-org');
  });
});

describe('starterConfig', () => {
  it('returns valid JSON', () => {
    const starter = starterConfig();
    const parsed = JSON.parse(starter);
    expect(parsed.org).toBe('mcp-tool-shop-org');
    expect(parsed.targets).toBeDefined();
    expect(parsed.pruneRepo).toBe('.github');
  });

  it('ends with newline', () => {
    expect(starterConfig().endsWith('\n')).toBe(true);
  });
});

describe('loadConfig with config file', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'regsync-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('finds config in parent directory (walks up)', () => {
    writeFileSync(join(tmpDir, 'registry-sync.config.json'), JSON.stringify({ org: 'my-org' }));
    const subDir = join(tmpDir, 'sub');
    mkdirSync(subDir);
    const config = loadConfig(subDir);
    expect(config.org).toBe('my-org');
  });

  it('merges partial config with defaults', () => {
    writeFileSync(join(tmpDir, 'registry-sync.config.json'), JSON.stringify({ org: 'custom-org' }));
    const config = loadConfig(tmpDir);
    expect(config.org).toBe('custom-org');
    expect(config.targets.npm.enabled).toBe(true);
    expect(config.targets.ghcr.enabled).toBe(true);
    expect(config.pruneRepo).toBe('.github');
  });

  it('reads pruneRepo from the config file', () => {
    writeFileSync(join(tmpDir, 'registry-sync.config.json'), JSON.stringify({ pruneRepo: 'registry-tracker' }));
    expect(loadConfig(tmpDir).pruneRepo).toBe('registry-tracker');
  });

  it('overrides individual target flags', () => {
    writeFileSync(join(tmpDir, 'registry-sync.config.json'), JSON.stringify({
      targets: { npm: { enabled: false } },
    }));
    const config = loadConfig(tmpDir);
    expect(config.targets.npm.enabled).toBe(false);
    expect(config.targets.ghcr.enabled).toBe(true);
  });

  it('throws CONFIG_INVALID for malformed JSON', () => {
    writeFileSync(join(tmpDir, 'registry-sync.config.json'), '{bad json');
    expect(() => loadConfig(tmpDir)).toThrow(/Failed to parse/);
  });

  it('uses process.cwd() when startDir not provided', () => {
    const config = loadConfig();
    expect(config.org).toBeDefined();
  });

  it('refuses a pruneRepo that would alter the GitHub API URL path', () => {
    writeFileSync(
      join(tmpDir, 'registry-sync.config.json'),
      JSON.stringify({ pruneRepo: '../other' }),
    );
    expect(() => loadConfig(tmpDir)).toThrow(/pruneRepo/);
  });

  it('refuses an explicit empty-string pruneRepo instead of silently defaulting', () => {
    writeFileSync(join(tmpDir, 'registry-sync.config.json'), JSON.stringify({ pruneRepo: '' }));
    expect(() => loadConfig(tmpDir)).toThrow(SyncError);
    expect(() => loadConfig(tmpDir)).toThrow(/pruneRepo/);
  });

  it('defaults to .github when pruneRepo is omitted entirely', () => {
    writeFileSync(join(tmpDir, 'registry-sync.config.json'), JSON.stringify({ org: 'custom-org' }));
    expect(loadConfig(tmpDir).pruneRepo).toBe('.github');
  });
});

describe('validatePruneRepo', () => {
  it('defaults to .github when the value is omitted (undefined)', () => {
    expect(validatePruneRepo(undefined)).toBe('.github');
  });

  it.each([
    ['.github'],
    ['my-repo_1.0'],
    ['ops.meta'],
    ['registry-tracker'],
  ])('accepts a valid repo name: %s', (value) => {
    expect(validatePruneRepo(value)).toBe(value);
  });

  it.each([
    ['foo/bar'],
    ['..'],
    ['.'],
    [''],
    ['../other'],
    ['repo name'],
    ['repo?x=1'],
    [null],
    [42],
    [{ nested: true }],
  ])('refuses an invalid value with a named config error: %p', (value) => {
    let threw: unknown;
    try {
      validatePruneRepo(value as never);
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeInstanceOf(SyncError);
    expect((threw as SyncError).code).toBe('CONFIG_INVALID');
  });
});

describe('validateRepoName', () => {
  it('accepts valid GitHub repository names', () => {
    expect(validateRepoName('.github')).toBe('.github');
    expect(validateRepoName('my-repo_1.0')).toBe('my-repo_1.0');
    expect(validateRepoName('ops.meta')).toBe('ops.meta');
  });

  it('refuses path-breaking or empty values, naming the field in the error', () => {
    expect(() => validateRepoName('foo/bar', 'issueRepo')).toThrow(/issueRepo/);
    expect(() => validateRepoName('..', 'issueRepo')).toThrow(SyncError);
    expect(() => validateRepoName('', 'issueRepo')).toThrow(SyncError);
  });
});

describe('validateBranchName', () => {
  it.each([
    ['main'],
    ['master'],
    ['develop'],
    ['release/v1.0.0'],
    ['feat/add_2fa-support'],
    ['team/sub/v2.1'],
  ])('accepts a valid Git branch name: %s', (value) => {
    expect(validateBranchName(value)).toBe(value);
  });

  it.each([
    [''],
    ['   '],
    [' develop '],
    ['main branch'],
    ['main\tfoo'],
    ['main\nbar'],
    ['main\r\n'],
    ['main\0null'],
    ['main\x1fctrl'],
    ['main\x7fdel'],
    ['.'],
    ['..'],
    ['../other'],
    ['main/../../issues'],
    ['./main'],
    ['main/.hidden'],
    ['main.'],
    ['main.lock'],
    ['/main'],
    ['main/'],
    ['a//b'],
    ['main?foo=1'],
    ['main#frag'],
    ['main%2f..%2fother'],
    ['main\\evil'],
    ['main~1'],
    ['main^2'],
    ['main:ref'],
    ['main*'],
    ['main[0]'],
    ['main@{0}'],
    [null],
    [undefined],
    [42],
    [{ branch: 'main' }],
  ])('rejects invalid or traversal branch name: %p', (value) => {
    let threw: unknown;
    try {
      validateBranchName(value, 'defaultBranch');
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeInstanceOf(SyncError);
    expect((threw as SyncError).code).toBe('CONFIG_INVALID');
    expect((threw as SyncError).message).toContain('defaultBranch');
  });
});
