import { expect, it } from 'vitest'

import { parseCapabilities, UNKNOWN_CAPABILITIES } from './capabilities'

it('reads a reported unavailable service with its reason', () => {
  const capabilities = parseCapabilities({
    costings: { available: false, reason: 'No pricing service is configured.' },
  })

  expect(capabilities.costings).toEqual({
    available: false,
    reason: 'No pricing service is configured.',
  })
})

it('treats a reported available service as available', () => {
  const capabilities = parseCapabilities({ hfConfig: { available: true, reason: null } })

  expect(capabilities.hfConfig).toEqual({ available: true, reason: null })
})

it('treats an unknown service as available rather than fabricating unavailability', () => {
  const capabilities = parseCapabilities({})

  expect(capabilities).toEqual(UNKNOWN_CAPABILITIES)
})

it('drops a missing or empty reason but keeps the unavailable state', () => {
  expect(parseCapabilities({ costings: { available: false } }).costings)
    .toEqual({ available: false, reason: null })
  expect(parseCapabilities({ costings: { available: false, reason: '  ' } }).costings)
    .toEqual({ available: false, reason: null })
})

it('ignores a malformed payload instead of throwing', () => {
  expect(parseCapabilities(null)).toEqual(UNKNOWN_CAPABILITIES)
  expect(parseCapabilities('nope')).toEqual(UNKNOWN_CAPABILITIES)
  expect(parseCapabilities({ costings: 'nope' })).toEqual(UNKNOWN_CAPABILITIES)
})

it('reads a render service that is not configured, with the variable to set', () => {
  const capabilities = parseCapabilities({
    deploy: { available: false, reason: 'No render service is configured (AISIMULATORS_GATEWAY_URL is unset).' },
  })

  expect(capabilities.deploy).toEqual({
    available: false,
    reason: 'No render service is configured (AISIMULATORS_GATEWAY_URL is unset).',
  })
  // One feature being unavailable says nothing about the others.
  expect(capabilities.costings).toEqual({ available: true, reason: null })
})

it('treats a payload without a deploy entry as able to render', () => {
  // A probe that omits the field has not established anything about it.
  expect(parseCapabilities({ costings: { available: true, reason: null } }).deploy)
    .toEqual({ available: true, reason: null })
})
