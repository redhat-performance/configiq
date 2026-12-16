import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A primary result panel is the inverse of the canvas: black on a light page,
 * light on a dark one. `#151515` is the dark canvas itself, so a hero painted
 * with a literal hex — or with a page surface such as `--gc-bg-2` — disappears
 * into the page exactly. These surfaces must be built from `--gc-hero-*`
 * tokens; see docs/DESIGN_SYSTEM.md.
 */
const RULE = /^[ \t]*([^{}]+?)\{([^{}]*)\}/gm;
const HERO_SELECTOR = /\.(?:tileDark|heroDark|hero)\b/;
const RAW_WHITE = /#fff(?:fff)?\b|rgba?\(\s*255\s*,\s*255\s*,\s*255/i;
const DARK_CANVAS = /#151515\b/i;
const HERO_REFERENCE = /--(?:gc|cc)-hero-/;
/** Properties through which a block reads or paints the page's palette. */
const PALETTE_PROPERTY = /^(?:background|background-color|border-color|color|box-shadow)$/i;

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

function isHeroSelector(selector: string): boolean {
  return selector.split(',').some((part) => HERO_SELECTOR.test(part));
}

function declarations(body: string): Array<{ property: string; value: string }> {
  return body
    .split(';')
    .map((declaration) => declaration.trim())
    .filter(Boolean)
    .map((declaration) => {
      const at = declaration.indexOf(':');
      return { property: declaration.slice(0, at).trim(), value: declaration.slice(at + 1).trim() };
    });
}

/** Palette reads in a hero block that do not point at the hero's own ladder. */
function paletteOffenders(css: string): string[] {
  return ruleBlocks(css)
    .filter((block) => isHeroSelector(block.selector))
    .flatMap((block) =>
      declarations(block.body)
        .filter((declaration) => PALETTE_PROPERTY.test(declaration.property))
        .filter((declaration) => !HERO_REFERENCE.test(declaration.value))
        .map((declaration) => `${block.selector} → ${declaration.property}: ${declaration.value}`),
    );
}

function literalOffenders(css: string): string[] {
  return ruleBlocks(css)
    .filter((block) => isHeroSelector(block.selector))
    .filter((block) => RAW_WHITE.test(block.body) || DARK_CANVAS.test(block.body))
    .map((block) => block.selector);
}

const modules = cssModules(join(process.cwd(), 'app'));

describe('hero surface', () => {
  it('paints every hero from the inverse tokens, never a literal canvas hex', () => {
    const offenders = modules.flatMap((file) =>
      literalOffenders(readFileSync(file, 'utf8')).map(
        (selector) => `${relative(process.cwd(), file)} ${selector}`,
      ),
    );

    expect(offenders).toEqual([]);
  });

  it('points every hero colour and surface at a hero token', () => {
    const offenders = modules.flatMap((file) =>
      paletteOffenders(readFileSync(file, 'utf8')).map(
        (finding) => `${relative(process.cwd(), file)} ${finding}`,
      ),
    );

    expect(offenders).toEqual([]);
  });

  it('rejects a hero painted with a page surface', () => {
    // A page surface is a plausible-looking edit that every literal check
    // above would let through, so pin the rejection itself.
    expect(
      paletteOffenders('.tileDark .flipFront { background: var(--gc-bg-2); color: #fff; }'),
    ).toEqual([
      '.tileDark .flipFront → background: var(--gc-bg-2)',
      '.tileDark .flipFront → color: #fff',
    ]);
    expect(
      paletteOffenders(
        '.tileDark .flipFront { background: var(--gc-hero-bg); border-color: var(--gc-hero-border); color: var(--gc-hero-text); }',
      ),
    ).toEqual([]);
  });

  it('reads the hero blocks it is meant to guard', () => {
    const guarded = modules
      .filter((file) => ruleBlocks(readFileSync(file, 'utf8')).some((block) => isHeroSelector(block.selector)))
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

  it('keeps the dark hero accents readable on every face they paint', () => {
    const dark = schemeBlock('html.pf-v6-theme-dark {');
    const accent = token(dark, '--gc-hero-accent');
    const success = token(dark, '--gc-hero-success');
    const front = token(dark, '--gc-hero-bg');
    const back = token(dark, '--gc-hero-bg-back');

    // Both faces are lighter than the page, so a page-scheme green or blue
    // loses contrast exactly where the hero is loudest.
    for (const face of [front, back]) {
      expect(contrast(accent, face), `${accent} on ${face}`).toBeGreaterThanOrEqual(4.5);
    }

    // cluster-cost prints the positive licence value on the comparison columns,
    // which tint the hero face. The tints are the module's own, so the check
    // reads them instead of guessing.
    const costCss = readFileSync(
      join(process.cwd(), 'app', 'cluster-cost', 'cluster-cost.module.css'),
      'utf8',
    );
    const tints = ruleBlocks(costCss)
      .filter((block) => /\.cmpCol\b/.test(block.selector))
      .flatMap((block) => {
        const match = /background:\s*rgba\(([^)]+)\)/.exec(block.body);
        if (!match) return [];
        const [r, g, b, alpha] = match[1].split(',').map((part) => Number(part.trim()));
        return [composite({ r, g, b, alpha }, front)];
      });
    expect(tints).toHaveLength(2);

    for (const surface of [front, back, ...tints]) {
      expect(contrast(success, surface), `${success} on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

interface Rgb {
  r: number;
  g: number;
  b: number;
}

function parseHex(hex: string): Rgb {
  const value = hex.trim().replace('#', '');
  return {
    r: parseInt(value.slice(0, 2), 16),
    g: parseInt(value.slice(2, 4), 16),
    b: parseInt(value.slice(4, 6), 16),
  };
}

function composite(tint: Rgb & { alpha: number }, surface: string): string {
  const base = parseHex(surface);
  const blend = (top: number, bottom: number) =>
    Math.round(top * tint.alpha + bottom * (1 - tint.alpha));
  return (
    '#' +
    [blend(tint.r, base.r), blend(tint.g, base.g), blend(tint.b, base.b)]
      .map((channel) => channel.toString(16).padStart(2, '0'))
      .join('')
  );
}

function contrast(a: string, b: string): number {
  const linear = (channel: number) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const luminance = (hex: string) => {
    const { r, g, b } = parseHex(hex);
    return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
