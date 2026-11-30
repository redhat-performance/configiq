import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The page root fills the app shell, so it must not cap itself at a pixel
 * width. A readable measure belongs on the content element; see
 * docs/decisions/2026-11-30-page-width.md.
 */
const PAGE_ROOT_RULE = /^[ \t]*([^{}]+?)\{([^{}]*)\}/gm;
const PIXEL_MAX_WIDTH = /max-width\s*:\s*[^;]*\d+(?:\.\d+)?px/i;

function isPageRoot(selector: string): boolean {
  // A selector list such as `.page, .alternatePage` still caps a page root.
  return selector
    .split(',')
    .some(part => part.trim() === '.page');
}

function cssModules(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return cssModules(path);
    return entry.name.endsWith('.module.css') ? [path] : [];
  });
}

function pageRootBlocks(css: string): string[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...stripped.matchAll(PAGE_ROOT_RULE)]
    .filter(match => !match[1].trim().startsWith('@'))
    .filter(match => isPageRoot(match[1]))
    .map(match => match[2]);
}

function pageRootRules(file: string): string[] {
  return pageRootBlocks(readFileSync(file, 'utf8'));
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

  it('recognizes a page root in a selector list', () => {
    expect(pageRootBlocks('.page, .alternatePage {\n  max-width: 900px;\n}')).toHaveLength(1);
    expect(pageRootBlocks('.page :global(.form-control) {\n  max-width: 900px;\n}')).toHaveLength(0);
  });
});
