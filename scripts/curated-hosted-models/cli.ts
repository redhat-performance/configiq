/**
 * Regenerate the hosted-model selection, or refresh the simulator catalogues it
 * reads.
 *
 *   npx tsx scripts/curated-hosted-models/cli.ts --refresh-simulators [--gateway URL]
 *   npx tsx scripts/curated-hosted-models/cli.ts [--gateway URL] [--feed FILE]
 *
 * Then rebuild the snapshot from the selection:
 *   cd services/aicostings && uv run python -m tools.refresh_model_catalogue
 */
import fs from 'node:fs'
import path from 'node:path'
import { FRONTIER_MODELS } from '@/lib/pricing/frontier-models'
import { parseHostedModels } from '@/lib/api/hosted-models'
import { selectCuratedOffers } from './select'

const ROOT = path.resolve(__dirname, '../..')
const SIMULATORS = path.join(ROOT, 'scripts/curated-hosted-models/simulator-models.json')
const SELECTION = path.join(ROOT, 'services/aicostings/data/model-catalogue-selection.json')
const flag = (name: string) => {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1] ?? ''
}

async function json(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) })
  if (!response.ok) throw new Error(`${url} returned ${response.status}`)
  return response.json()
}

interface CatalogueReply {
  simulators: { id: string, version: string, revision: string, models: { id: string }[] }[]
}

async function refreshSimulators(gateway: string) {
  const reply = await json(`${gateway}/api/catalog`) as CatalogueReply
  const simulators = Object.fromEntries(reply.simulators.map(s => [s.id, {
    version: s.version, revision: s.revision, models: s.models.map(m => m.id).sort(),
  }]))
  fs.writeFileSync(SIMULATORS, JSON.stringify({ fetchedFrom: gateway, fetchedAt: new Date().toISOString(), simulators }, null, 2) + '\n')
  console.log('simulators:', Object.entries(simulators).map(([id, s]) => `${id} ${s.version} (${s.models.length} models)`).join(', '))
}

async function main() {
  const gateway = (flag('--gateway') ?? 'https://configiq.dev').replace(/\/$/, '')
  if (process.argv.includes('--refresh-simulators')) return refreshSimulators(gateway)

  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/config.json'), 'utf8')) as {
    approvedModels: string[], huggingFaceModels?: string[], defaultModel?: string, defaultOpenModel?: string,
  }
  const tested: Record<string, string> = {}
  for (const [field, ids] of Object.entries({
    approvedModels: config.approvedModels, huggingFaceModels: config.huggingFaceModels ?? [],
    defaultModel: [config.defaultModel ?? ''], defaultOpenModel: [config.defaultOpenModel ?? ''],
  })) for (const id of ids) if (id) tested[id] ??= field

  const catalogue = JSON.parse(fs.readFileSync(SIMULATORS, 'utf8')) as {
    simulators: Record<string, { version: string, models: string[] }>
  }
  const feedFile = flag('--feed')
  const raw = feedFile ? JSON.parse(fs.readFileSync(feedFile, 'utf8')) : await json(`${gateway}/api/costings/models?source=openrouter`)
  const feed = parseHostedModels(raw)
  const selection = selectCuratedOffers({
    tested,
    simulators: Object.fromEntries(Object.entries(catalogue.simulators).map(([id, s]) => [id, s.models])),
    baselines: FRONTIER_MODELS.map(m => ({ provider: m.provider, id: m.id })),
    offers: feed.models,
  })
  fs.writeFileSync(SELECTION, JSON.stringify({
    inputs: {
      simulators: Object.fromEntries(Object.entries(catalogue.simulators).map(([id, s]) => [id, s.version])),
      feed: { source: 'openrouter', updatedAt: feed.updated_at ?? null, records: feed.models.length },
      tested,
    },
    knownToBoth: selection.knownToBoth,
    selected: selection.selected,
    uncovered: selection.uncovered,
  }, null, 2) + '\n')
  console.log(`selected ${selection.selected.length} offers; ${selection.uncovered.length} models have no hosted offer`)
}

main().catch(error => { console.error(error); process.exit(1) })
