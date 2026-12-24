import type { Recipe, RecipeOptions } from '@/shared/embed-protocol/recipes';

type Benchmark = Recipe['benchmarks'][number];
type Card = RecipeOptions['cards'][number];
type HardwareClass = RecipeOptions['classes'][number];

/**
 * A link to the Playbooks source a recipe or a run came from, or null.
 *
 * The revision must be a full commit hash and the path must stay inside the
 * models tree with no empty, `.` or `..` segment, so a catalog entry cannot send
 * a reader anywhere but the file it names at the revision it was built from.
 */
export function playbooksUrl(sha: string | null | undefined, path: string | null | undefined): string | null {
  if (!sha || !/^[a-f0-9]{40}$/.test(sha)) return null;
  if (!path || !/^models\/[\w./+-]+$/.test(path)) return null;
  if (path.split('/').some(part => !part || part === '.' || part === '..')) return null;
  return `https://github.com/openshift-psap/inference-playbooks/blob/${sha}/${path}`;
}

/** A model card link on the Hugging Face Hub, only for a well-formed repository id. */
export function huggingFaceUrl(hub: string | null | undefined): string | null {
  return hub && /^[\w-]+\/[\w-][\w.-]*$/.test(hub) ? `https://huggingface.co/${hub}` : null;
}

/** The workload a run measured, named as the harness names it. Unknown context stays unspecified. */
export function benchmarkLabel({ harness, profile, run }: Pick<Benchmark, 'harness' | 'profile' | 'run'>): string {
  if (harness === 'guidellm') return profile === 'IP-8k/1k' ? 'GuideLLM 8k/1k' : 'GuideLLM';
  if (harness === 'aiperf') {
    const context = profile?.match(/^aiperf-agentx-(\d+)([km])$/);
    if (!context) return 'AIPerf';
    return `AIPerf Agentx - ${context[1]}${context[2] === 'm' ? 'M' : 'k'} context`;
  }
  return harness || run;
}

/** `nvidia-h200-x8` as "8 × H200". Anything else is shown as recorded. */
export function runHardware(hardware: string): string {
  return hardware.replace(/^nvidia-(.+)-x(\d+)$/, '$2 × $1').toUpperCase();
}

/**
 * Platform names as a reader knows them, over the ids the catalog records.
 *
 * The catalog writes a release as a product token and a version (`rhoai 3.5`,
 * `vllm v0.31.0`); the product token is a lower-case identifier, not a name a
 * reader would recognise. A map, not a record: a platform id a link carries
 * must not reach properties every object inherits.
 */
const PLATFORM_DISPLAY_LABELS = new Map([
  ['rhoai', 'RHOAI'],
  ['vllm', 'vLLM'],
]);

/** "rhoai 3.5" as "RHOAI 3.5" and "vllm v0.31.0" as "vLLM v0.31.0". */
export function platformLabel(value: string): string {
  const [name, ...rest] = value.trim().split(/\s+/);
  const display = PLATFORM_DISPLAY_LABELS.get(name.toLowerCase());
  return display ? [display, ...rest].join(' ') : value.trim();
}

/**
 * The platform a run was measured on when it is not the recipe's, or null.
 * Showing it only when it differs keeps the common case quiet and the unusual
 * one impossible to miss.
 */
export function testedElsewhere(run: Pick<Benchmark, 'tested'>, recipePlatform: string): string | null {
  const tested = run.tested.trim();
  if (!tested) return null;
  return tested.toLowerCase() === recipePlatform.trim().toLowerCase() ? null : platformLabel(tested);
}

/**
 * What qualifies a run's numbers, in words.
 *
 * Shown whenever a run is shown, with or without a sweep: a figure whose
 * configuration is unproven must never appear without saying so.
 */
export function runQualifiers(run: Benchmark, differentPlatform: boolean): string[] {
  const notes: string[] = [];
  if (run.completeness === 'full-sweep') notes.push('Full sweep');
  else if (run.completeness && run.completeness !== 'unknown') notes.push(`${run.completeness} run`);
  if (!differentPlatform && run.attribution.startsWith('other-platform')) {
    notes.push('Tested on a different platform');
  }
  notes.push(
    run.attribution.endsWith('configuration: unproven')
      ? 'Exact configuration unverified'
      : run.attribution,
  );
  return notes;
}

/** Sweep points in concurrency order. */
export function sortedSweep(run: Pick<Benchmark, 'sweep'>) {
  return [...run.sweep].sort((a, b) => a.concurrency - b.concurrency);
}

/** Smoke runs and short sweeps keep their table but no graph. */
export function graphable(run: Pick<Benchmark, 'completeness' | 'sweep'>): boolean {
  return run.completeness !== 'smoke' && run.sweep.length > 2;
}

/** A hardware class as the reader chooses it: nodes, GPUs and product, and the name when ambiguous. */
export function classLabel(c: HardwareClass, showName: boolean): string {
  const nodes = `${c.nodes} ${c.nodes === 1 ? 'node' : 'nodes'}`;
  return `${nodes} × ${c.gpus} ${c.product.replace(/^NVIDIA-/, '')} GPUs${showName ? ` · ${c.name}` : ''}`;
}

/** A card for a model the options name but no card describes. */
export function bareCard(id: string): Card {
  return { id, name: id, family: id, hub: null, recipes: 0, runs: 0, hardware: [], precision: [] };
}

const lower = (value: string | null | undefined) => value?.toLowerCase() ?? '';

/** Models whose id, name, hub id or family contain the search text. */
export function searchModels(cards: readonly Card[], query: string): Card[] {
  const term = query.trim().toLowerCase();
  return cards.filter(card => [card.id, card.name, card.hub, card.family].some(tag => lower(tag).includes(term)));
}

/**
 * The model a search points at on its own: the single match, or the one whose id,
 * name or hub id equals the text exactly. Null when it is ambiguous.
 */
export function searchTarget(cards: readonly Card[], query: string): Card | undefined {
  const term = query.trim().toLowerCase();
  const matches = searchModels(cards, query);
  if (matches.length === 1) return matches[0];
  // A card with no hub id is not an exact match for an empty search.
  return matches.find(card => [card.id, card.name, card.hub].some(tag => !!tag && lower(tag) === term));
}

/** A file name for a downloaded source manifest. */
export function manifestFileName(recipe: Pick<Recipe, 'recipe'>): string {
  return `${recipe.recipe.replace(/[^\w.-]/g, '-')}.yaml`;
}

/** The decision, as a label and the colour the design system gives it. */
export const DECISIONS: Record<Recipe['decision'], { text: string; color: 'green' | 'orange' | 'grey' | 'red' }> = {
  compatible: { text: 'Compatible', color: 'green' },
  compatible_with_warnings: { text: 'Compatible with warnings', color: 'orange' },
  unsupported: { text: 'Unsupported', color: 'grey' },
  incompatible: { text: 'Incompatible', color: 'red' },
  indeterminate: { text: 'Indeterminate', color: 'grey' },
};
