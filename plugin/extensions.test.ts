import { describe, expect, it } from 'vitest';

import extensions from './extensions';
import { CONSOLE_BASE, FRAME_ENTRIES, TOOLS, consolePath } from './src/tools';

interface Nav {
  id: string;
  title: string;
  section?: string;
  group?: string;
  iconRef?: () => Promise<{ default: unknown }>;
}

interface Href extends Nav {
  href: string;
  path?: string;
}

interface Route {
  path: string;
  component: () => Promise<unknown>;
}

const sections = (): Nav[] => extensions
  .filter(extension => extension.type === 'app.navigation/section')
  .map(extension => extension.properties as Nav);
const hrefs = (): Href[] => extensions
  .filter(extension => extension.type === 'app.navigation/href')
  .map(extension => extension.properties as Href);
const routes = (): Route[] => extensions
  .filter(extension => extension.type === 'app.route')
  .map(extension => extension.properties as Route);

describe('console navigation', () => {
  it('nests ConfigIQ under Community plugins as a section, not a link', () => {
    const configiq = sections().find(section => section.title === 'ConfigIQ');
    expect(configiq).toBeDefined();
    expect(configiq?.section).toBe('community-plugins');
    expect(hrefs().filter(href => href.title === 'ConfigIQ')).toHaveLength(0);
    expect(sections().find(section => section.id === 'community-plugins')?.group).toBe('9_plugins');
  });

  it('loads a monochrome mark beside the ConfigIQ section title', async () => {
    const configiq = sections().find(section => section.title === 'ConfigIQ');
    expect(configiq?.iconRef).toBeTypeOf('function');
    const icon = await configiq!.iconRef!();
    // A missing or renamed file otherwise fails only in a deployed dashboard,
    // where the section renders without an icon instead of failing a build.
    expect(icon.default).toBeTypeOf('function');
  });

  it('gives every tool one entry under the ConfigIQ section, in list order', () => {
    expect(hrefs().map(href => href.title)).toEqual(TOOLS.map(tool => tool.label));
    for (const href of hrefs()) {
      expect(href.section).toBe('configiq-tools');
      expect(href.href.startsWith(`${CONSOLE_BASE}`)).toBe(true);
      // The match pattern is the entry's own route: Home must not stay
      // highlighted while another tool is open.
      expect(href.path).toBe(href.href);
    }
  });

  it('keeps Recipes in the sidebar and out of the frame navigation offer', () => {
    expect(hrefs()).toContainEqual(expect.objectContaining({
      title: 'Recipes', href: '/configiq/recipes', section: 'configiq-tools',
    }));
    expect(FRAME_ENTRIES).not.toContain('/recipes');
  });

  it('routes every entry at the same path its link opens', () => {
    expect(routes().map(route => route.path)).toEqual(TOOLS.map(tool => consolePath(tool.path)));
    for (const route of routes()) expect(typeof route.component).toBe('function');
    // One route per path: two entries pointing at one page would fight over the
    // console's highlight.
    expect(new Set(routes().map(route => route.path)).size).toBe(routes().length);
  });

  it('uses one identifier per navigation node', () => {
    const ids = [...sections(), ...hrefs()].map(node => node.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
