import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type FrameLocator, type Page } from '@playwright/test'

import { startHarness, type Harness } from './harness'
import { siteFrame, stubSite } from './site'

/** The bundle version the harness announces, from its one source of truth. */
const pluginVersion = JSON.parse(
  readFileSync(join(process.cwd(), 'plugin/package.json'), 'utf8'),
).version as string

/**
 * Cross-tool navigation, end to end in a real browser.
 *
 * The console owns the route, so a link inside the framed page moves the
 * console only when the console advertised an entry for that path. The page
 * drives the real `EmbedProvider`, the real bridge and the real adapter — only
 * the harness dashboard stands in for the console.
 */

let harness: Harness

test.skip(Boolean(process.env.KUBE_API_PROXY_URL), 'The harness is proxying a live API server.')

test.beforeAll(async () => {
  harness = await startHarness()
})

test.afterAll(async () => {
  await harness.close()
})

/** The path each frame of the page is showing. */
function framePaths(page: Page): string[] {
  return page.frames().map(frame => {
    try { return new URL(frame.url()).pathname } catch { return '' }
  })
}

/**
 * The link a user would follow on the home page.
 *
 * The site's own sidebar is still in the document — framing hides it — so a
 * bare `a[href]` would resolve to an invisible navigation link rather than the
 * card the user sees.
 */
function toolLink(site: FrameLocator, title: string) {
  return site
    .locator('.pf-v6-c-card')
    .filter({ hasText: title })
    .getByRole('link')
    .first()
}

/** Move the console to Overview the way the console's own navigation would. */
async function openOverview(page: Page): Promise<void> {
  await page.getByRole('link', { name: 'Overview', exact: true }).click()
  await expect(page).toHaveURL(`${harness.parentOrigin}/configiq`)
  const site = siteFrame(page)
  // The landing page re-handshakes after the console navigates, so wait for it
  // to have applied the reply: the attribute is set with the advertised paths,
  // which is what arms the link interception the caller is about to exercise.
  await expect(site.locator('html')).toHaveAttribute('data-console-nav', '1')
  await expect(toolLink(site, 'Predict performance')).toBeVisible()
}

test('moves the console when the page links to a tool it has an entry for', async ({ page }) => {
  await stubSite(page, harness.siteOrigin)
  await page.goto(harness.parentOrigin)
  await openOverview(page)

  await toolLink(siteFrame(page), 'Predict performance').click()

  // The console navigated: its URL and its highlight moved, and the routed page
  // is rendering the tool rather than the frame navigating on its own.
  await expect(page).toHaveURL(`${harness.parentOrigin}/configiq/predict`)
  await expect(page.locator('#nav a[aria-current="page"]')).toHaveText('Predict performance')
  await expect.poll(() => framePaths(page)).toContain('/predict')
})

test('shows the project mark inside the dashboard, not on a direct visit', async ({ page }) => {
  await stubSite(page, harness.siteOrigin)
  await page.goto(harness.parentOrigin)
  await openOverview(page)

  // The console sets a product mark beside the page title, so the framed
  // Overview does the same. A standalone visit already has the logo in its
  // masthead and must not show a second copy.
  const logo = siteFrame(page).getByTestId('overview-logo')
  await expect(logo).toBeVisible()

  const logoBox = await logo.boundingBox()
  const titleBox = await siteFrame(page).getByRole('heading', { level: 1, name: 'ConfigIQ' }).boundingBox()
  expect(logoBox).not.toBeNull()
  expect(titleBox).not.toBeNull()
  // It sits left of the title and overlaps it vertically, like the console's
  // own page header, rather than floating at the right edge of the row.
  expect(logoBox!.x + logoBox!.width).toBeLessThanOrEqual(titleBox!.x)
  expect(logoBox!.y).toBeLessThan(titleBox!.y + titleBox!.height)
  expect(logoBox!.y + logoBox!.height).toBeGreaterThan(titleBox!.y)

  await page.goto(`${harness.siteOrigin}/`)
  await expect(page.getByTestId('overview-logo')).toBeHidden()
})

test('keeps a link the console did not advertise inside the frame', async ({ page }) => {
  await stubSite(page, harness.siteOrigin)
  // The console has an entry for Overview only, so `/predict` is a link it cannot
  // route to; taking it over would move the console to a page it does not have.
  await page.goto(`${harness.parentOrigin}/?entries=/`)
  await expect(page.locator('#nav a')).toHaveCount(1)
  await openOverview(page)

  await toolLink(siteFrame(page), 'Predict performance').click()

  await expect.poll(() => framePaths(page)).toContain('/predict')
  expect(new URL(page.url()).pathname).toBe('/configiq')
  await expect(page.locator('#nav a[aria-current="page"]')).toHaveText('Overview')
})

test('keeps its own navigation when the console advertises no entries', async ({ page }) => {
  await stubSite(page, harness.siteOrigin)
  // A bundle that predates per-tool routes lists no paths. The console cannot
  // route to another tool, so the frame must keep the only navigation it has.
  await page.goto(`${harness.parentOrigin}/?entries=`)
  await expect(page.locator('#nav a')).toHaveCount(0)
  const site = siteFrame(page)
  // The chrome is hidden before the first paint; once the console answers with
  // no entries it comes back, because the site's sidebar is then the only way
  // to reach another tool.
  await expect(site.locator('html')).toHaveAttribute('data-standalone-chrome', '1')
  await expect(site.locator('.pf-v6-c-page__sidebar')).toBeVisible()
  await expect(site.locator('html')).not.toHaveAttribute('data-console-nav', '1')
  // The sidebar footer carries the standalone versions; the framed page never
  // pins a separate strip across its tools.
  await expect(site.getByTestId('version-footer')).toBeVisible()
  await expect(site.getByTestId('version-strip')).toHaveCount(0)
})

test('shows the site and plugin versions in Documentation, and the plugin only when embedded', async ({ page }) => {
  await stubSite(page, harness.siteOrigin)
  await page.goto(harness.parentOrigin)
  await openOverview(page)

  const site = siteFrame(page)
  await expect(site.getByTestId('version-strip')).toHaveCount(0)

  await page.getByRole('link', { name: 'Documentation', exact: true }).click()
  await expect(page).toHaveURL(`${harness.parentOrigin}/configiq/docs`)
  const panel = site.getByTestId('versions-panel')
  await panel.scrollIntoViewIfNeeded()
  await expect(panel).toBeVisible()
  await expect(panel).toContainText('ConfigIQ')
  await expect(panel).toContainText('Plugin')
  await expect(panel).toContainText(pluginVersion)
  await expect(site.getByTestId('version-strip')).toHaveCount(0)

  // A top-level visit has no plugin to name; the sidebar footer is enough.
  await page.goto(`${harness.siteOrigin}/docs`)
  const standalone = page.getByTestId('versions-panel')
  await standalone.scrollIntoViewIfNeeded()
  await expect(standalone).toBeVisible()
  await expect(standalone).toContainText('ConfigIQ')
  await expect(standalone).not.toContainText('Plugin')
  await expect(page.getByTestId('version-footer')).toBeVisible()
})

test('ignores a navigation from a frame it does not own', async ({ page }) => {
  await stubSite(page, harness.siteOrigin)
  await page.goto(harness.parentOrigin)
  await openOverview(page)

  // A second, genuine ConfigIQ frame in the same document speaks the channel
  // correctly — allowed origin, well-formed request, an advertised path — but
  // it is not the frame this page renders, so the console must not move.
  await page.evaluate(origin => {
    const other = document.createElement('iframe')
    other.id = 'other'
    other.src = `${origin}/settings`
    document.body.append(other)
  }, harness.siteOrigin)
  await expect.poll(() => framePaths(page)).toContain('/settings')
  const other = page.frames().find(frame => new URL(frame.url()).pathname === '/settings')
  expect(other).toBeDefined()
  await other!.evaluate(dashboard => {
    window.parent.postMessage({
      channel: 'configiq.embed/v1', type: 'navigate:request', path: '/settings',
    }, dashboard)
  }, harness.parentOrigin)
  await page.waitForTimeout(500)

  await expect(page).toHaveURL(`${harness.parentOrigin}/configiq`)
})
