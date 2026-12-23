export type VersionPreference = 'older' | 'newer';
const key = (version: VersionPreference) => `configiq.recipes.include.${version}`;

export function enabled(version: VersionPreference) {
  try { return window.localStorage.getItem(key(version)) === 'true'; }
  catch { return false; }
}

export function savePreference(version: VersionPreference, checked: boolean) {
  window.localStorage.setItem(key(version), String(checked));
}

export function versionQuery() {
  const query = new URLSearchParams();
  for (const version of ['older', 'newer'] as const) {
    if (enabled(version)) query.append('include', version);
  }
  return query.size ? `?${query}` : '';
}
