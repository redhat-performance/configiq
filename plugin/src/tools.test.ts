import { describe, expect, it } from 'vitest';

import {
  CONSOLE_BASE, HOME, TOOLS, consolePath, isCurrentEntry, sitePath, toolFor,
} from './tools';

describe('console tool list', () => {
  it('has one entry per page, each naming its own site path', () => {
    expect(TOOLS.length).toBeGreaterThan(0);
    expect(new Set(TOOLS.map(tool => tool.path)).size).toBe(TOOLS.length);
    expect(new Set(TOOLS.map(tool => tool.label)).size).toBe(TOOLS.length);
    for (const tool of TOOLS) {
      expect(tool.label.trim()).not.toBe('');
      expect(tool.path.startsWith('/')).toBe(true);
      expect(tool.path).not.toContain('//');
      expect(tool.path).not.toContain('#');
      expect(tool.path).not.toContain('?');
    }
    expect(HOME).toBe(TOOLS[0]);
  });

  it('calls the landing page Overview, not Home', () => {
    // The console already has a Home of its own; a second Home in the same
    // sidebar would mean two different destinations.
    expect(HOME.label).toBe('Overview');
    expect(HOME.path).toBe('/');
  });

  it('round-trips every tool through its console route', () => {
    for (const tool of TOOLS) {
      const route = consolePath(tool.path);
      expect(route.startsWith(CONSOLE_BASE)).toBe(true);
      expect(sitePath(route)).toBe(tool.path);
      expect(toolFor(tool.path)).toBe(tool);
    }
  });

  it('renders the home page for a route or path that has no entry', () => {
    expect(sitePath(CONSOLE_BASE)).toBe(HOME.path);
    expect(sitePath(`${CONSOLE_BASE}/`)).toBe(HOME.path);
    expect(sitePath(`${CONSOLE_BASE}/not-a-tool`)).toBe('/not-a-tool');
    expect(toolFor('/not-a-tool')).toBe(HOME);
    // A URL outside the plugin prefix cannot name a tool.
    expect(sitePath('/settings')).toBe(HOME.path);
    expect(sitePath('')).toBe(HOME.path);
  });

  it('drops a trailing slash rather than creating a second route for a page', () => {
    expect(sitePath(`${CONSOLE_BASE}/docs/`)).toBe('/docs');
    expect(consolePath('/docs')).toBe(`${CONSOLE_BASE}/docs`);
  });

  it('knows when the console is already on a tool, so the frame must move', () => {
    for (const tool of TOOLS) {
      expect(isCurrentEntry(tool.path, consolePath(tool.path))).toBe(true);
    }
    // A page the console has no entry for leaves it on the entry it mounted, so
    // a link back to that tool has to move the frame rather than the console.
    expect(isCurrentEntry(HOME.path, consolePath(HOME.path))).toBe(true);
    expect(isCurrentEntry('/docs', consolePath(HOME.path))).toBe(false);
    expect(isCurrentEntry('/predict', consolePath('/docs'))).toBe(false);
    expect(isCurrentEntry('/predict', '/configiq/predict/faq')).toBe(false);
  });
});
