import { expect, type Page, type TestInfo } from '@playwright/test'
import { test } from './live-build'
import appConfig from '../public/config.json'
import { DEFAULT_WORKLOAD } from '../lib/workload-presets'
import { readAlternateCatalogs } from './live-catalog'
import { checkKvCache, checkPredict, checkRecommend, goalLabels, withAlternatePage, type CaseOptions, type RecommendScenario } from './live-ui'
import { baselineConcurrencyPreset, modelParallelism, parityModel, paritySystem, sampledSystemForModel } from './test-matrix'

// Deployment sanity for the release-tracking host. It runs one workload on one
// sampled GPU per approved model across all three tools, plus one case for each
// remaining Recommend control, so a bad image, stale catalog, or broken deploy
// fails quickly without putting the full matrix on the production service.
// Breadth belongs to the dev suites; this suite stays small on purpose.
test.describe.configure({ mode: 'parallel' })

const sanityWorkload = DEFAULT_WORKLOAD

// A sanity run exists to prove the deployed release produces results. An API
// error here is a failed release check, not an accepted unsupported pairing.
const requireSuccess: CaseOptions = { requireSuccess: true }

type SanityTool = 'predict' | 'kv' | 'recommend'

// Exceptions to that rule, one reviewable entry at a time. The case still runs
// and still compares the UI with the API response; it accepts that model's one
// known failure instead of demanding a result. Any other error still fails the
// run, so an outage cannot pass as a known gap. Remove an entry once the
// deployment can serve the model, and the case tightens automatically.
const knownUnavailable: Record<string, {
  reason: string
  failures: Record<SanityTool, NonNullable<CaseOptions['expectFailure']>>
}> = {}

function optionsFor(model: string, tool: SanityTool, testInfo: TestInfo): CaseOptions {
  const known = knownUnavailable[model]
  if (!known) return requireSuccess
  testInfo.annotations.push({ type: 'known-unavailable', description: `${model}: ${known.reason}` })
  return { expectFailure: known.failures[tool] }
}

for (const model of appConfig.approvedModels) {
  const systemId = sampledSystemForModel(model)
  const parallelism = modelParallelism[model] ?? 1

  test(`Predict performance / ${model} / ${sanityWorkload.label} / ${systemId} / ${baselineConcurrencyPreset.label} / sanity`, async ({ page }, testInfo) => {
    await checkPredict(page, testInfo, model, sanityWorkload, systemId, baselineConcurrencyPreset, parallelism, optionsFor(model, 'predict', testInfo))
  })

  test(`KV cache / ${model} / ${sanityWorkload.label} / ${systemId} / ${baselineConcurrencyPreset.label} / sanity`, async ({ page }, testInfo) => {
    await checkKvCache(page, testInfo, model, sanityWorkload, systemId, baselineConcurrencyPreset, parallelism, optionsFor(model, 'kv', testInfo))
  })

  test(`Recommend sizing / ${model} / ${sanityWorkload.label} / ${systemId} / ${goalLabels.latency} / sanity`, async ({ page }, testInfo) => {
    await checkRecommend(page, testInfo, model, sanityWorkload, systemId, {
      action: 'sizing',
      goal: 'latency',
      concurrency: baselineConcurrencyPreset,
    }, optionsFor(model, 'recommend', testInfo))
  })
}

// One case per remaining Recommend control, spread across the first approved
// models so the suite does not grow with the model list.
const extraScenarios: RecommendScenario[] = [
  { action: 'sizing', goal: 'capacity', concurrency: baselineConcurrencyPreset },
  { action: 'sizing', goal: 'demand' },
  { action: 'pareto', goal: 'latency' },
]

for (const [index, scenario] of extraScenarios.entries()) {
  const model = appConfig.approvedModels[index]
  if (!model) continue
  const systemId = sampledSystemForModel(model)
  const scenarioLabel = `${goalLabels[scenario.goal]}${scenario.action === 'pareto' ? ' Pareto' : ''}${scenario.concurrency ? ` / ${scenario.concurrency.label}` : ''}`
  test(`Recommend sizing / ${model} / ${sanityWorkload.label} / ${systemId} / ${scenarioLabel} / sanity`, async ({ page }, testInfo) => {
    await checkRecommend(page, testInfo, model, sanityWorkload, systemId, scenario, requireSuccess)
  })
}

// The cases above run against the profile a fresh browser starts with: the
// catalog's default simulator. Every other simulator the deployment advertises
// is selectable from Settings and must answer the same pages with its own
// result. Each case names the simulator it selected and checks both the request
// and the response, so an answer from another simulator fails rather than
// passing as a fallback. A simulator the deployment does not advertise cannot
// be selected, so there is nothing to check. The pairing comes from that
// simulator's own catalogue, not the tested-model matrix.
//
// Each selected simulator drives the page once, and the per-case timeout is
// sized for one run. Give the step loop room for every alternates' case instead
// of letting the second one inherit a budget the first one already spent.
const parityBudget = (count: number) => test.setTimeout(300_000 * Math.max(1, count))

test('Predict performance / every advertised simulator / parity', async ({ page }, testInfo) => {
  // The default workload carries a shared prefix (200 tokens in the shipped
  // preset). Keep that shape explicit so a change to the default cannot drop
  // the prefix coverage this case exists for.
  expect(sanityWorkload.prefix, 'the default workload must carry a shared prefix').toBeGreaterThan(0)
  const alternates = await readAlternateCatalogs(page)
  parityBudget(alternates.length)
  for (const entry of alternates) {
    await test.step(entry.label, async () => {
      await withAlternatePage(page, async alternate => {
        const model = parityModel(entry.models)
        const parallelism = modelParallelism[model] ?? 1
        await checkPredict(alternate, testInfo, model, sanityWorkload, paritySystem(entry.systems), baselineConcurrencyPreset, parallelism, {
          requireSuccess: true,
          simulator: entry.id,
        })
      })
    })
  }
})

test('Recommend sizing / every advertised simulator / parity', async ({ page }, testInfo) => {
  // Same shared-prefix coverage as the Predict parity case: the default
  // workload's prefix is part of the request the sizing search must serve.
  expect(sanityWorkload.prefix, 'the default workload must carry a shared prefix').toBeGreaterThan(0)
  const alternates = await readAlternateCatalogs(page)
  parityBudget(alternates.length)
  for (const entry of alternates) {
    await test.step(entry.label, async () => {
      await withAlternatePage(page, async alternate => {
        const model = parityModel(entry.models)
        await checkRecommend(alternate, testInfo, model, sanityWorkload, paritySystem(entry.systems), {
          action: 'sizing',
          goal: 'latency',
          concurrency: baselineConcurrencyPreset,
        }, {
          requireSuccess: true,
          simulator: entry.id,
        })
      })
    })
  }
})

test('KV cache / every advertised simulator / parity', async ({ page }, testInfo) => {
  const alternates = await readAlternateCatalogs(page)
  parityBudget(alternates.length)
  for (const entry of alternates) {
    await test.step(entry.label, async () => {
      await withAlternatePage(page, async alternate => {
        const model = parityModel(entry.models)
        const parallelism = modelParallelism[model] ?? 1
        await checkKvCache(alternate, testInfo, model, sanityWorkload, paritySystem(entry.systems), baselineConcurrencyPreset, parallelism, {
          requireSuccess: true,
          simulator: entry.id,
        })
      })
    })
  }
})
