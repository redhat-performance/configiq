import { expect, test } from '@playwright/test'

import { startHarness, type Harness } from './harness'
import { evaluate, siteFrame, stubSite } from './site'

/**
 * The same review path against a live API server.
 *
 * This is the only run that proves the object the browser sends is admissible
 * under the cluster's installed CRD, and that the adapter's calls work with a
 * real token rather than a stub. It never creates anything: the renderer is
 * still a fixture (its wheel is Linux-only), and the harness forwards only
 * reads and `dryRun=All` writes, refusing everything else with 403.
 *
 * Run it against a kubectl proxy, never in CI:
 *
 *   kubectl proxy --kubeconfig ~/psap/kubeconfig-psap-janus --port 8001 &
 *   JANUS_PROXY_URL=http://127.0.0.1:8001 npm run test:e2e:embedded -- embedded-live
 *
 * Afterwards, confirm nothing was created:
 *
 *   kubectl get llminferenceservices -n configiq-nathans
 */

test.skip(!process.env.JANUS_PROXY_URL, 'Set JANUS_PROXY_URL to a kubectl proxy to run this.')

let harness: Harness

test.beforeAll(async () => {
  harness = await startHarness()
})

test.afterAll(async () => {
  await harness.close()
})

test.beforeEach(() => {
  harness.parent.calls.length = 0
})

test('the reviewed object is admissible under the installed CRD', async ({ page }) => {
  test.setTimeout(180_000)
  await stubSite(page, harness.siteOrigin)
  await page.goto(harness.parentOrigin)
  const site = siteFrame(page)
  await evaluate(site)
  // A real cluster answers slower than a stub: the capability probe reads the
  // project list and checks two permissions per project before it can say yes.
  await site.getByRole('button', { name: 'Deploy to OpenShift AI' }).click({ timeout: 120_000 })

  const project = site.locator('#deploy-project')
  await expect(project).not.toBeDisabled({ timeout: 120_000 })
  // The permitted projects come from the cluster, so use whichever the
  // logged-in user can actually create in.
  const options = await project.locator('option').evaluateAll(entries =>
    entries.map(entry => (entry as HTMLOptionElement).value).filter(Boolean))
  expect(options.length).toBeGreaterThan(0)
  await project.selectOption(options.includes('configiq-nathans') ? 'configiq-nathans' : options[0]!)

  await site.locator('#deploy-name').fill('embed-e2e')
  await site.locator('#deploy-modelUri').fill('pvc://models/Qwen3-0.6B')
  await site.locator('#deploy-nodeSelector').fill('{"nvidia.com/gpu.product":"NVIDIA-H200"}')
  await site.locator('#deploy-cpu').fill('8')
  await site.locator('#deploy-memoryGi').fill('32')
  await site.getByRole('button', { name: 'Review deployment' }).click()

  await expect(site.getByText(/accepted a copy of this object with server-side dry run/)).toBeVisible()

  // Every write the dashboard made was a dry run. A create would have been
  // refused by the harness, but assert the inventory too: access reviews are
  // queries, so the only other posts are the server-side validation.
  const dryRuns = harness.parent.calls.filter(call => call.method === 'POST' && call.path.includes('dryRun=All'))
  expect(dryRuns.length).toBeGreaterThan(0)
  const persisted = harness.parent.calls.filter(call =>
    call.method !== 'GET'
    && !call.path.includes('selfsubjectaccessreviews')
    && !call.path.includes('dryRun=All'))
  expect(persisted).toEqual([])

  // Never submit: this run creates nothing.
  await expect(site.getByRole('button', { name: 'Create deployment' })).toBeDisabled()
})
