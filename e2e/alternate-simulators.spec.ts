import { test, type Page } from '@playwright/test'
import appConfig from '../public/config.json'
import { DEFAULT_WORKLOAD } from '../lib/workload-presets'
import { readAlternateCatalogs, type LiveSimulatorCatalog } from './live-catalog'
import {
  checkKvCache,
  checkPredict,
  checkRecommend,
  modelsDisaggregation,
  withAlternatePage,
  type CaseOptions,
} from './live-ui'
import { baselineConcurrencyPreset, alternatePairing, modelParallelism, parityModel, paritySystem } from './test-matrix'

// The dev matrices exercise the simulator a fresh profile resolves to. Every
// other advertised simulator is a user choice in Settings, and a regression
// that only affects one of them would otherwise surface nowhere until the
// weekly release check. This lane gives each alternate the same per-model
// breadth on every tool, plus the prefill/decode topologies that only some
// simulators model.
//
// No case branches on a simulator: each reads the deployed catalogue, skips a
// model that simulator does not price, asks the page only for topologies the
// catalogue says the selected backend models, and pins an API's explicit answer
// where the deployment reports one as a known gap.
test.describe.configure({ mode: 'parallel' })

// A lane exists to catch regressions, so an error is a failure rather than an
// accepted unsupported pairing. A pairing a simulator cannot serve is skipped
// below, before the page is driven.
const requireSuccess: CaseOptions = { requireSuccess: true }

/**
 * Models whose precision request the deployed API reports it cannot represent.
 *
 * A MoE model's request can carry a weight scheme for its experts while the
 * dense GEMM scheme follows the model, and an advertised simulator reports that
 * it cannot represent those as separate settings. The case still drives the
 * page and asserts that explicit answer is what the reader sees; any other
 * error still fails. The entry narrows, not hides, the gap: once the deployment
 * prices the shape, the case takes its success path and the entry should be
 * removed.
 */
const unrepresentablePrecision = new Set([
  'nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-FP8',
  'deepseek-ai/DeepSeek-V4-Pro',
  'openai/gpt-oss-120b',
  'moonshotai/Kimi-K2.5',
  'moonshotai/Kimi-K3',
])

/** The Predict case's requirements: a required result, or the pinned gap. */
function predictOptions(model: string, simulator: string): CaseOptions {
  if (!unrepresentablePrecision.has(model)) return { requireSuccess: true, simulator }
  return {
    simulator,
    expectFailure: { code: 'AISIM_UNSUPPORTED', messageIncludes: 'separate GEMM and MoE quantization' },
  }
}

/** Alternates that price this model, so the case has something to drive. */
async function pricedAlternates(page: Page, model: string): Promise<LiveSimulatorCatalog[]> {
  const priced = (await readAlternateCatalogs(page)).filter(entry => entry.models.includes(model))
  if (priced.length === 0) test.skip(true, 'No advertised alternate simulator lists this model')
  return priced
}

/**
 * P/D cases use a pairing the page can run without per-pool parallelism input:
 * a model that needs more than one GPU would make the case exercise the pool
 * editor rather than the topology.
 */
function singleGpuModel(models: readonly string[]): string {
  const single = models.filter(model => (modelParallelism[model] ?? 1) === 1)
  return parityModel(single.length > 0 ? single : models)
}

// Each approved model is priced on every alternate that lists it, on the
// alternate's own largest system and at the matrix's parallelism capped to one
// node. The default workload keeps the SLO reachable on a single node; the
// scheduled matrices already rotate workloads on the profile default.
for (const model of appConfig.approvedModels) {
  test(`Predict performance / alternate simulators / ${model}`, async ({ page }, testInfo) => {
    const entries = await pricedAlternates(page, model)
    budgetForCases(entries.length)
    for (const entry of entries) {
      const { systemId, parallelism } = alternatePairing(entry, model)
      await test.step(entry.label, async () => {
        await withAlternatePage(page, alternate => checkPredict(
          alternate,
          testInfo,
          model,
          DEFAULT_WORKLOAD,
          systemId,
          baselineConcurrencyPreset,
          parallelism,
          predictOptions(model, entry.id),
        ))
      })
    }
  })

  test(`KV cache / alternate simulators / ${model}`, async ({ page }, testInfo) => {
    const entries = await pricedAlternates(page, model)
    budgetForCases(entries.length)
    for (const entry of entries) {
      const { systemId, parallelism } = alternatePairing(entry, model)
      await test.step(entry.label, async () => {
        await withAlternatePage(page, alternate => checkKvCache(
          alternate,
          testInfo,
          model,
          DEFAULT_WORKLOAD,
          systemId,
          baselineConcurrencyPreset,
          parallelism,
          { ...requireSuccess, simulator: entry.id },
        ))
      })
    }
  })

  test(`Recommend sizing / alternate simulators / ${model}`, async ({ page }, testInfo) => {
    const entries = await pricedAlternates(page, model)
    budgetForCases(entries.length)
    for (const entry of entries) {
      const { systemId } = alternatePairing(entry, model)
      await test.step(entry.label, async () => {
        await withAlternatePage(page, alternate => checkRecommend(
          alternate,
          testInfo,
          model,
          DEFAULT_WORKLOAD,
          systemId,
          { action: 'sizing', goal: 'latency', concurrency: baselineConcurrencyPreset },
          { ...requireSuccess, simulator: entry.id },
        ))
      })
    }
  })
}

/** Alternates whose selected backend models a prefill/decode split. */
async function disaggAlternates(page: Page): Promise<LiveSimulatorCatalog[]> {
  const capable = (await readAlternateCatalogs(page)).filter(entry => modelsDisaggregation(entry))
  if (capable.length === 0) test.skip(true, 'No advertised alternate models prefill/decode disaggregation')
  return capable
}

/**
 * Give a test a budget for every case it drives.
 *
 * One test loops several simulators and topologies, and the shared runner only
 * ever raises the timeout to one case's minimum, so the test must account for
 * each case itself: two slow alternates can otherwise exceed a single case's
 * budget.
 */
const budgetForCases = (cases: number) => test.setTimeout(300_000 * Math.max(1, cases))

// One Predict case per fabric the simulator advertises: the fabric is a
// user-visible topology input, so every value the control offers must reach the
// request unchanged and produce a result.
test('Predict performance / alternate simulators / every advertised fabric', async ({ page }, testInfo) => {
  const entries = await disaggAlternates(page)
  budgetForCases(entries.reduce((total, entry) => total + entry.networks.length, 0))
  for (const entry of entries) {
    const model = singleGpuModel(entry.models)
    for (const fabric of entry.networks) {
      await test.step(`${entry.label} / ${fabric}`, async () => {
        await withAlternatePage(page, alternate => checkPredict(
          alternate,
          testInfo,
          model,
          DEFAULT_WORKLOAD,
          paritySystem(entry.systems),
          baselineConcurrencyPreset,
          modelParallelism[model] ?? 1,
          { ...requireSuccess, simulator: entry.id, servingMode: 'disagg', fabric },
        ))
      })
    }
  }
})

// The same breadth for sizing, where a fabric narrows the search rather than
// pricing one deployment.
test('Recommend sizing / alternate simulators / every advertised fabric', async ({ page }, testInfo) => {
  const entries = await disaggAlternates(page)
  budgetForCases(entries.reduce((total, entry) => total + entry.networks.length, 0))
  for (const entry of entries) {
    const model = singleGpuModel(entry.models)
    for (const fabric of entry.networks) {
      await test.step(`${entry.label} / ${fabric}`, async () => {
        await withAlternatePage(page, alternate => checkRecommend(
          alternate,
          testInfo,
          model,
          DEFAULT_WORKLOAD,
          paritySystem(entry.systems),
          { action: 'sizing', goal: 'latency', concurrency: baselineConcurrencyPreset },
          { ...requireSuccess, simulator: entry.id, servingMode: 'disagg', fabric },
        ))
      })
    }
  }
})

/**
 * A capable alternate that advertises no fabrics at all.
 *
 * A backend can model a prefill/decode split with no inter-node fabric to
 * choose, and the catalogue then offers no fabric control. The case still
 * drives the split and the runner asserts the request invents no fabric. The
 * per-fabric sweeps above cover the alternates that do advertise fabrics.
 */
async function fabriclessDisaggAlternates(page: Page): Promise<LiveSimulatorCatalog[]> {
  const fabricless = (await disaggAlternates(page)).filter(entry => entry.networks.length === 0)
  if (fabricless.length === 0) test.skip(true, 'No advertised alternate models prefill/decode without a fabric')
  return fabricless
}

test('Predict performance / alternate simulators / disaggregation without a fabric', async ({ page }, testInfo) => {
  const entries = await fabriclessDisaggAlternates(page)
  budgetForCases(entries.length)
  for (const entry of entries) {
    const model = singleGpuModel(entry.models)
    await test.step(entry.label, async () => {
      await withAlternatePage(page, alternate => checkPredict(
        alternate,
        testInfo,
        model,
        DEFAULT_WORKLOAD,
        paritySystem(entry.systems),
        baselineConcurrencyPreset,
        modelParallelism[model] ?? 1,
        { ...requireSuccess, simulator: entry.id, servingMode: 'disagg' },
      ))
    })
  }
})

test('Recommend sizing / alternate simulators / disaggregation without a fabric', async ({ page }, testInfo) => {
  const entries = await fabriclessDisaggAlternates(page)
  budgetForCases(entries.length)
  for (const entry of entries) {
    const model = singleGpuModel(entry.models)
    await test.step(entry.label, async () => {
      await withAlternatePage(page, alternate => checkRecommend(
        alternate,
        testInfo,
        model,
        DEFAULT_WORKLOAD,
        paritySystem(entry.systems),
        { action: 'sizing', goal: 'latency', concurrency: baselineConcurrencyPreset },
        { ...requireSuccess, simulator: entry.id, servingMode: 'disagg' },
      ))
    })
  }
})

/**
 * A case that asks for a P/D topology without choosing a fabric.
 *
 * The page must submit the fabric the catalogue names as that simulator's
 * default, and say so on screen: a default the reader cannot see is an
 * assumption, not a default.
 */
async function defaultFabricAlternates(page: Page): Promise<LiveSimulatorCatalog[]> {
  const named = (await disaggAlternates(page)).filter(entry => entry.defaultNetwork !== null)
  if (named.length === 0) test.skip(true, 'No advertised alternate names a default fabric')
  return named
}

test('Predict performance / alternate simulators / default fabric', async ({ page }, testInfo) => {
  const entries = await defaultFabricAlternates(page)
  budgetForCases(entries.length)
  for (const entry of entries) {
    const model = singleGpuModel(entry.models)
    await test.step(entry.label, async () => {
      await withAlternatePage(page, alternate => checkPredict(
        alternate,
        testInfo,
        model,
        DEFAULT_WORKLOAD,
        paritySystem(entry.systems),
        baselineConcurrencyPreset,
        modelParallelism[model] ?? 1,
        { ...requireSuccess, simulator: entry.id, servingMode: 'disagg' },
      ))
    })
  }
})
