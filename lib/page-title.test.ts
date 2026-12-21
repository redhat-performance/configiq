import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every page heading is one ramp.
 *
 * The pages used to grow their own `.pageTitle` rules, which drifted: one was
 * 26px, another was thrown by PatternFly's light `2xl` under a 15px root, and
 * the docs article was smaller again. The fix only holds if a new page cannot
 * quietly define its own heading, so this reads the source rather than trusting
 * review to catch the next copy.
 */
const ROOT = process.cwd();
const H1 = /<h1\b[^>]*>/g;
const SHARED_CLASS = /className="gc-page-title"/;

function tsxFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return tsxFiles(path);
    if (!entry.name.endsWith('.tsx') || entry.name.endsWith('.test.tsx')) return [];
    return [path];
  });
}

function cssFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return cssFiles(path);
    return entry.name.endsWith('.css') ? [path] : [];
  });
}

function themeCss(): string {
  return readFileSync(join(ROOT, 'app/theme.css'), 'utf8');
}

describe('page titles', () => {
  it('gives every page h1 the shared page-title class', () => {
    const offenders = [...tsxFiles('app'), ...tsxFiles('components')].flatMap((file) => {
      const source = readFileSync(join(ROOT, file), 'utf8');
      return [...source.matchAll(H1)]
        .filter((match) => !SHARED_CLASS.test(match[0]))
        .map((match) => `${file}: ${match[0]}`);
    });

    expect(offenders).toEqual([]);
  });

  it('keeps the ramp at 30px, bold, in one place', () => {
    const css = themeCss();
    expect(css).toMatch(/--gc-fs-page-title:\s*30px/);

    const rule = /\.gc-page-title\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toContain('font-size: var(--gc-fs-page-title)');
    expect(rule).toContain('font-weight: 700');
  });

  it('gives the docs article h1 the same ramp as a page title', () => {
    // The section heading is build-time Markdown, so it cannot carry the class;
    // it has to read the same token and weight instead.
    const css = readFileSync(join(ROOT, 'app/docs/docs.module.css'), 'utf8');
    const rule = /\.article :global\(h1\)\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';

    expect(rule).toContain('font-size: var(--gc-fs-page-title)');
    expect(rule).toContain('font-weight: 700');
  });

  it('lets only the theme choose the display face behind the ramp', () => {
    // A page that re-points `--gc-font-display` at a family it never loads
    // silently replaces every title on that page. Hybrid savings did exactly
    // that with Plus Jakarta Sans, so the token stays in theme.css.
    const offenders = cssFiles('app')
      .filter((file) => file !== join('app', 'theme.css'))
      .filter((file) => /--gc-font-display\s*:/.test(readFileSync(join(ROOT, file), 'utf8')));

    expect(offenders).toEqual([]);
  });
});
