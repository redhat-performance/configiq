import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, test, type FrameLocator, type Page } from '@playwright/test'

import { startHarness, type Harness } from './harness'
import { siteFrame, stubSite } from './site'

/**
 * Recipes, end to end in a real browser.
 *
 * The site is the real application, the console runs the plugin's real relay and
 * deployment operations, and the recipes service answers with its own captured
 * responses. What this proves is the seam no unit test reaches: the offer
 * arriving after the handshake, a request crossing the channel and coming back,
 * and the object the dashboard creates being the one the service produced.
 */

let harness: Harness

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
  harness.parent.projects = ['team']
  harness.parent.recipes = { changed: false, stale: false }
  harness.parent.calls.length = 0
})

const review = JSON.parse(readFileSync(
  join(process.cwd(), 'services/aimanifests/tests/fixtures/responses/review.json'), 'utf8',
)) as { manifest: { metadata: { name: string; namespace: string } } }

const proxy = '/api/v1/namespaces/configiq/services/configiq-plugin-recipes:8080/proxy'
const created = () => harness.parent.calls.filter(call =>
  call.method === 'POST' && call.path.endsWith('/llminferenceservices'))
const dryRuns = () => harness.parent.calls.filter(call =>
  call.method === 'POST' && call.path.includes('/llminferenceservices?dryRun=All'))

/** The Recipes page inside a console that has the recipes service. */
async function openRecipes(page: Page, withService = true): Promise<FrameLocator> {
  await stubSite(page, harness.siteOrigin)
  await page.goto(`${harness.parentOrigin}/configiq/recipes${withService ? '?recipes=1' : ''}`)
  return siteFrame(page)
}

async function openDialog(page: Page): Promise<FrameLocator> {
  const site = await openRecipes(page)
  await expect(site.getByRole('heading', { name: /Models \(/ })).toBeVisible()
  await site.getByRole('button', { name: 'View recipes for Chat' }).click()
  await expect(site.getByText('chat-h200-tp8').first()).toBeVisible()
  await site.getByRole('button', { name: 'Deploy', exact: true }).click()
  await expect(site.getByRole('dialog')).toContainText('Deploy chat-h200-tp8')
  return site
}

test('lists the models the console\'s service offers and matches one to the approved hardware', async ({ page }) => {
  const site = await openRecipes(page)

  await expect(site.getByRole('heading', { level: 1, name: 'Recipes' })).toBeVisible()
  await expect(site.getByRole('heading', { name: 'Models (1)' })).toBeVisible()
  await site.getByRole('button', { name: 'View recipes for Chat' }).click()

  await expect(site.getByRole('heading', { name: 'Recommended recipes (1)' })).toBeVisible()
  await expect(site.getByText('Compatible', { exact: true })).toBeVisible()
  // The page asked through the console, which asked the service as the user.
  const paths = harness.parent.calls.map(call => call.path)
  expect(paths).toContain(`${proxy}/capabilities`)
  expect(paths).toContain(`${proxy}/recipes/options`)
  expect(paths.some(path => path.startsWith(`${proxy}/recipes/match`))).toBe(true)
})

test('creates the object the service produced, after the dashboard dry-ran it as the user', async ({ page }) => {
  const site = await openDialog(page)
  await site.getByRole('button', { name: 'Review deployment' }).click()

  await expect(site.getByText('What to check before you deploy')).toBeVisible()
  await expect(site.getByText('Weights', { exact: true })).toBeVisible()
  await expect(site.getByText('What was verified')).toBeVisible()
  // The dry run is the dashboard's, under strict validation, of the service's object.
  expect(dryRuns()).toHaveLength(1)
  expect(dryRuns()[0].body).toEqual(review.manifest)
  expect(created()).toHaveLength(0)

  await expect(site.getByRole('button', { name: 'Create deployment' })).toBeDisabled()
  await site.getByLabel('I reviewed this manifest and what it assumes.').check()
  await site.getByRole('button', { name: 'Create deployment' }).click()

  await expect(site.getByText(/Created team\//)).toBeVisible()
  expect(created()).toHaveLength(1)
  expect(created()[0].body).toEqual(review.manifest)
  // Immediately before it, the review was made again with the digest the reviewer saw.
  const reviews = harness.parent.calls.filter(call => call.path === `${proxy}/recipes/review`)
  expect(reviews).toHaveLength(2)
  expect(reviews[1].body).toMatchObject({ expectedReviewDigest: expect.stringMatching(/^sha256:/) })
})

test('creates nothing when what the reviewer saw changed, even though the service answers 200', async ({ page }) => {
  const site = await openDialog(page)
  await site.getByRole('button', { name: 'Review deployment' }).click()
  await expect(site.getByText('What to check before you deploy')).toBeVisible()
  await site.getByLabel('I reviewed this manifest and what it assumes.').check()

  // Through the dashboard's proxy a refusal arrives with status 200 and only its
  // body says what it is. Reading the status would call this a success.
  harness.parent.recipes.changed = true
  await site.getByRole('button', { name: 'Create deployment' }).click()

  await expect(site.getByText('What the review shows changed. Review again.')).toBeVisible()
  expect(created()).toHaveLength(0)
  await expect(site.getByRole('button', { name: 'Create deployment' })).toHaveCount(0)
})

test('offers to reload when the approved hardware changed after the page looked', async ({ page }) => {
  const site = await openRecipes(page)
  await expect(site.getByRole('heading', { name: 'Models (1)' })).toBeVisible()

  harness.parent.recipes.stale = true
  await site.getByRole('button', { name: 'View recipes for Chat' }).click()

  await expect(site.getByText('The approved hardware or the recipes changed')).toBeVisible()
  harness.parent.recipes.stale = false
  await site.getByRole('button', { name: 'Reload' }).click()
  await expect(site.getByRole('heading', { name: 'Models (1)' })).toBeVisible()
})

test('offers no Deploy to a user who may not create anywhere', async ({ page }) => {
  harness.parent.denied = true
  const site = await openRecipes(page)
  await site.getByRole('button', { name: 'View recipes for Chat' }).click()

  await expect(site.getByText('chat-h200-tp8').first()).toBeVisible()
  await expect(site.getByRole('button', { name: 'Deploy', exact: true })).toHaveCount(0)
  expect(created()).toHaveLength(0)
})

test('shows no Recipes card, and no setting for it, in a console without the service', async ({ page }) => {
  await stubSite(page, harness.siteOrigin)
  await page.goto(`${harness.parentOrigin}/configiq`)
  const site = siteFrame(page)
  await expect(site.locator('.pf-v6-c-card__title-text', { hasText: 'Recommend sizing' })).toBeVisible()
  // Give an offer every chance to arrive: the handshake has settled by now.
  await page.waitForTimeout(1500)

  await expect(site.locator('a[href="/recipes"]')).toHaveCount(0)
  expect(harness.parent.calls.filter(call => call.path.startsWith(proxy))).toHaveLength(0)
})
