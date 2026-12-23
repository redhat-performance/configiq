import { TOOLS, consolePath } from './src/tools';

/**
 * The console's view of ConfigIQ.
 *
 * `Community plugins` holds one section per plugin; ConfigIQ's own section
 * holds one entry per tool, so the console's navigation — not a second menu
 * inside the frame — is how a user moves between pages. Every entry is a
 * section child with its own route, and the routed page renders the site at
 * that tool's path.
 *
 * The site is told this same list through the capability handshake, so a link
 * inside the framed page that has an entry moves the console rather than the
 * frame.
 */

const idFor = (path: string): string =>
  path === '/' ? 'configiq-home' : `configiq${path.replace(/\//g, '-')}`;

const extensions = [
  { type: 'app.area', properties: { id: 'configiq', featureFlags: [] } },
  { type: 'app.navigation/section', properties: {
    id: 'community-plugins', title: 'Community plugins', group: '9_plugins',
  } },
  // A section can be a child of another section, so ConfigIQ expands in place
  // rather than adding a second top-level group. The section carries the
  // project mark; its monochrome `currentColor` follows the console's icon
  // colour rather than shipping a light and a dark asset.
  { type: 'app.navigation/section', properties: {
    id: 'configiq-tools',
    title: 'ConfigIQ',
    section: 'community-plugins',
    iconRef: () => import('./ConfigIqNavIcon'),
  } },
  ...TOOLS.flatMap(tool => {
    const path = consolePath(tool.path);
    return [
      { type: 'app.navigation/href', properties: {
        id: idFor(tool.path), title: tool.label, href: path, path, section: 'configiq-tools',
      } },
      { type: 'app.route', properties: {
        path,
        // Named so the emitted chunk says what it is: this is the largest file
        // the dashboard loads, and it is the page, not a vendor.
        component: tool.native
          ? () => import(/* webpackChunkName: "recipes" */ './RecipesPage')
          : () => import(/* webpackChunkName: "page" */ './ConfigIQPage'),
      } },
    ];
  }),
];

export default extensions;
