import { expect, test } from '@playwright/test'

import { startHarness, type Harness } from './harness'
import { siteFrame, stubSite } from './site'
import { siteCatalog } from './site-fixtures'

/**
 * The defaults a framed page starts from, end to end in a real browser.
 *
 * `public/config.json` carries an `embeddedDefaults` block. The real settings
 * provider reads it only when the document is framed, so these tests drive the
 * built site both ways: once inside the harness dashboard and once directly.
 */

let harness: Harness

test.skip(Boolean(process.env.KUBE_API_PROXY_URL), 'The harness is proxying a live API server.')

test.beforeAll(async () => {
  harness = await startHarness()
})

test.afterAll(async () => {
  await harness.close()
})

/** The site's catalog with a second simulator, so a profile can name one. */
const catalogWithSecondSimulator = {
  ...siteCatalog,
  simulators: [
    ...siteCatalog.simulators,
    { ...siteCatalog.simulators[0], id: 'blis', label: 'BLIS', default: false },
  ],
}

async function openFramedSettings(page: Parameters<typeof stubSite>[0]) {
  await stubSite(page, harness.siteOrigin, { '/api/catalog': catalogWithSecondSimulator })
  await page.goto(harness.parentOrigin)
  // The console's own navigation owns the route; the frame follows it.
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  const site = siteFrame(page)
  await expect(site.locator('#settings-simulator')).toBeVisible()
  return site
}

test('starts a framed settings page on the deployment profile', async ({ page }) => {
  const site = await openFramedSettings(page)

  await expect(site.locator('#settings-simulator')).toHaveValue('blis')
  await site.getByRole('button', { name: /Deployment target/ }).click()
  // There is no switch to turn deployment on: availability is a capability.
  await expect(site.locator('#settings-deployment-enabled')).toHaveCount(0)
  // The configured target is a default, not a saved override, so the select
  // stays on its empty option and names the target it will use.
  await expect(site.locator('#settings-deployment-target')).toHaveValue('')
  await expect(site.locator('#settings-deployment-target option').first())
    .toHaveText('Default (LLMInferenceService)')
})

test('leaves a direct visit on the site defaults', async ({ page }) => {
  await stubSite(page, harness.siteOrigin, { '/api/catalog': catalogWithSecondSimulator })
  await page.goto(`${harness.siteOrigin}/settings`)

  // Same deployment, same saved preferences, no frame: the site's own defaults.
  await expect(page.locator('#settings-simulator')).toHaveValue('aisim')
  await page.getByRole('button', { name: /Deployment target/ }).click()
  // No deployment default applies outside the frame, and the service's own
  // default is unavailable here, so the select names no configured target.
  await expect(page.locator('#settings-deployment-target option').first())
    .toHaveText('First available target')
})
