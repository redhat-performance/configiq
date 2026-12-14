import { expect, test, type FrameLocator, type Page, type Route } from '@playwright/test'

import { startHarness, type Harness } from './harness'
import { evaluate, siteFrame, stubSite, type SiteApi, type SiteOverride } from './site'
import { deployedManifest } from './site-fixtures'

/**
 * The deployment path, end to end in a real browser.
 *
 * The object is rendered by the service (`/api/deploy`, replayed from a
 * captured response) and the dialog must apply exactly that object: the review
 * posts it to the dashboard's Kubernetes proxy, and create posts the reviewed
 * copy. Nothing here re-renders a manifest in the browser.
 */

let harness: Harness

test.skip(Boolean(process.env.JANUS_PROXY_URL), 'The harness is proxying a live API server.')

test.beforeAll(async () => {
  harness = await startHarness()
})

test.afterAll(async () => {
  await harness.close()
})

test.beforeEach(() => {
  harness.parent.denied = false
  harness.parent.reviewStatus = null
  harness.parent.calls.length = 0
})

/** Open the deploy dialog on a freshly evaluated result. */
async function openDialog(page: Page, overrides: Record<string, SiteOverride> = {}): Promise<{
  site: FrameLocator
  api: SiteApi
}> {
  const api = await stubSite(page, harness.siteOrigin, overrides)
  await page.goto(harness.parentOrigin)
  const site = siteFrame(page)
  await evaluate(site)
  await site.getByRole('button', { name: 'Deploy to OpenShift AI' }).click()
  await expect(site.getByRole('heading', { name: 'Deploy to OpenShift AI' })).toBeVisible()
  return { site, api }
}

/** State the platform assumptions the captured artifact was rendered with. */
async function fillAssumptions(site: FrameLocator): Promise<void> {
  await expect(site.locator('#deploy-project')).toContainText('configiq-nathans')
  await site.locator('#deploy-project').selectOption('configiq-nathans')
  await site.locator('#deploy-name').fill('qwen3-06b')
  await site.locator('#deploy-modelUri').fill('pvc://models/Qwen3-0.6B')
  await site.locator('#deploy-nodeSelector').fill('{"nvidia.com/gpu.product":"NVIDIA-H200"}')
  await site.locator('#deploy-cpu').fill('8')
  await site.locator('#deploy-memoryGi').fill('32')
}

test('reviews the object the service rendered, with its checks and warnings', async ({ page }) => {
  const { site, api } = await openDialog(page)
  await fillAssumptions(site)
  await site.getByRole('button', { name: 'Review deployment' }).click()

  // The service's own warning and the object it rendered, not a re-render.
  await expect(site.getByText(/Pod placement, CPU and host memory are deployment assumptions/)).toBeVisible()
  const manifest = site.locator('pre').first()
  await expect(manifest).toContainText('"kind": "LLMInferenceService"')
  await expect(manifest).toContainText('qwen3-06b-qwen3-0-6b-agg')

  // The dialog forwarded the choices, and the service rendered them.
  expect(api.posts['/api/deploy']).toMatchObject({
    target: 'llminferenceservice',
    system: 'smoke-gpu',
    namespace: 'configiq-nathans',
    name_prefix: 'qwen3-06b',
    model: { uri: 'pvc://models/Qwen3-0.6B' },
    node_selector: { 'nvidia.com/gpu.product': 'NVIDIA-H200' },
    cpu_cores: 8,
    memory_gib: 32,
  })
  expect((api.posts['/api/deploy']?.engine as Record<string, unknown>)?.model).toBe('Qwen/Qwen3-0.6B')

  // Review went to the dashboard, which validated a copy server-side.
  const dryRun = harness.parent.calls.find(call =>
    call.method === 'POST' && call.path.includes('dryRun=All') && call.path.includes('fieldValidation=Strict'))
  expect(dryRun?.body).toEqual(deployedManifest())
  await expect(site.getByText(/accepted a copy of this object with server-side dry run/)).toBeVisible()
})

test('requires the reviewed object to be acknowledged before creating it', async ({ page }) => {
  const { site } = await openDialog(page)
  await fillAssumptions(site)
  await site.getByRole('button', { name: 'Review deployment' }).click()
  await expect(site.locator('pre').first()).toContainText('LLMInferenceService')

  const create = site.getByRole('button', { name: 'Create deployment' })
  await expect(create).toBeDisabled()
  await site.locator('#deploy-confirm').check()
  await expect(create).toBeEnabled()
})

test('creates the reviewed object and reports readiness separately', async ({ page }) => {
  const { site } = await openDialog(page)
  await fillAssumptions(site)
  await site.getByRole('button', { name: 'Review deployment' }).click()
  await site.locator('#deploy-confirm').check()
  await site.getByRole('button', { name: 'Create deployment' }).click()

  // Creation is reported as an address, never as a running deployment.
  await expect(site.getByText(/Created configiq-nathans\/qwen3-06b-qwen3-0-6b-agg/)).toBeVisible()
  await expect(site.getByText(/Readiness is not yet confirmed/)).toBeVisible()

  // The body posted to the cluster is the reviewed object, byte for byte: the
  // dashboard never re-renders or rewrites it.
  const create = harness.parent.calls.find(call =>
    call.method === 'POST' && !call.path.includes('dryRun=') && call.path.endsWith('/llminferenceservices'))
  expect(create?.body).toEqual(deployedManifest())

  await site.getByRole('button', { name: 'Refresh deployment status' }).click()
  const status = site.locator('pre').last()
  await expect(status).toContainText('WaitingForModel')
  await expect(status).toContainText('"status": "False"')
})

test('surfaces a refused render and does not retry it', async ({ page }) => {
  const refused: SiteOverride = async (route: Route) => {
    await route.fulfill({
      status: 422,
      contentType: 'application/json',
      body: JSON.stringify({ detail: 'the evaluated limits cannot be reproduced for this target' }),
    })
  }
  const { site, api } = await openDialog(page, { '/api/deploy': refused })
  await fillAssumptions(site)
  await site.getByRole('button', { name: 'Review deployment' }).click()

  await expect(site.getByText(/the evaluated limits cannot be reproduced for this target/)).toBeVisible()
  expect(api.requests['/api/deploy']).toBe(1)
  // Nothing reached the dashboard, because there was no object to review.
  expect(harness.parent.calls.filter(call => call.path.includes('dryRun=All'))).toHaveLength(0)
  await expect(site.getByRole('button', { name: 'Create deployment' })).toHaveCount(0)
})

test('uses the available target when the catalog default is unavailable', async ({ page }) => {
  const { site, api } = await openDialog(page)
  await fillAssumptions(site)
  await site.getByRole('button', { name: 'Review deployment' }).click()
  await expect(site.locator('pre').first()).toContainText('LLMInferenceService')

  // `llm-d` is the catalog's default and is unavailable, so the dialog must
  // choose the available target rather than falling back to catalog order.
  expect(api.posts['/api/deploy']?.target).toBe('llminferenceservice')
})
