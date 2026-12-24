/**
 * The ConfigIQ site inside the harness, stubbed at its own HTTP boundary.
 *
 * Only the site's `/api/*` answers are fixtures. Navigation, rendering, the
 * capability handshake, the deploy dialog and the message channel are the real
 * application, running in a real browser on a real origin.
 */

import { expect, type FrameLocator, type Page, type Route } from '@playwright/test'

import { deployArtifact, deployTargets, predictResponse, siteCatalog } from './site-fixtures'

export interface SiteApi {
  /** The JSON body of every POST the page made, by path. */
  posts: Record<string, Record<string, unknown>>
  /** How many times a path was requested, by path. */
  requests: Record<string, number>
}

/** A response body, or a handler for the cases that need a refusal. */
export type SiteOverride = unknown | ((route: Route) => Promise<void> | void)

/**
 * Answer the site's `/api/*` calls.
 *
 * `/api/integration` is deliberately not stubbed: the app's own route decides
 * whether this deployment is embedded, from the environment the Playwright
 * config sets. Stubbing it would test the fixture instead of the handshake.
 */
export async function stubSite(
  page: Page,
  origin: string,
  overrides: Record<string, SiteOverride> = {},
): Promise<SiteApi> {
  const api: SiteApi = { posts: {}, requests: {} }

  await page.route(
    url => url.origin === origin && url.pathname.startsWith('/api/'),
    async route => {
      const { pathname } = new URL(route.request().url())
      api.requests[pathname] = (api.requests[pathname] ?? 0) + 1

      if (route.request().method() === 'POST') {
        try {
          const body: unknown = route.request().postDataJSON()
          if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
            api.posts[pathname] = body as Record<string, unknown>
          }
        } catch {
          // Not every POST carries JSON; only capture what does.
        }
      }

      if (pathname === '/api/integration') {
        await route.fallback()
        return
      }

      const override = overrides[pathname]
      if (typeof override === 'function') {
        await override(route)
        return
      }
      if (override !== undefined) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(override) })
        return
      }

      let payload: unknown = {}
      if (pathname === '/api/catalog') payload = siteCatalog
      else if (pathname === '/api/predict') payload = predictResponse
      else if (pathname === '/api/capabilities') {
        payload = {
          costings: { available: false, reason: 'No pricing service is configured here.' },
          deploy: { available: true, reason: null },
          hfConfig: { available: false, reason: 'No model hub is configured here.' },
          inferencex: { available: false, reason: 'No benchmark service is configured here.' },
          assistant: { available: false, reason: 'No assistant service is configured here.' },
        }
      } else if (pathname === '/api/deploy/targets') payload = deployTargets
      else if (pathname === '/api/deploy') payload = deployArtifact(api.posts['/api/deploy']?.namespace)
      else if (pathname === '/api/tested-models') payload = { available: true, pairs: [], approvedModels: [] }
      else if (pathname === '/api/costings/offers') payload = { schema_version: 1, rented: [], purchased: [], sources: {} }
      else if (pathname.endsWith('/models')) payload = { models: [], updated_at: null, stale: false }
      else if (pathname.endsWith('/systems')) payload = { systems: [] }
      else if (pathname.endsWith('/health')) payload = { sources: {} }

      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) })
    },
  )

  return api
}

/** The framed site. */
export function siteFrame(page: Page): FrameLocator {
  return page.frameLocator('#configiq')
}

/** Where a page's own controls are: the frame locator, or the page itself. */
type Site = Pick<Page, 'locator' | 'getByRole' | 'getByTestId'>

/** Choose the only system the fixture catalog offers. */
export async function selectSystem(site: Site): Promise<void> {
  // The label sits beside its help trigger in a group inside the component's
  // wrapper, so step up to the nearest div that contains the toggle.
  const field = site.locator('label[for="predict-performance-gpu"]').locator('xpath=ancestor::div[1]')
  const button = field.getByRole('button')
  await expect(button).not.toHaveText('Select GPU system…')
  await button.click()
  await site.getByRole('option', { name: /Smoke GPU/ }).click()
  await expect(button).toContainText('Smoke GPU')
}

/** State the model as the user would: the catalog offers one. */
export async function selectModel(site: Site): Promise<void> {
  const input = site.locator('#predict-performance-model')
  await expect(input).toBeVisible()
  if (await input.inputValue() !== 'smoke/model') {
    const clear = site.getByRole('button', { name: 'Clear selection', exact: true })
    if (await clear.isVisible()) await clear.click()
    await input.fill('smoke/model')
    await input.press('Enter')
  }
  await expect(input).toHaveValue('smoke/model')
}

/**
 * Produce an evaluated result, which is what offers a deployment.
 *
 * The result carries the engine section the captured artifact was rendered
 * from, so the dialog's request and the service's answer describe one
 * configuration.
 */
export async function evaluate(site: Site): Promise<void> {
  await selectModel(site)
  await selectSystem(site)
  await site.getByRole('button', { name: 'Calculate', exact: true }).click()
  await expect(site.getByTestId('predict-ttft')).toHaveText('640.0 ms')
}
