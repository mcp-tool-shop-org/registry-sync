import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const siteDir = join(__dirname, '..', 'site');

const readSiteFile = (relPath: string): string =>
  readFileSync(join(siteDir, relPath), 'utf-8');

function extractBlock(css: string, selectorPattern: RegExp): string {
  const match = selectorPattern.exec(css);
  if (!match) {
    throw new Error(`Could not find block matching ${selectorPattern}`);
  }
  const start = css.indexOf('{', match.index);
  let depth = 0;
  for (let i = start; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') {
      depth--;
      if (depth === 0) {
        return css.slice(start + 1, i);
      }
    }
  }
  throw new Error(`Unclosed block matching ${selectorPattern}`);
}

function parseTokens(block: string): Record<string, string> {
  const tokens: Record<string, string> = {};
  for (const match of block.matchAll(/(--[a-zA-Z0-9-]+)\s*:\s*([^;]+);/g)) {
    tokens[match[1]] = match[2].trim();
  }
  return tokens;
}

function srgbToLinear(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function relativeLuminance(hex: string): number {
  const normalized = hex.replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(normalized)) {
    throw new Error(`Expected 6-digit hex color, got "${hex}"`);
  }
  const r = parseInt(normalized.slice(0, 2), 16);
  const g = parseInt(normalized.slice(2, 4), 16);
  const b = parseInt(normalized.slice(4, 6), 16);
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const [lighter, darker] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (lighter + 0.05) / (darker + 0.05);
}

describe('site accessibility & theme regression guards', () => {
  const starlightCss = readSiteFile('src/styles/starlight-custom.css');
  const globalCss = readSiteFile('src/styles/global.css');
  const searchAstro = readSiteFile('src/components/Search.astro');
  const astroConfig = readSiteFile('astro.config.mjs');
  const sitePkg = JSON.parse(readSiteFile('package.json')) as {
    dependencies: Record<string, string>;
    overrides?: Record<string, string>;
  };

  const darkBlock = extractBlock(
    starlightCss,
    /:root:not\(\[data-theme='light'\]\)\s*,\s*:root\[data-theme='dark'\]\s*\{/,
  );
  const lightBlock = extractBlock(starlightCss, /:root\[data-theme='light'\]\s*\{/);
  const darkTokens = parseTokens(darkBlock);
  const lightTokens = parseTokens(lightBlock);

  it('has no unscoped bare :root block defining --sl-color-* tokens', () => {
    const bareRootMatches = [...starlightCss.matchAll(/(?:^|[},;\s]):root\s*\{([^}]*)\}/gm)];
    for (const match of bareRootMatches) {
      expect(match[1]).not.toMatch(/--sl-color-/);
    }
  });

  it('leaves Starlight --sl-color-gray-1 through --sl-color-gray-4 untouched', () => {
    for (const n of [1, 2, 3, 4]) {
      expect(starlightCss).not.toContain(`--sl-color-gray-${n}`);
    }
  });

  it('defines required dark, light, and Expressive Code tokens', () => {
    const ecTokens = [
      '--ec-codeBg',
      '--ec-frm-edBg',
      '--ec-frm-trmBg',
      '--ec-frm-edTabBarBg',
      '--ec-frm-trmTtbBg',
      '--ec-brdCol',
      '--ec-frm-edTabBarBrdBtmCol',
      '--ec-frm-trmTtbBrdBtmCol',
    ];
    for (const token of ecTokens) {
      expect(darkTokens[token], `dark ${token}`).toMatch(/^#[0-9a-fA-F]{6}$/);
      expect(lightTokens[token], `light ${token}`).toMatch(/^#[0-9a-fA-F]{6}$/);
    }
    expect(darkTokens['--sl-color-bg']).toBe('#09090b');
    expect(lightTokens['--sl-color-bg']).toBe('#ffffff');
    expect(lightTokens['--sl-color-text-accent']).toBe('#047857');
  });

  it('passes WCAG 2.2 AA (>= 4.5:1) text contrast and (>= 3:1) SC 1.4.11 control borders in dark mode', () => {
    const textPairs: Array<[string, string, string]> = [
      ['white on bg', darkTokens['--sl-color-white'], darkTokens['--sl-color-bg']],
      ['text on bg', darkTokens['--sl-color-text'], darkTokens['--sl-color-bg']],
      ['text on nav', darkTokens['--sl-color-text'], darkTokens['--sl-color-bg-nav']],
      ['text on sidebar', darkTokens['--sl-color-text'], darkTokens['--sl-color-bg-sidebar']],
      ['text on gray-6', darkTokens['--sl-color-text'], darkTokens['--sl-color-gray-6']],
      ['text on gray-5', darkTokens['--sl-color-text'], darkTokens['--sl-color-gray-5']],
      ['text on ec-codeBg', darkTokens['--sl-color-text'], darkTokens['--ec-codeBg']],
      ['text-accent on bg', darkTokens['--sl-color-text-accent'], darkTokens['--sl-color-bg']],
      ['text-accent on gray-6', darkTokens['--sl-color-text-accent'], darkTokens['--sl-color-gray-6']],
      ['text-accent on accent-low', darkTokens['--sl-color-text-accent'], darkTokens['--sl-color-accent-low']],
      ['accent on bg', darkTokens['--sl-color-accent'], darkTokens['--sl-color-bg']],
      ['text-invert on accent', darkTokens['--sl-color-text-invert'], darkTokens['--sl-color-accent']],
      ['Starlight dark gray-2 on bg', '#c0c2c7', darkTokens['--sl-color-bg']],
      ['Starlight dark gray-2 on gray-6', '#c0c2c7', darkTokens['--sl-color-gray-6']],
      ['Starlight dark gray-2 on gray-5', '#c0c2c7', darkTokens['--sl-color-gray-5']],
    ];
    for (const [label, fg, bg] of textPairs) {
      expect(contrastRatio(fg, bg), `dark ${label} (${fg} on ${bg})`).toBeGreaterThanOrEqual(4.5);
    }

    const borderPairs: Array<[string, string, string]> = [
      ['control border on bg', darkTokens['--sc-control-border'], darkTokens['--sl-color-bg']],
      ['control border on gray-6', darkTokens['--sc-control-border'], darkTokens['--sl-color-gray-6']],
      ['control border on ec-codeBg', darkTokens['--sc-control-border'], darkTokens['--ec-codeBg']],
    ];
    for (const [label, fg, bg] of borderPairs) {
      expect(contrastRatio(fg, bg), `dark ${label} (${fg} on ${bg})`).toBeGreaterThanOrEqual(3);
    }
  });

  it('passes WCAG 2.2 AA (>= 4.5:1) text contrast and (>= 3:1) SC 1.4.11 control borders in light mode', () => {
    const textPairs: Array<[string, string, string]> = [
      ['white (ink) on bg', lightTokens['--sl-color-white'], lightTokens['--sl-color-bg']],
      ['text on bg', lightTokens['--sl-color-text'], lightTokens['--sl-color-bg']],
      ['text on nav', lightTokens['--sl-color-text'], lightTokens['--sl-color-bg-nav']],
      ['text on sidebar', lightTokens['--sl-color-text'], lightTokens['--sl-color-bg-sidebar']],
      ['text on gray-6', lightTokens['--sl-color-text'], lightTokens['--sl-color-gray-6']],
      ['text on gray-5', lightTokens['--sl-color-text'], lightTokens['--sl-color-gray-5']],
      ['text on ec-codeBg', lightTokens['--sl-color-text'], lightTokens['--ec-codeBg']],
      ['text-accent on bg', lightTokens['--sl-color-text-accent'], lightTokens['--sl-color-bg']],
      ['text-accent on gray-6', lightTokens['--sl-color-text-accent'], lightTokens['--sl-color-gray-6']],
      ['accent-high on accent-low', lightTokens['--sl-color-accent-high'], lightTokens['--sl-color-accent-low']],
      ['accent on bg', lightTokens['--sl-color-accent'], lightTokens['--sl-color-bg']],
      ['text-invert on accent', lightTokens['--sl-color-text-invert'], lightTokens['--sl-color-accent']],
      ['Starlight light gray-2 on bg', '#353841', lightTokens['--sl-color-bg']],
      ['Starlight light gray-2 on gray-6', '#353841', lightTokens['--sl-color-gray-6']],
      ['Starlight light gray-2 on gray-5', '#353841', lightTokens['--sl-color-gray-5']],
    ];
    for (const [label, fg, bg] of textPairs) {
      expect(contrastRatio(fg, bg), `light ${label} (${fg} on ${bg})`).toBeGreaterThanOrEqual(4.5);
    }

    const borderPairs: Array<[string, string, string]> = [
      ['control border on bg', lightTokens['--sc-control-border'], lightTokens['--sl-color-bg']],
      ['control border on gray-6', lightTokens['--sc-control-border'], lightTokens['--sl-color-gray-6']],
      ['control border on ec-codeBg', lightTokens['--sc-control-border'], lightTokens['--ec-codeBg']],
    ];
    for (const [label, fg, bg] of borderPairs) {
      expect(contrastRatio(fg, bg), `light ${label} (${fg} on ${bg})`).toBeGreaterThanOrEqual(3);
    }
  });

  it('enforces persistent control borders, pre wrapping, and reduced motion in starlight-custom.css', () => {
    expect(starlightCss).toContain('site-search button[data-open-modal]');
    expect(starlightCss).toContain('.expressive-code .copy button');
    expect(starlightCss).toContain('var(--sc-control-border)');
    expect(starlightCss).toContain('.expressive-code pre');
    expect(starlightCss).toContain('.sl-markdown-content pre');
    expect(starlightCss).toContain('white-space: pre-wrap');
    expect(starlightCss).toContain('overflow-wrap: anywhere');
    expect(starlightCss).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('enforces pre wrapping, focus-visible outlines, responsive tables, and reduced motion in global.css', () => {
    expect(globalCss).toContain('[data-copy-card] p');
    expect(globalCss).toContain('white-space: pre-wrap');
    expect(globalCss).toContain('overflow-wrap: anywhere');
    expect(globalCss).toContain('a:focus-visible');
    expect(globalCss).toContain('button:focus-visible');
    expect(globalCss).toContain('summary:focus-visible');
    expect(globalCss).toContain('[tabindex="0"]:focus-visible');
    expect(globalCss).toContain('outline: 2px solid var(--color-accent)');
    expect(globalCss).toContain('table th');
    expect(globalCss).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('overrides Starlight Search component to sync aria-label and announce result counts', () => {
    expect(searchAstro).toContain("import DefaultSearch from '@astrojs/starlight/components/Search.astro'");
    expect(searchAstro).toContain('<DefaultSearch />');
    expect(searchAstro).toContain("site-search button[data-open-modal]");
    expect(searchAstro).toContain("setAttribute('aria-label', text)");
    expect(searchAstro).toContain('.pagefind-ui__message');
    expect(searchAstro).toContain("setAttribute('role', 'status')");
    expect(searchAstro).toContain("setAttribute('aria-live', 'polite')");
    expect(searchAstro).toContain('MutationObserver');
    expect(searchAstro).toContain('data-search-live');
    expect(searchAstro).toContain("document.addEventListener('astro:after-swap'");
    expect(astroConfig).toMatch(/components\s*:\s*\{[^}]*Search\s*:\s*['"]\.\/src\/components\/Search\.astro['"]/s);
  });

  it('wraps Starlight markdown tables in keyboard-focusable horizontal scroll regions', () => {
    expect(astroConfig).toContain('accessibleTablesIntegration');
    expect(astroConfig).toContain('sl-table-scroll');
    expect(astroConfig).toContain('tabindex="0"');
    expect(astroConfig).toContain('role="region"');
    expect(starlightCss).toContain('.sl-markdown-content .sl-table-scroll');
    expect(starlightCss).toContain('overflow-x: auto');
    expect(starlightCss).toContain('.sl-markdown-content .sl-table-scroll:focus-visible');
  });

  it('targets @mcptoolshop/site-theme ^2.4.1 with clean dependency overrides', () => {
    expect(sitePkg.dependencies['@mcptoolshop/site-theme']).toBe('^2.4.1');
    expect(sitePkg.overrides).toMatchObject({
      'css-what': '^8.1.0',
      domutils: '^4.1.2',
      'postcss-selector-parser': '^7.2.1',
    });
  });
});
