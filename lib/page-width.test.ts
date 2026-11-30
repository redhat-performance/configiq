import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The page root fills the app shell, so it must not cap itself at a pixel
 * width. A readable measure belongs on the content element; see
 * docs/decisions/2026-11-30-page-width.md.
 */
const PAGE_ROOT_RULE = /^[ \t]*\.page\s*\{([^}]*)\}/gm;
const PIXEL_MAX_WIDTH = /max-width\s*:\s*[^;]*\d+(?:\.\d+)?px/i;

function cssModules(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return cssModules(path);
    return entry.name.endsWith('.module.css') ? [path] : [];
  });
}

function pageRootRules(file: string): string[] {
  const css = readFileSync(file, 'utf8');
  return [...css.matchAll(PAGE_ROOT_RULE)].map(match => match[1]);
}

describe('page width', () => {
  it('never caps a page root at a pixel width', () => {
    const offenders = cssModules(join(process.cwd(), 'app')).flatMap(file =>
      pageRootRules(file)
        .filter(block => PIXEL_MAX_WIDTH.test(block))
        .map(() => relative(process.cwd(), file)),
    );

    expect(offenders).toEqual([]);
  });

  it('reads the page roots it is meant to guard', () => {
    const roots = cssModules(join(process.cwd(), 'app'))
      .filter(file => pageRootRules(file).length > 0)
      .map(file => relative(process.cwd(), file));

    // Guards against a parser or naming change silently disabling the check.
    expect(roots).toContain(join('app', 'settings', 'Settings.module.css'));
    expect(roots).toContain(join('app', 'predict', 'Performance.module.css'));
  });
});
