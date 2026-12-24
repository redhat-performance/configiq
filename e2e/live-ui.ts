import { writeFile } from 'node:fs/promises'
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test'
import appConfig from '../public/config.json'
import { formatBytes } from '../lib/utils/format'
import type { WorkloadPreset } from '../lib/workload-presets'
import type { ConcurrencyPreset } from '../lib/concurrency-presets'
import { formatApiError, parseFrontierBody } from '../lib/pareto/parse'
import { describeSweepCoverage } from '../lib/pareto/sweep-caption'
import { readSimulatorCatalog, type LiveSimulatorCatalog } from './live-catalog'
import { matrixDemandRate } from './test-matrix'

/**
 * Shared live-UI case runners.
 *
 * Each runner drives one deployed page, captures the request the browser sends,
 * and compares it with the current API response. The scheduled suites only
 * choose which cases to run; the assertions live here so the weekly, sampled,
 * and deployment-sanity suites cannot drift apart.
 */

export interface PredictResponse {
  status?: string
  /**
   * The simulator that produced this result, as the service reports it. It must
   * be the simulator the case selected; a response that names another one is a
   * silent fallback.
   */
  simulator?: string
  memory?: number
  ttft?: number
  tpot?: number
  request_latency?: number
  tokens_per_second?: number
  memory_breakdown?: { weights_bytes?: number; kv_cache_bytes?: number } | null
  memory_unavailable_reason?: string | null
  error?: { code?: string; message?: string }
  detail?: string
}

export interface KvCacheResponse {
  status?: string
  kvCache?: { totalBytes?: number; perTokenBytes?: number }
  memoryBreakdown?: { weightsBytes?: number }
  metadata?: { simulator?: string }
  error?: { code?: string; message?: string }
}

export interface CompletedRecommendation {
  status: 'completed'
  error?: never
  simulator?: string
  recommendation: { gpusNeeded: number; gpusPerReplica: number }
  memoryAvailable?: boolean
  memory: { value: number }
  performance: { ttftLatencyMs: number }
  throughput: { tokensPerSecond: number }
  demand?: { achievedRps?: number | null }
  capacity?: { capacitySequences?: number | null; performanceAvailable?: boolean }
}

export interface FailedRecommendation {
  status?: 'failed'
  error?: { code?: string; message?: string }
}

export type Recommendation = CompletedRecommendation | FailedRecommendation

export type RecommendScenario =
  | { action: 'sizing'; goal: 'latency' | 'capacity'; concurrency: ConcurrencyPreset }
  | { action: 'sizing'; goal: 'demand'; concurrency?: never }
  | { action: 'pareto'; goal: 'latency' | 'demand'; concurrency?: never }

/**
 * `requireSuccess` turns an API error into a test failure.
 *
 * The scheduled matrices accept an API error when the UI renders the matching
 * error state, because some model/GPU pairings are expected to be unsupported.
 * The deployment sanity suite sets it: a release that cannot produce a result
 * for the one sampled pairing per model is broken, and reporting that as pass
 * would make the suite meaningless.
 */
export interface CaseOptions {
  requireSuccess?: boolean
  /**
   * The one API failure a wholly unavailable model may produce.
   *
   * A sanity case that exempts a model from `requireSuccess` still insists the
   * response is that model's known failure, so an unrelated outage cannot pass
   * as a known gap. Matching a code alone is not enough where the endpoints
   * report different codes; `messageIncludes` pins the credential failure.
   */
  expectFailure?: { code?: string; messageIncludes?: string }
  /**
   * The simulator this case runs against, as the deployed catalog names it.
   *
   * Omitted keeps the profile a fresh browser starts with: the catalog's
   * default simulator and the configured default backend, which is what the
   * scheduled matrices exercise. Naming one writes it to the profile before
   * the page loads, and the case then uses that simulator's own systems,
   * models, and backend. The request and the response must both name it, so a
   * silent fallback to another simulator fails the case.
   */
  simulator?: string
  /**
   * The serving topology the case asks the page for.
   *
   * Omitted runs the page's default. `disagg` selects the prefill/decode split
   * and, where the simulator offers an inter-node fabric, submits `fabric` or
   * the fabric the catalog names as that simulator's default.
   */
  servingMode?: 'agg' | 'disagg'
  /** Inter-node fabric a disaggregated case selects. */
  fabric?: string
}

/**
 * One case's simulator, as resolved from the deployed catalog.
 *
 * The case asserts against this rather than against a mirrored constant, so a
 * service that renames its default simulator or backend needs no test change.
 */
interface CaseTarget extends LiveSimulatorCatalog {
  /** The inference backend a fresh profile resolves for this simulator. */
  backend: string
  /** The localStorage key holding the backend-version pin for this simulator. */
  versionKey: string
}

/**
 * Give one case its own budget without lowering a larger one.
 *
 * A caller that runs several simulators in one test raises the timeout for the
 * whole test. Re-setting it to a single case's budget here would cut that
 * budget short, so only ever raise it.
 */
function setCaseTimeout(testInfo: TestInfo) {
  test.setTimeout(Math.max(testInfo.timeout, 300_000))
}

/**
 * The backend a fresh profile resolves for one simulator: the configured
 * default when that simulator offers it, otherwise the simulator's own first
 * backend. A case that seeds the profile uses this so the case never submits a
 * pairing the simulator does not offer.
 */
export function preferredBackend(catalog: LiveSimulatorCatalog): string {
  return catalog.backends.includes(appConfig.defaultBackend)
    ? appConfig.defaultBackend
    : catalog.backends[0]
}

/**
 * Whether the backend a case will select can model a prefill/decode split.
 *
 * This mirrors what the page resolves from the same catalogue, so a lane can
 * choose not to ask for a topology the deployment would refuse.
 */
export function modelsDisaggregation(catalog: LiveSimulatorCatalog): boolean {
  const backend = preferredBackend(catalog)
  return Boolean(backend) && catalog.disaggregatedBackends.includes(backend)
}

/**
 * Resolve the simulator under test and seed the profile the page will read.
 *
 * The profile seeds only the simulator and backend choices. It never seeds a
 * backend version, so the request still omits `backend_version` and the API
 * resolves its own default — the same thing a first-time reader sees.
 */
async function prepareCase(page: Page, options: CaseOptions): Promise<CaseTarget> {
  const catalog = await readSimulatorCatalog(page, options.simulator)
  // A first-time profile has no saved backend, so Settings resolves the
  // configured one. Seed that same choice, using the simulator's own catalogue
  // so the case never submits a pairing the simulator does not offer.
  const backend = preferredBackend(catalog)
  if (!backend) {
    throw new Error(`The deployed catalog reports no inference backend for ${catalog.id}`)
  }
  await page.addInitScript(({ simulator, backend }) => {
    localStorage.setItem('settings_simulator', simulator)
    localStorage.setItem('settings_inference_backend', backend)
  }, { simulator: catalog.id, backend })
  return {
    ...catalog,
    backend,
    versionKey: `settings_backend_version_v2:${catalog.id}`,
  }
}

/**
 * The artifact name for one case: the simulator, then any topology the case
 * pinned, so cases that share a simulator and model keep separate files.
 */
function artifactName(target: CaseTarget, options: CaseOptions, name: string): string {
  const scenario = [target.id]
  if (options.servingMode === 'disagg') scenario.push('disagg')
  if (options.fabric) scenario.push(options.fabric)
  return name.replace(/\.json$/, `-${scenario.join('-')}.json`)
}

/**
 * Run one alternate's case on its own page.
 *
 * `prepareCase` seeds the simulator and backend with `page.addInitScript`, and
 * an init script runs on every navigation of the page it was registered on.
 * Reusing one page for several alternates leaves scripts from earlier ones
 * installed, and Playwright does not define their execution order, so an
 * earlier alternate can overwrite the current profile before the app loads.
 * A fresh page per alternate keeps each seeded profile isolated.
 */
export async function withAlternatePage(page: Page, run: (alternate: Page) => Promise<void>) {
  const alternate = await page.context().newPage()
  try {
    await run(alternate)
  } finally {
    await alternate.close()
  }
}

/** The fabric a disaggregated request carries when the case names none. */
function expectedFabric(options: CaseOptions, target: CaseTarget): string | null {
  if (options.fabric) return options.fabric
  if (target.defaultNetwork) return target.defaultNetwork
  return target.networks[0] ?? null
}

/**
 * Require the fabric control whenever the case or the catalogue names a fabric.
 *
 * Skipping selection when the control is missing would let a sweep report every
 * advertised fabric as covered without choosing one, and would let a
 * default-fabric case skip both the value and the notice it exists to check.
 * Only a case that names no fabric and a catalogue that advertises none may run
 * without the control.
 */
async function requireFabricControl(control: Locator, options: CaseOptions, target: CaseTarget) {
  if (options.fabric) {
    await expect(
      control,
      `The page must offer the fabric control for ${options.fabric}, which the catalogue advertises`,
    ).toHaveCount(1)
  } else if (target.networks.length > 0) {
    await expect(
      control,
      'The page must offer a fabric control when the catalogue advertises fabrics',
    ).toHaveCount(1)
  }
}

/**
 * Assert the request describes the topology the case selected.
 *
 * `fabricOffered` reports whether the page rendered an inter-node fabric
 * control. A page that offers none is not asked for a fabric, so the request
 * must not name one.
 */
function assertServingMode(
  body: Record<string, unknown>,
  options: CaseOptions,
  target: CaseTarget,
  fabricOffered: boolean,
) {
  if (options.servingMode !== 'disagg') return
  expect(body, 'The request must ask for the prefill/decode topology the case selected')
    .toMatchObject({ mode: 'disagg' })
  if (!fabricOffered) {
    expect(body, 'A page with no fabric control must not submit one').not.toHaveProperty('fabric')
    return
  }
  const fabric = expectedFabric(options, target)
  if (fabric) {
    expect(body, 'The request must name the fabric the case selected')
      .toMatchObject({ fabric })
  } else {
    expect(body, 'A catalog that names no fabric must not have one invented').not.toHaveProperty('fabric')
  }
}

function assertKnownFailure(options: CaseOptions, code: string | undefined, message: string | undefined): void {
  const expected = options.expectFailure
  if (!expected) return
  const actual = `code=${code ?? 'none'} message=${message ?? 'none'}`
  if (expected.code && code !== expected.code) {
    throw new Error(`Expected the known ${expected.code} failure, got ${actual}`)
  }
  if (expected.messageIncludes && !(message ?? '').includes(expected.messageIncludes)) {
    throw new Error(`Expected the known failure to mention "${expected.messageIncludes}", got ${actual}`)
  }
}

export const goalLabels = { latency: 'Latency SLO', demand: 'Throughput demand', capacity: 'Concurrency capacity' } as const

function predictErrorTitle(code?: string): string {
  switch (code) {
    case 'OOM': return 'Not enough GPU memory'
    case 'AUTH_REQUIRED': return 'Authentication required'
    case 'MODEL_NOT_FOUND': return 'Model not found'
    case 'SIMULATOR_MISMATCH': return 'Simulator mismatch'
    case 'AISIM_NO_CONFIGURATION': return 'No valid configuration found'
    case 'AISIM_UNSUPPORTED': return 'Request not supported'
    case 'AISIM_BUSY': return 'Sizing service busy'
    case 'AISIM_TIMEOUT': return 'Request timed out'
    case 'AISIM_UNAVAILABLE': return 'Sizing service unavailable'
    default: return 'Estimate failed'
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// An inline alert's heading starts with screen-reader text naming its severity
// ("Warning alert: "), so the title is the end of the heading, not all of it.
function alertTitle(page: Page, title: string): Locator {
  return page.getByRole('heading', { name: new RegExp(`^(?:[A-Za-z]+ alert: )?${escapeRegExp(title)}$`) })
}

function recommendErrorTitle(code?: string): string {
  switch (code) {
    case 'AISIM_TIMEOUT': return 'Request timed out'
    case 'AISIM_NO_CONFIGURATION': return 'No valid configuration found'
    case 'NO_FIT': return 'No valid configuration found'
    case 'AISIM_UNSUPPORTED': return 'Request not supported'
    case 'AISIM_BUSY': return 'Sizing service busy'
    case 'AISIM_UNAVAILABLE': return 'Sizing service unavailable'
    case 'AISIM_NOT_CONFIGURED': return 'Service not configured'
    case 'AISIM_INVALID_RESPONSE': return 'Unexpected response'
    case 'SIMULATOR_MISMATCH': return 'Simulator mismatch'
    case 'INVALID_REQUEST': return 'Invalid input'
    case 'NETWORK_ERROR': return 'Connection error'
    default: return 'Sizing failed'
  }
}

/**
 * Open a page and fail on a gateway error with a message that names the cause.
 * A 5xx from the host in front of the app leaves the page with none of the
 * elements the case waits for, which otherwise reports as a missing control.
 */
export async function openPage(page: Page, path: string): Promise<void> {
  const response = await page.goto(path)
  expect(
    response?.status(),
    `GET ${path} must reach the app; a 503 from the host in front of it is rate limiting (see docs/UI_E2E_TESTING.md)`,
  ).toBeLessThan(500)
}

export async function saveJson(testInfo: TestInfo, name: string, value: unknown) {
  const path = testInfo.outputPath(name)
  await writeFile(path, JSON.stringify(value, null, 2))
  await testInfo.attach(name, { path, contentType: 'application/json' })
}

export async function selectModel(page: Page, inputId: string, model: string) {
  const input = page.locator(`#${inputId}`)
  await expect(input).toBeVisible()
  await expect(input).not.toHaveValue('')
  await input.fill(model)
  await input.press('Enter')
  await expect(input).toHaveValue(model)
}

export async function selectSystem(page: Page, inputId: string, name: string) {
  // The label sits beside its help trigger in a group inside the component's
  // wrapper, so step up to the nearest div that contains the toggle.
  const field = page.locator(`label[for="${inputId}"]`).locator('xpath=ancestor::div[1]')
  await expect(field.getByRole('button')).not.toHaveText('Select GPU system…')
  await field.getByRole('button').click()
  const option = page.getByRole('option').filter({ hasText: name })
  await expect(option).toBeVisible()
  await option.click()
  await expect(field.getByRole('button')).toContainText(name)
}

function displayedTileValue(page: Page, name: RegExp) {
  return page.getByRole('button', { name }).locator('[class*="tileValue"]')
}

/**
 * Check that the deployment exposes the model and presets the case is about to
 * use. This is a capability check, not a version check: the workflow pins the
 * checked-out commit to the deployed build before any case runs.
 *
 * Model membership has two claims, and which one applies depends on where the
 * case took the model from. A model from the deployment's tested list must
 * still be on that list. A model the simulator's own catalogue named must be on
 * that catalogue's list when the catalogue reports the list is complete; a
 * catalogue that also resolves models outside its list says nothing by
 * omission, so a model it does name needs no further check. The presets are
 * deployment inputs shared by every simulator.
 */
export async function verifyDeployedPreset(
  page: Page,
  model: string,
  workload: WorkloadPreset,
  concurrency: ConcurrencyPreset | undefined,
  catalog: Pick<LiveSimulatorCatalog, 'id' | 'models' | 'modelsExhaustive'>,
) {
  const response = await page.request.get('/config.json')
  expect(response.ok(), 'The deployed UI configuration must be available').toBeTruthy()
  const config = await response.json() as {
    approvedModels?: string[]
    workloadPresets?: Array<{ key: string }>
    concurrencyPresets?: Array<{ key: string }>
  }
  // The case took its model from one of two places, so each claim is checked
  // against the list that model came from. A simulator that reports a complete
  // catalogue cannot price a model it does not name. One that also resolves
  // models outside its list says nothing by omission: the catalogue named a
  // model, so only a tested model still needs the deployment to list it.
  if (catalog.modelsExhaustive) {
    expect(
      catalog.models,
      `The deployed ${catalog.id} catalog reports a complete model list, so it must list this model`,
    ).toContain(model)
  } else if (appConfig.approvedModels.includes(model)) {
    expect(config.approvedModels, 'The deployed UI must list this approved model').toContain(model)
  }
  if (concurrency) expect(config.concurrencyPresets?.map(preset => preset.key)).toContain(concurrency.key)
  if (workload.key !== 'default') {
    expect(config.workloadPresets?.map(preset => preset.key), 'The deployed UI must list this workload preset').toContain(workload.key)
  }
}

export async function checkPredict(
  page: Page,
  testInfo: TestInfo,
  model: string,
  workload: WorkloadPreset,
  systemId: string,
  concurrency: ConcurrencyPreset,
  parallelism: number,
  options: CaseOptions = {},
) {
  setCaseTimeout(testInfo)
  const target = await prepareCase(page, options)
  await verifyDeployedPreset(page, model, workload, concurrency, target)
  const system = target.systems.find(item => item.id === systemId)
  expect(system, `The deployed ${target.id} catalog must contain ${systemId}`).toBeDefined()
  await page.addInitScript(() => localStorage.setItem('predict-performance-tour-seen', 'true'))
  await openPage(page, '/predict')
  const savedVersion = await page.evaluate(key => localStorage.getItem(key), target.versionKey)
  await selectModel(page, 'predict-performance-model', model)
  await selectSystem(page, 'predict-performance-gpu', system!.name)
  await page.getByRole('button', { name: workload.label, exact: true }).click()
  await page.getByRole('button', { name: concurrency.label, exact: true }).click()
  // The assumptions card starts collapsed, and the serving-mode and parallelism
  // controls live inside it. Open it once for whichever of them the case needs.
  if (options.servingMode === 'disagg' || parallelism > 1) {
    await page.getByText('Want to change assumptions?', { exact: true }).click()
  }
  let fabricOffered = false
  if (options.servingMode === 'disagg') {
    await page.getByRole('button', { name: 'Disaggregated', exact: true }).click()
    const fabric = page.locator('#predict-network-fabric')
    await requireFabricControl(fabric, options, target)
    if (options.fabric) await fabric.selectOption(options.fabric)
    fabricOffered = await fabric.count() > 0
  }
  if (parallelism > 1) {
    await page.getByRole('spinbutton', { name: 'Tensor parallel size (TP)' }).fill(String(parallelism))
    const expertParallel = page.getByRole('spinbutton', { name: 'MoE expert parallel (EP)' })
    if (await expertParallel.isVisible()) await expertParallel.fill(String(parallelism))
  }
  const calculate = page.getByRole('button', { name: 'Calculate', exact: true })
  await expect(calculate).toBeEnabled()

  const responsePromise = page.waitForResponse(
    response => new URL(response.url()).pathname === '/api/predict',
    { timeout: 240_000 },
  )
  await calculate.click()
  const response = await responsePromise
  const body = response.request().postDataJSON() as Record<string, unknown>
  const result = await response.json() as PredictResponse
  await saveJson(testInfo, artifactName(target, options, 'predict-request.json'), body)
  await saveJson(testInfo, artifactName(target, options, 'predict-response.json'), result)

  expect(body).toMatchObject({
    model_path: model,
    system: systemId,
    backend: target.backend,
    simulator: target.id,
    tp_size: parallelism,
    isl: workload.isl,
    osl: workload.osl,
    batch_size: concurrency.concurrency,
  })
  if (savedVersion) expect(body.backend_version).toBe(savedVersion)
  else expect(body).not.toHaveProperty('backend_version')
  if (workload.prefix) expect(body).toMatchObject({ prefix: workload.prefix })
  else expect(body).not.toHaveProperty('prefix')
  assertServingMode(body, options, target, fabricOffered)
  if (options.servingMode === 'disagg' && fabricOffered && !options.fabric) {
    const named = expectedFabric(options, target)
    if (named) {
      await expect(
        page.locator('#predict-network-fabric option', { hasText: `Simulator default (${named})` }),
        'The default option must name the fabric the page will submit when the case leaves the choice to the catalog',
      ).toHaveCount(1)
      await expect(page.locator('#predict-network-fabric')).toHaveValue('')
    }
  }

  if (!response.ok() || result.status === 'failed') {
    const errorCode = result.error?.code ?? 'AISIM_NO_CONFIGURATION'
    const errorMessage = result.error?.message ?? result.detail
    if (options.requireSuccess) {
      throw new Error(`Predict did not complete for ${model} on ${systemId}: ${errorCode}${errorMessage ? ` — ${errorMessage}` : ''}`)
    }
    assertKnownFailure(options, errorCode, errorMessage)
    await expect(alertTitle(page, predictErrorTitle(errorCode))).toBeVisible()
    if (!['OOM', 'AUTH_REQUIRED', 'MODEL_NOT_FOUND', 'AISIM_TIMEOUT'].includes(errorCode)) {
      // The alert always keeps the diagnostic under Technical details, even
      // when the response omitted its message and the adapter supplied a
      // fallback. Expand it whenever the control exists.
      const details = page.getByText('Technical details', { exact: true })
      if (await details.count() > 0) await details.click()
      await expect(page.getByText(errorMessage ?? 'AISimulators prediction failed', { exact: true })).toBeVisible()
    }
    return
  }
  expect(result.simulator, 'The response must name the simulator the case selected').toBe(target.id)
  if (options.requireSuccess && (typeof result.ttft !== 'number' || typeof result.tpot !== 'number')) {
    throw new Error(`Predict returned no timing metrics for ${model} on ${systemId}`)
  }

  const ttft = result.ttft ?? 0
  const tpot = result.tpot ?? 0
  const weightTile = page.getByRole('button', { name: /^Weight memory / })
  const kvTile = page.getByRole('button', { name: /^KV cache \/ req / })
  if (options.servingMode === 'disagg') {
    // A disaggregated run sizes two pools, so the page replaces the single-job
    // weights and KV tiles with per-pool detail. There is no aggregate tile for
    // the response to be compared against.
    await expect(weightTile).toHaveCount(0)
    await expect(kvTile).toHaveCount(0)
  } else if (typeof result.memory !== 'number' && !result.memory_breakdown) {
    await expect(weightTile).toHaveCount(0)
    await expect(kvTile).toHaveCount(0)
    const memoryWarning = typeof result.memory_unavailable_reason === 'string'
      ? result.memory_unavailable_reason
      : 'The selected simulator did not return a memory breakdown.'
    await expect(page.getByText(memoryWarning)).toBeVisible()
  } else {
    const weightGb = Math.round(result.memory_breakdown
      ? (result.memory_breakdown.weights_bytes ?? 0) / 1024 ** 3
      : (result.memory ?? 0) * 0.5)
    const kvMbPerRequest = Math.round((result.memory_breakdown?.kv_cache_bytes ?? 0) / 1024 ** 3 / concurrency.concurrency * 1000)
    await expect(weightTile).toContainText(`${weightGb}GB`)
    await expect(kvTile).toContainText(`${kvMbPerRequest}MB`)
  }
  await expect(page.locator('[class*="paramGrid"] > div').filter({ hasText: /^TTFT\b/ }).locator(':scope > div').nth(1)).toHaveText(`${ttft.toFixed(1)} ms`)
  await expect(page.locator('[class*="paramGrid"] > div').filter({ hasText: /^TPOT\b/ }).locator(':scope > div').nth(1)).toHaveText(`${tpot.toFixed(1)} ms`)
  const hasTiming = Number.isFinite(ttft) && Number.isFinite(tpot)
  const requestLatency = hasTiming
    ? typeof result.request_latency === 'number'
      ? result.request_latency
      : ttft + tpot * workload.osl
    : 0
  const throughput = typeof result.tokens_per_second === 'number'
    ? result.tokens_per_second
    : hasTiming && workload.osl > 0 && requestLatency > 0 ? workload.osl * 1000 / requestLatency : 0
  await expect(page.locator('[class*="paramGrid"] > div').filter({ hasText: /^Throughput\b/ }).locator(':scope > div').nth(1)).toHaveText(`${throughput.toFixed(1)} tok/s`)
}

export async function checkKvCache(
  page: Page,
  testInfo: TestInfo,
  model: string,
  workload: WorkloadPreset,
  systemId: string,
  concurrency: ConcurrencyPreset,
  parallelism: number,
  options: CaseOptions = {},
) {
  setCaseTimeout(testInfo)
  const target = await prepareCase(page, options)
  await verifyDeployedPreset(page, model, workload, concurrency, target)
  const system = target.systems.find(item => item.id === systemId)
  expect(system, `The deployed ${target.id} catalog must contain ${systemId}`).toBeDefined()
  await openPage(page, '/kv-cache')
  const savedVersion = await page.evaluate(key => localStorage.getItem(key), target.versionKey)
  await selectModel(page, 'kv-model', model)
  await selectSystem(page, 'kv-gpu', system!.name)
  await page.getByRole('button', { name: workload.label, exact: true }).click()
  await page.getByRole('button', { name: concurrency.label, exact: true }).click()
  if (parallelism > 1) {
    await page.getByRole('button', { name: 'Adjust? (edit fields below)', exact: true }).click()
    await page.locator('#kv-tp').fill(String(parallelism))
    await page.locator('#kv-moe-ep').fill(String(parallelism))
  }
  const responsePromise = page.waitForResponse(
    response => new URL(response.url()).pathname === '/api/memory',
    { timeout: 240_000 },
  )
  const calculate = page.getByRole('button', { name: 'Calculate', exact: true })
  await expect(calculate).toBeEnabled()
  await calculate.click()
  const response = await responsePromise
  const body = response.request().postDataJSON() as Record<string, unknown>
  const result = await response.json() as KvCacheResponse
  await saveJson(testInfo, artifactName(target, options, 'memory-request.json'), body)
  await saveJson(testInfo, artifactName(target, options, 'memory-response.json'), result)

  expect(body).toMatchObject({
    model_path: model,
    system: systemId,
    backend: target.backend,
    simulator: target.id,
    max_num_tokens: workload.isl + workload.osl,
    max_batch_size: concurrency.concurrency,
    tp_size: parallelism,
    ...(parallelism > 1 ? { moe_ep_size: parallelism } : {}),
  })
  if (savedVersion) expect(body.backend_version).toBe(savedVersion)
  else expect(body).not.toHaveProperty('backend_version')
  if (!response.ok() || result.status !== 'completed') {
    const detail = result.error?.message ?? (response.ok() ? 'the response reported no completion' : `HTTP ${response.status()}`)
    if (options.requireSuccess) {
      throw new Error(`KV cache calculation did not complete for ${model} on ${systemId}: ${detail}`)
    }
    assertKnownFailure(options, result.error?.code, result.error?.message)
    if (result.error?.message) {
      await expect(page.getByText(result.error.message, { exact: true })).toBeVisible()
    } else {
      await expect(page.getByRole('heading', { name: /Calculation failed/ })).toBeVisible()
    }
    return
  }
  expect(
    result.metadata?.simulator,
    'The response must name the simulator the case selected',
  ).toBe(target.id)
  if (options.requireSuccess) {
    expect(
      typeof result.kvCache?.totalBytes === 'number' || typeof result.kvCache?.perTokenBytes === 'number',
      `KV cache calculation for ${model} on ${systemId} returned no cache metrics`,
    ).toBe(true)
  }
  if (typeof result.kvCache?.totalBytes === 'number') {
    await expect(page.getByRole('button', { name: /^Available for KV cache \/ GPU / }).locator('[class*="tileValue"]')).toHaveText(formatBytes(result.kvCache.totalBytes))
  }
  if (typeof result.kvCache?.perTokenBytes === 'number') {
    await expect(page.getByRole('button', { name: /^Per token / }).locator('[class*="tileValue"]')).toHaveText(formatBytes(result.kvCache.perTokenBytes))
  }
}

interface CapturedResponse {
  contentType: string
  body: string
}

async function captureBrowserRecommendation(page: Page) {
  await page.addInitScript(() => {
    const browserWindow = window as typeof window & { __recommendBody?: { contentType: string; body: string } }
    const originalFetch = window.fetch.bind(window)
    window.fetch = async (...args) => {
      const response = await originalFetch(...args)
      const requestUrl = typeof args[0] === 'string' ? args[0] : args[0] instanceof URL ? args[0].href : args[0].url
      if (new URL(requestUrl, location.href).pathname === '/api/recommend') {
        void response.clone().text().then(body => {
          browserWindow.__recommendBody = { contentType: response.headers.get('content-type') ?? '', body }
        })
      }
      return response
    }
  })
}

async function capturedRecommendation(page: Page): Promise<Recommendation> {
  await page.waitForFunction(
    () => Boolean((window as typeof window & { __recommendBody?: CapturedResponse }).__recommendBody),
    undefined,
    { timeout: 240_000 },
  )
  const captured = await page.evaluate(() => (window as typeof window & { __recommendBody: CapturedResponse }).__recommendBody)
  const body = captured.body
  if (captured.contentType.includes('application/json')) return JSON.parse(body) as Recommendation
  const blocks = body.replaceAll('\r\n', '\n').split('\n\n')
  for (const block of blocks.reverse()) {
    const data = block.split('\n').find(line => line.startsWith('data:'))
    if (!data) continue
    const event = JSON.parse(data.slice(5).trim()) as { type: string; response?: Recommendation }
    if (event.type === 'completed' && event.response) return event.response
  }
  throw new Error('Recommendation stream ended without a completed event')
}

export async function checkRecommend(
  page: Page,
  testInfo: TestInfo,
  model: string,
  workload: WorkloadPreset,
  systemId: string,
  scenario: RecommendScenario,
  options: CaseOptions = {},
) {
  setCaseTimeout(testInfo)
  const target = await prepareCase(page, options)
  await verifyDeployedPreset(page, model, workload, scenario.concurrency, target)
  const { systems, objectives } = target
  const system = systems.find(item => item.id === systemId)
  expect(system, `The deployed catalog must contain ${systemId}`).toBeDefined()
  const pageLoadErrors: string[] = []
  page.on('pageerror', error => pageLoadErrors.push(`JavaScript: ${error.message}`))
  page.on('console', message => {
    if (message.type() === 'error') pageLoadErrors.push(`Console: ${message.text()}`)
  })
  page.on('requestfailed', request => {
    pageLoadErrors.push(`Request: ${request.method()} ${request.url()} — ${request.failure()?.errorText ?? 'unknown error'}`)
  })
  page.on('response', response => {
    if (response.status() >= 400) pageLoadErrors.push(`HTTP ${response.status()}: ${response.url()}`)
  })
  if (scenario.action === 'sizing') await captureBrowserRecommendation(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await openPage(page, '/recommend')
  try {
    await expect(page.getByRole('button', { name: 'Default', exact: true })).toBeVisible({ timeout: 45_000 })
  } catch (error) {
    await saveJson(testInfo, 'page-load-diagnostics.json', {
      url: page.url(),
      errors: pageLoadErrors,
      state: await page.evaluate(() => ({ readyState: document.readyState, stylesheets: document.styleSheets.length, scripts: document.scripts.length })),
    })
    throw error
  }
  const savedVersion = await page.evaluate(key => localStorage.getItem(key), target.versionKey)
  await selectModel(page, 'adv-model', model)
  await selectSystem(page, 'adv-gpu', system!.name)
  const goalButton = page.getByRole('button', { name: goalLabels[scenario.goal], exact: true })
  if (scenario.goal === 'capacity' && !objectives.includes('concurrency_capacity')) {
    await expect(goalButton).toHaveCount(0)
    if (options.requireSuccess) {
      throw new Error(`The deployed catalog does not offer concurrency-capacity sizing for ${model} on ${systemId}, which this suite requires`)
    }
    test.skip(true, 'The deployed catalog does not offer concurrency-capacity sizing')
  }
  await goalButton.click()
  await page.getByRole('button', { name: workload.label, exact: true }).click()
  if (scenario.concurrency) await page.getByRole('button', { name: scenario.concurrency.label, exact: true }).click()
  let fabricOffered = false
  if (options.servingMode === 'disagg') {
    // The customization card also opens when a workload preset is applied, so
    // the control below is a toggle. Open it only when it is still closed.
    const servingMode = page.getByRole('group', { name: 'Serving mode' })
    if (await servingMode.count() === 0) {
      await page.getByRole('button', { name: 'Adjust? (edit fields below)', exact: true }).click()
    }
    await servingMode.getByRole('button', { name: 'Disaggregated', exact: true }).click()
    const fabric = page.locator('#recommend-network-fabric')
    await requireFabricControl(fabric, options, target)
    if (options.fabric) await fabric.selectOption(options.fabric)
    fabricOffered = await fabric.count() > 0
  }
  const action = page.getByRole('button', { name: scenario.action === 'pareto' ? 'Pareto frontier' : 'Calculate', exact: true })
  if (scenario.action === 'pareto' && !objectives.includes('pareto')) {
    await expect(action).toBeDisabled()
    if (options.requireSuccess) {
      throw new Error(`The deployed catalog does not offer Pareto sweeps for ${model} on ${systemId}, which this suite requires`)
    }
    test.skip(true, 'The deployed catalog does not offer Pareto sweeps')
  }
  await expect(action).toBeEnabled()
  // The Pareto action fires the sizing request and the sweep together, so the
  // first `/api/recommend` response on the page may belong to either half.
  // Pick the sweep when that is the action under test.
  const responsePromise = page.waitForResponse(
    response => {
      if (new URL(response.url()).pathname !== '/api/recommend') return false
      if (scenario.action !== 'pareto') return true
      const posted = response.request().postDataJSON() as { objective?: unknown } | null
      return posted?.objective === 'pareto'
    },
    { timeout: 240_000 },
  )
  await action.click()
  const response = await responsePromise
  const request = response.request().postDataJSON() as Record<string, unknown>
  await saveJson(testInfo, artifactName(target, options, 'recommend-live-request.json'), request)
  expect(request).toMatchObject({
    model_path: model, system: systemId,
    backend: target.backend,
    simulator: target.id,
    isl: workload.isl, osl: workload.osl,
    objective: scenario.action === 'pareto' ? 'pareto' : scenario.goal === 'latency' ? 'min_gpus' : scenario.goal === 'capacity' ? 'concurrency_capacity' : 'throughput_demand',
    sla_mode: scenario.goal === 'latency' ? 'enforce' : 'none',
  })
  if (scenario.action === 'pareto') {
    expect(request).not.toHaveProperty('target_concurrency')
    expect(request).not.toHaveProperty('target_request_rate')
    if (scenario.goal === 'demand') {
      expect(request).not.toHaveProperty('ttft')
      expect(request).not.toHaveProperty('tpot')
    } else expect(request).toMatchObject({ ttft: 1000, tpot: 30 })
  } else if (scenario.goal === 'demand') {
    expect(request).toMatchObject({ target_request_rate: matrixDemandRate })
    expect(request).not.toHaveProperty('target_concurrency')
    expect(request).not.toHaveProperty('ttft')
    expect(request).not.toHaveProperty('tpot')
  } else {
    expect(request).toMatchObject({ target_concurrency: scenario.concurrency.concurrency })
    expect(request).not.toHaveProperty('target_request_rate')
    if (scenario.goal === 'latency') expect(request).toMatchObject({ ttft: 1000, tpot: 30 })
    else {
      expect(request).not.toHaveProperty('ttft')
      expect(request).not.toHaveProperty('tpot')
    }
  }
  if (savedVersion) expect(request.backend_version).toBe(savedVersion)
  else expect(request).not.toHaveProperty('backend_version')
  if (workload.prefix) expect(request).toMatchObject({ prefix: workload.prefix })
  else expect(request).not.toHaveProperty('prefix')
  assertServingMode(request, options, target, fabricOffered)
  if (scenario.action === 'pareto') {
    const result = await response.json() as unknown
    await saveJson(testInfo, artifactName(target, options, 'recommend-live-response.json'), result)
    const frontier = page.getByRole('region', { name: 'Pareto frontier' })
    await expect(frontier).toBeVisible()
    if (!response.ok()) {
      if (options.requireSuccess) {
        throw new Error(`Pareto sweep failed for ${model} on ${systemId}: ${formatApiError(result, `HTTP ${response.status()}`)}`)
      }
      const failureCode = typeof result === 'object' && result !== null
        ? (result as { error?: { code?: unknown } }).error?.code
        : undefined
      assertKnownFailure(options, typeof failureCode === 'string' ? failureCode : undefined, formatApiError(result, ''))
      await expect(frontier.getByText(formatApiError(result, `Pareto sweep failed (${response.status()})`), { exact: true })).toBeVisible()
      return
    }
    const hasCandidates = typeof result === 'object' && result !== null && Array.isArray((result as { candidates?: unknown }).candidates)
    const parsed = parseFrontierBody(result)
    expect(parsed, 'The current API must return a parseable Pareto response').not.toBeNull()
    expect(parsed!.simulator, 'The response must name the simulator the case selected').toBe(target.id)
    if (options.requireSuccess && (!hasCandidates || parsed!.candidates.length === 0)) {
      throw new Error(`Pareto sweep for ${model} on ${systemId} returned no evaluated candidates`)
    }
    // The page collates the sizing recommendation into the sweep list, so the
    // feasible table can hold one row the sweep never evaluated. The coverage
    // line is derived from the sweep's own candidates and is the exact check.
    await expect(frontier.getByText(describeSweepCoverage(parsed!.sweep, parsed!.candidates))).toBeVisible()
    const feasible = parsed!.candidates.filter(candidate => candidate.status === 'feasible')
    const failed = parsed!.candidates.filter(candidate => candidate.status !== 'feasible')
    if (feasible.length > 0) {
      // A long table opens on the frontier, the best rows and the
      // recommendation, with the rest behind a disclosure. The panel renders
      // that disclosure only when a row is hidden, so open it when it is there.
      // The sizing recommendation can merge into the table after the sweep
      // renders and hide a row that was visible, so look again until the table
      // holds every feasible row. Once opened the disclosure stays open.
      const others = frontier.getByRole('button', { name: /^Show \d+ other evaluated candidates?$/ })
      const table = frontier.getByRole('table', { name: /Feasible candidates/ })
      await expect.poll(async () => {
        if (await others.count() > 0) await others.click()
        return table.locator('tbody tr').count()
      }, { message: 'The candidate table must list every feasible row the sweep returned' })
        .toBeGreaterThanOrEqual(feasible.length)
    }
    if (failed.length > 0) {
      await frontier.getByRole('button', { name: `Show failed attempts (${failed.length})` }).click()
      const table = frontier.getByRole('table', { name: /Failed attempts/ })
      await expect(table.locator('tbody tr')).toHaveCount(failed.length)
    }
    return
  }
  const result = await capturedRecommendation(page)
  await saveJson(testInfo, artifactName(target, options, 'recommend-live-response.json'), result)
  if (!response.ok() || result.status !== 'completed') {
    if (options.requireSuccess) {
      const code = result.error?.code ?? `HTTP ${response.status()}`
      const detail = result.error?.message
      throw new Error(`Recommend sizing did not complete for ${model} on ${systemId}: ${code}${detail ? ` — ${detail}` : ''}`)
    }
    assertKnownFailure(options, result.error?.code, result.error?.message)
    await expect(alertTitle(page, recommendErrorTitle(result.error?.code))).toBeVisible()
    if (result.error?.message && ['AISIM_NO_CONFIGURATION', 'SIMULATOR_MISMATCH'].includes(result.error.code ?? '')) {
      await page.getByText('Technical details', { exact: true }).click()
      await expect(page.getByText(result.error.message, { exact: true })).toBeVisible()
    }
    return
  }
  expect(result.simulator, 'The response must name the simulator the case selected').toBe(target.id)
  await expect(displayedTileValue(page, /^GPUs required /)).toHaveText(`${result.recommendation.gpusNeeded}× ${system!.name}`)
  const memoryTile = page.getByRole('button', { name: /^Peak mem \/ GPU / })
  if (result.memoryAvailable === false) {
    await expect(memoryTile).toHaveCount(0)
    await expect(page.getByText('Memory estimates are unavailable for this result; the memory tile is hidden.')).toBeVisible()
  } else {
    await expect(displayedTileValue(page, /^Peak mem \/ GPU /)).toHaveText(`${Math.round(result.memory.value * 10) / 10}GB`)
  }
  if (scenario.goal === 'latency') {
    await expect(displayedTileValue(page, /^TTFT /)).toHaveText(`${Math.round(result.performance.ttftLatencyMs)}ms`)
  } else if (scenario.goal === 'demand') {
    await expect(displayedTileValue(page, /^Demand /)).toHaveText(`${result.demand?.achievedRps?.toFixed(1) ?? '—'}req/s`)
  } else {
    await expect(displayedTileValue(page, /^Capacity /)).toHaveText(`${result.capacity?.capacitySequences ?? '—'}seq`)
  }
  if (scenario.goal !== 'capacity' || result.capacity?.performanceAvailable) {
    // The tile's label names what it measures for the objective (a demand
    // result reports the replay's throughput), so find it by its value.
    await expect(page.getByTestId('recommend-throughput')).toHaveText(`${Math.round(result.throughput.tokensPerSecond)}tok/s`)
  } else {
    await expect(page.getByTestId('recommend-throughput')).toHaveCount(0)
  }
}
