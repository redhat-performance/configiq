// Application version and build metadata
// Auto-generated at build time

export const VERSION = {
  // `dev` when the build is not on a site tag and no version was injected. The
  // tag itself already carries its `v`, so it is shown as recorded.
  number: process.env.NEXT_PUBLIC_GIT_VERSION || 'dev',
  gitCommit: process.env.NEXT_PUBLIC_GIT_COMMIT || 'dev',
} as const

/**
 * A version as it is shown to a reader.
 *
 * Only a bare number gets a `v`: `0.5.3` reads `v0.5.3`, while `v0.5.3` is left
 * alone and an untagged build stays `dev`. Prefixing unconditionally turned a
 * version that already named its own release into `vplugin-v0.2.0`.
 */
export function formatVersion(version: string): string {
  return /^\d/.test(version) ? `v${version}` : version
}

export function getVersionString(): string {
  return formatVersion(VERSION.number)
}

export function getShortCommit(): string {
  return VERSION.gitCommit.substring(0, 7)
}
