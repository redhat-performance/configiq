import { describe, expect, it } from 'vitest'
import { classifyUpstreamStatus } from '../upstream-errors'

describe('classifyUpstreamStatus', () => {
  it.each([
    ['INSUFFICIENT_MEMORY', 'OOM_MODEL'],
    ['KV_CACHE_CAPACITY', 'OOM_KV_CACHE'],
  ])('keeps a classified %s refusal distinct as %s', (code, expected) => {
    expect(classifyUpstreamStatus(422, 'sweep_agg: no results for any parallel configuration.', { code }))
      .toBe(expected)
  })

  it('keeps a refusal a gateway already normalized', () => {
    const message = 'The model does not fit in GPU memory for any parallel config.'

    expect(classifyUpstreamStatus(422, message, { code: 'OOM' })).toBe('OOM')
  })

  it('treats an inherited property name as an unknown code', () => {
    expect(classifyUpstreamStatus(422, 'Request is not representable.', { code: 'constructor' }))
      .toBe('AISIM_UNSUPPORTED')
    expect(classifyUpstreamStatus(422, 'Request is not representable.', { code: 'toString' }))
      .toBe('AISIM_UNSUPPORTED')
  })

  it('keeps a validation failure, a no-fit answer and a capability limit apart', () => {
    expect(classifyUpstreamStatus(422, 'body.model_path: Required', { validation: true }))
      .toBe('INVALID_REQUEST')
    expect(classifyUpstreamStatus(422, 'No configuration meets the specified requirements.'))
      .toBe('AISIM_NO_CONFIGURATION')
    expect(classifyUpstreamStatus(422, 'backend_version 1.2 has no measurement for this shape.'))
      .toBe('AISIM_UNSUPPORTED')
  })

  it('still reports a genuine fault as a service failure', () => {
    expect(classifyUpstreamStatus(500, 'internal error', { code: 'INSUFFICIENT_MEMORY' }))
      .toBe('AISIM_UNAVAILABLE')
  })
})
