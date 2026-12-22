/**
 * Display names for cloud providers in the UI.
 *
 * The provider ids come from aicostings and are what region keys, stored
 * preferences and lookups carry (`ibmcloud.us-south`). This only gives an id
 * its product spelling, so a page can show "IBM Cloud" while keeping
 * `ibmcloud`; it never changes a key or a match.
 */
const PROVIDER_DISPLAY_NAMES = new Map<string, string>([
  ['aws', 'AWS'],
  ['azure', 'Azure'],
  ['gcp', 'GCP'],
  ['coreweave', 'CoreWeave'],
  ['ibmcloud', 'IBM Cloud'],
  ['vastai', 'Vast.ai'],
])

/** The name to show for a provider, falling back to its id in capitals. */
export function providerDisplayName(id: string): string {
  return PROVIDER_DISPLAY_NAMES.get(id.toLowerCase()) ?? id.toUpperCase()
}
