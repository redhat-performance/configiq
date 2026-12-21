/**
 * The bundle's own version, stamped in by the bundler.
 *
 * `plugin/package.json` is the source, because that is the code the dashboard
 * loads. The chart's `appVersion` describes the install around it; a chart that
 * is upgraded while the bundle stays put would otherwise report a version the
 * browser never downloaded.
 *
 * Webpack replaces `__PLUGIN_VERSION__` at build time. A unit test or a build
 * that did not stamp it reports `dev` rather than inventing a number.
 */
declare const __PLUGIN_VERSION__: string;

export const PLUGIN_VERSION: string =
  typeof __PLUGIN_VERSION__ === 'string' ? __PLUGIN_VERSION__ : 'dev';
