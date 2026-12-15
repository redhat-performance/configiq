// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { resetCapabilitiesCache, useCapabilities } from './useCapabilities'

let root: ReturnType<typeof createRoot>
let host: HTMLDivElement

type Value = ReturnType<typeof useCapabilities>

/** Render the hook, optionally twice, and expose the value each caller saw. */
async function harness({ callers = 1 }: { callers?: number } = {}) {
  let seen: Value | null = null
  function Probe() {
    seen = useCapabilities()
    return null
  }

  async function render() {
    await act(async () => {
      root.render(callers === 1 ? <Probe /> : <><Probe /><Probe /></>)
      await Promise.resolve()
    })
  }

  const isPending = async () => {
    await act(async () => {
      root.render(<Probe />)
    })
  }

  return { render, isPending, get value(): Value { return seen! } }
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  resetCapabilitiesCache()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

it('starts from the optimistic unknown state', async () => {
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
  const view = await harness()

  await view.isPending()

  // A probe that has not answered yet must not disable anything.
  expect(view.value.costings.available).toBe(true)
})

it('applies an unavailable service and its reason once the probe answers', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
    costings: { available: false, reason: 'No pricing service is configured.' },
  })))
  const view = await harness()

  await view.render()

  expect(view.value.costings).toEqual({ available: false, reason: 'No pricing service is configured.' })
  // A service the payload says nothing about stays unknown, not unavailable.
  expect(view.value.hfConfig.available).toBe(true)
})

it('issues one request for every caller on the page', async () => {
  const fetchMock = vi.fn().mockResolvedValue(Response.json({}))
  vi.stubGlobal('fetch', fetchMock)
  const view = await harness({ callers: 2 })

  await view.render()

  expect(fetchMock).toHaveBeenCalledTimes(1)
})

it('keeps every service usable when the probe itself fails', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
  const view = await harness()

  await view.render()

  expect(view.value.costings.available).toBe(true)
  expect(view.value.hfConfig.available).toBe(true)
})
