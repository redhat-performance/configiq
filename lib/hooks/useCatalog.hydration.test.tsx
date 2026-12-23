// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, hydrateRoot, type Root } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { useCatalog } from './useCatalog'

function ParetoAvailability() {
  const { objectives } = useCatalog()
  return objectives.includes('pareto') ? <button>Pareto frontier</button> : <p>Pareto unavailable</p>
}

it('hydrates server markup even when another component has already loaded the catalog', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const fetchCatalog = vi.fn(async () => Response.json({
    systems: [{ id: 'test-gpu' }],
    models: ['test/model'],
    backends: [{ id: 'vllm', versions: ['test-version'] }],
    objectives: ['pareto'],
  }))
  vi.stubGlobal('fetch', fetchCatalog)
  const delayed = document.createElement('div')
  delayed.innerHTML = renderToString(<ParetoAvailability />)
  expect(delayed.querySelector('p')?.textContent).toBe('Pareto unavailable')

  const early = document.createElement('div')
  const earlyRoot = createRoot(early)
  let delayedRoot: Root | undefined
  const onRecoverableError = vi.fn()
  try {
    await act(async () => earlyRoot.render(<ParetoAvailability />))
    expect(early.querySelector('button')?.textContent).toBe('Pareto frontier')

    await act(async () => {
      delayedRoot = hydrateRoot(delayed, <ParetoAvailability />, { onRecoverableError })
    })
    expect(onRecoverableError).not.toHaveBeenCalled()
    expect(delayed.querySelector('button')?.textContent).toBe('Pareto frontier')
    expect(fetchCatalog).toHaveBeenCalledTimes(1)
  } finally {
    await act(async () => {
      delayedRoot?.unmount()
      earlyRoot.unmount()
    })
    vi.unstubAllGlobals()
  }
})
