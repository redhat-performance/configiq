import { describe, expect, it } from 'vitest'
import { formatVersion } from './version'

describe('version display', () => {
  it('prefixes a bare release number', () => {
    expect(formatVersion('0.5.3')).toBe('v0.5.3')
  })

  it('leaves a version that already names its release alone', () => {
    // The tag as `git describe` reports it.
    expect(formatVersion('v0.5.3')).toBe('v0.5.3')
  })

  it('never invents a release for an untagged or foreign version', () => {
    // A build with no site tag, and the regression this guard exists for: a
    // plugin tag must never become `vplugin-v0.2.0`.
    expect(formatVersion('dev')).toBe('dev')
    expect(formatVersion('plugin-v0.2.0')).toBe('plugin-v0.2.0')
  })
})
