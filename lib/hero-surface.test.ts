import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A primary result panel is the inverse of the canvas: black on a light page,
 * light on a dark one. `#151515` is the dark canvas itself, so a hero painted
 * with a literal hex disappears into the page exactly. These surfaces must be
 * built from `--gc-hero-*` tokens; see docs/DESIGN_SYSTEM.md.
 */
const RULE = /^[ \t]*([^{}]+?)\{([^{}]*)\}/gm;
const HERO_SELECTOR = /\.(?:tileDark|heroDark|hero)\b/;
const RAW_WHITE = /#fff(?:fff)?\b|rgba?\(\s*255\s*,\s*255\s*,\s*255/i;
const DARK_CANVAS = /#151515\b/i;
const COLOR_DECLARATION = /(?:^|[;\s])color\s*:\s*([^;]+)/gi;

function cssModules(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return cssModules(path);
    return entry.name.endsWith('.module.css') ? [path] : [];
  });
}

function ruleBlocks(css: string): Array<{ selector: string; body: string }> {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...stripped.matchAll(RULE)]
    .filter((match) => !match[1].trim().startsWith('@'))
    .map((match) => ({ selector: match[1].trim(), body: match[2] }));
}

function heroBlocks(file: string): Array<{ selector: string; body: string }> {
  return ruleBlocks(readFileSync(file, 'utf8')).filter((block) =>
    block.selector.split(',').some((part) => HERO_SELECTOR.test(part)),
  );
}

const modules = cssModules(join(process.cwd(), 'app'));

describe('hero surface', () => {
  it('paints every hero from the inverse tokens, never a literal canvas hex', () => {
    const offenders = modules.flatMap((file) =>
      heroBlocks(file)
        .filter((block) => RAW_WHITE.test(block.body) || DARK_CANVAS.test(block.body))
        .map((block) => `${relative(process.cwd(), file)} ${block.selector}`),
    );

    expect(offenders).toEqual([]);
  });

  it('gives every hero text rule a hero token', () => {
    const offenders = modules.flatMap((file) =>
      heroBlocks(file).flatMap((block) =>
        [...block.body.matchAll(COLOR_DECLARATION)]
          .map((match) => match[1].trim())
          .filter((value) => !value.includes('--gc-hero-') && !value.includes('--cc-hero-'))
          .map((value) => `${relative(process.cwd(), file)} ${block.selector} → ${value}`),
      ),
    );

    expect(offenders).toEqual([]);
  });

  it('reads the hero blocks it is meant to guard', () => {
    const guarded = modules
      .filter((file) => heroBlocks(file).length > 0)
      .map((file) => relative(process.cwd(), file));

    // Guards against a parser or naming change silently disabling the check.
    expect(guarded).toContain(join('app', 'recommend', 'Sizing.module.css'));
    expect(guarded).toContain(join('app', 'predict', 'Performance.module.css'));
    expect(guarded).toContain(join('app', 'kv-cache', 'KvCacheCalc.module.css'));
    expect(guarded).toContain(join('app', 'routing', 'routing.module.css'));
    expect(guarded).toContain(join('app', 'cluster-cost', 'cluster-cost.module.css'));
  });
});

describe('hero tokens', () => {
  const theme = readFileSync(join(process.cwd(), 'app', 'theme.css'), 'utf8');

  function schemeBlock(selector: string): string {
    const index = theme.indexOf(selector);
    expect(index).toBeGreaterThan(-1);
    return theme.slice(index, theme.indexOf('}', index));
  }

  function token(block: string, name: string): string {
    const match = new RegExp(`${name}:\\s*([^;]+);`).exec(block);
    expect(match, `${name} is missing`).not.toBeNull();
    return match![1].trim();
  }

  it('inverts the hero between schemes', () => {
    const light = schemeBlock(':root {');
    const dark = schemeBlock('html.pf-v6-theme-dark {');

    expect(token(light, '--gc-hero-bg')).toBe('#151515');
    expect(token(dark, '--gc-hero-bg')).not.toBe(token(light, '--gc-hero-bg'));
    expect(token(dark, '--gc-hero-bg')).toBe('#f2f2f2');
    // The dark hero is a light surface, so its ink is the light scheme's text.
    expect(token(dark, '--gc-hero-text')).toBe('#151515');
    expect(token(light, '--gc-hero-text')).toBe('#ffffff');
  });
});
