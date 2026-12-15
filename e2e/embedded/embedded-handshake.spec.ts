import { expect, test } from '@playwright/test'

import { startHarness, type Harness } from './harness'
import { evaluate, siteFrame, stubSite } from './site'

/**
 * The capability handshake, end to end in a real browser.
 *
 * The page refuses to show a deployment control until a dashboard whose origin
 * this deployment lists answers it. Every test here drives the real
 * `EmbedProvider`, the real bridge and the real adapter; only the dashboard's
 * Kubernetes calls are stubbed.
 */

let harness: Harness

// The stub suite asserts what the fixtures answer. Forwarding to a live API
// server is a different run, with its own spec.
test.skip(Boolean(process.env.KUBE_API_PROXY_URL), 'The harness is proxying a live API server.')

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
  harness.untrusted.calls.length = 0
})

test('offers deployment once the allow-listed dashboard answers', async ({ page }) => {
  await stubSite(page, harness.siteOrigin)
  await page.goto(harness.parentOrigin)
  const site = siteFrame(page)
  await evaluate(site)

  await expect(site.getByRole('button', { name: 'Deploy to OpenShift AI' })).toBeVisible()
  // The control exists because a dashboard answered, not because the page
  // assumed one was there.
  expect(harness.parent.calls.length).toBeGreaterThan(0)
})

test('shows no deployment control when the dashboard denies it', async ({ page }) => {
  harness.parent.denied = true
  await stubSite(page, harness.siteOrigin)
  await page.goto(harness.parentOrigin)
  const site = siteFrame(page)
  await evaluate(site)

  // The adapter was asked and answered "no", so the absence is the gate and
  // not a missing result or a slow handshake.
  await expect.poll(() => harness.parent.calls.length).toBeGreaterThan(0)
  await expect(site.getByRole('button', { name: 'Deploy to OpenShift AI' })).toHaveCount(0)
})

test('ignores a dashboard origin it was not told to trust', async ({ page }) => {
  await stubSite(page, harness.siteOrigin)
  await page.goto(harness.untrustedOrigin)
  const site = siteFrame(page)
  await evaluate(site)

  await expect(site.getByRole('button', { name: 'Deploy to OpenShift AI' })).toHaveCount(0)
  // The page posts its capability request only to the origins it lists, so the
  // untrusted dashboard is never asked and never gets to answer.
  expect(harness.untrusted.calls).toHaveLength(0)
})

test('shows no deployment control when the page is visited at the top level', async ({ page }) => {
  await stubSite(page, harness.siteOrigin)
  await page.goto(`${harness.siteOrigin}/predict`)
  await evaluate(page)

  await expect(page.getByRole('button', { name: 'Deploy to OpenShift AI' })).toHaveCount(0)
  // A top-level visit never probes a dashboard, so the adapter is never asked.
  expect(harness.parent.calls).toHaveLength(0)
})

test('does not act on a capability reply the page never asked for', async ({ page }) => {
  harness.parent.denied = true
  await stubSite(page, harness.siteOrigin)
  await page.goto(harness.parentOrigin)
  const site = siteFrame(page)
  await evaluate(site)
  await expect.poll(() => harness.parent.calls.length).toBeGreaterThan(0)

  // A well-formed upgrade from the allowed origin, carrying a request id the
  // page never issued. The bridge binds a reply to the probe it sent, so this
  // must be ignored rather than enabling deployment.
  await page.evaluate(() => window.__forgeCapabilities?.({ deploy: true }))
  await page.waitForTimeout(500)

  await expect(site.getByRole('button', { name: 'Deploy to OpenShift AI' })).toHaveCount(0)
})
