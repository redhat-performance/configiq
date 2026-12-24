import { describe, expect, it } from 'vitest'
import { providerDisplayName } from './provider-labels'

describe('providerDisplayName', () => {
  it('gives each known provider id its product spelling', () => {
    expect(providerDisplayName('aws')).toBe('AWS')
    expect(providerDisplayName('azure')).toBe('Microsoft Azure')
    expect(providerDisplayName('gcp')).toBe('Google Cloud')
    expect(providerDisplayName('coreweave')).toBe('CoreWeave')
    expect(providerDisplayName('ibmcloud')).toBe('IBM Cloud')
    expect(providerDisplayName('vastai')).toBe('Vast.ai')
  })

  it('matches ids regardless of case', () => {
    expect(providerDisplayName('IBMCLOUD')).toBe('IBM Cloud')
  })

  it('falls back to the id in capitals for a provider it does not know', () => {
    expect(providerDisplayName('newcloud')).toBe('NEWCLOUD')
  })

  it('never returns an inherited object member for an id that names one', () => {
    for (const id of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect(providerDisplayName(id)).toBe(id.toUpperCase())
    }
  })
})
