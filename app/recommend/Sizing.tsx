'use client';

import * as React from 'react';
import { Label, Button, Accordion, AccordionItem, AccordionToggle, AccordionContent, FormSelect, FormSelectOption, ToggleGroup, ToggleGroupItem } from '@patternfly/react-core';
import MicrochipIcon from '@patternfly/react-icons/dist/esm/icons/microchip-icon';
import MemoryIcon from '@patternfly/react-icons/dist/esm/icons/memory-icon';
import ClockIcon from '@patternfly/react-icons/dist/esm/icons/clock-icon';
import TachometerAltIcon from '@patternfly/react-icons/dist/esm/icons/tachometer-alt-icon';
import EyeIcon from '@patternfly/react-icons/dist/esm/icons/eye-icon';
import EyeSlashIcon from '@patternfly/react-icons/dist/esm/icons/eye-slash-icon';
import ExclamationTriangleIcon from '@patternfly/react-icons/dist/esm/icons/exclamation-triangle-icon';
import CheckCircleIcon from '@patternfly/react-icons/dist/esm/icons/check-circle-icon';
import DollarSignIcon from '@patternfly/react-icons/dist/esm/icons/dollar-sign-icon';
import { InfoStrip, InfoStripAction } from '@/components/ui/InfoStrip';
import { WarningPanel } from '@/components/ui/WarningPanel';
import { ApiErrorAlert } from '@/components/ui/ApiErrorAlert';
import { backendDisplayLabel } from '@/lib/backend-labels';
import { DebugPanel } from '@/components/DebugPanel/DebugPanel';
import { exchangeRuns } from '@/lib/debug/types';

import styles from './Sizing.module.css';
import { fetchModelConfig } from '@/lib/huggingface/fetch-config';
import { useRecommend, type RecommendObjective, type RecommendParams, type SizingGoal } from '@/contexts/RecommendContext';
import { isMoeConfig, type PhaseConfig } from '@/lib/api/recommend';
import { recommendCoverageLine } from './coverage';
import { FrontierPanel } from '@/components/frontier/FrontierPanel';
import { CapacityOptionsPanel } from '@/components/capacity/CapacityOptionsPanel';
import { useCatalog, engineVersionSupport } from '@/lib/hooks/useCatalog';
import { useTestedModels } from '@/lib/hooks/useTestedModels';
import { TestedGpuEmptyState } from '@/components/ui/TestedGpuEmptyState';
import { useTestedSystemRestore } from '@/lib/hooks/useTestedSystemRestore';
import { testedSystemsFirst, validatedSystemIdsForModel } from '@/lib/tested-models/registry-types';
import { gpuSystemDisplayLabel } from '@/lib/tested-models/display';
import { useSettings } from '@/contexts/SettingsContext';
import { useRememberDefaultModel } from '@/lib/hooks/useRememberedDefaults';
import { useDeploymentPricer } from '@/lib/hooks/useDeploymentPricer';
import { describeDeploymentCost, HARDWARE_SCOPE_NOTE } from '@/lib/deployment-cost/presentation';
import { useCapabilities } from '@/lib/hooks/useCapabilities';
import { getAppConfig } from '@/lib/app-config';
import { DEFAULT_WORKLOAD, matchWorkloadPreset, workloadPresetOptions, type WorkloadPreset } from '@/lib/workload-presets';
import { matchConcurrencyPresetKey, type ConcurrencyPreset } from '@/lib/concurrency-presets';
import { ModelInput } from '@/components/ui/ModelInput';
import { ComboBox, type ComboBoxItem } from '@/components/ModelComboBox/ModelComboBox';
import { buildModelItems, needsHfConfig } from '@/lib/model-options';
import { GpuSystemInput } from '@/components/ui/GpuSystemInput';
import { ResultProvenance } from '@/components/ui/ResultProvenance'
import { TestedPerformanceFeedback } from '@/components/ui/TestedPerformanceFeedback';
import { useTestedClassifier } from '@/lib/hooks/useTestedClassifier';
import type { CanonicalClassifierInput, ClassifierPhaseInput } from '@/lib/tested-models/types';
import { resolveSearchFabric, submittedInputsMatch } from './inputs-match';
import { actionGateBlockedReason, resolveDeployTarget } from '@/lib/pareto/deploy-target';
import { candidateSaveBlock, resolveSaveTarget } from '@/lib/pareto/save-target';
import { isSizingProjection } from '@/lib/pareto/recommendation';
import { statusForModel, type ModelCheckStatus, type ModelStatusCheck } from '@/lib/model-status';
import { CopyLinkButton } from '@/components/help/CopyLinkButton';
import { SaveToComparisonButton } from '@/components/comparison/SaveToComparisonButton';
import { DownloadManifestButton } from '@/components/deploy/DownloadManifestButton';
import { ClusterDeployButton, DeploymentDialog } from '@/components/deploy/ClusterDeployButton';
import { DeployArtifactDialog } from '@/components/deploy/DeployArtifactDialog';
import { useEmbed } from '@/contexts/EmbedContext';
import type { Candidate } from '@/lib/types/pareto';
import { buildRecommendEntry, sizingGoalFrom } from '@/lib/comparison/recommend-entry';
import { buildCandidateEntry, candidateDeploymentShape } from '@/lib/comparison/candidate-entry';
import type { ComparisonEntry } from '@/lib/comparison/types';
import { TourButton } from '@/components/help/TourButton';
import { PageActions } from '@/components/layout/PageActions';
import { FABRIC_NONE } from '@/lib/deep-links/common';
import { recommendLink, type RecommendLinkValues } from '@/lib/deep-links/pages';
import { defineAccessors } from '@/lib/deep-links/shared-view';
import { useSharedView } from '@/lib/deep-links/useSharedView';
import { useLinkProvenance } from '@/lib/deep-links/useLinkProvenance';
import { SharedViewProvenance } from '@/components/ui/SharedViewProvenance';
import { GpuChipLoader } from '@/components/GpuChipLoader/GpuChipLoader';
import { Term } from '@/app/predict/performanceHelpers';
import { FieldHelp } from '@/components/ui/FieldHelp';
import { formatLatencyBound } from '@/lib/utils/format';

/** Offered rate a demand run starts from; the UI labels it as the default. */
const DEFAULT_DEMAND_RATE = 10;
// The demand fabric control's third state: leave the field unset so the
// simulator's documented default resolves it. FormSelect needs a string, so the
// "untouched" null state gets a sentinel distinct from a real fabric name and
// from the "None" sentinel the link contract uses.
const FABRIC_SIMULATOR_DEFAULT = '__simulator_default__';

/**
 * The link's own starting points. A field left at one of these is omitted from
 * a generated link, so the recipient falls back to the same value.
 *
 * `prefix` is deliberately not one of them. Links written before the
 * system-prompt default left it out and meant 0, so every generated link states
 * it explicitly and an opened link without it applies 0 (`absent` below).
 */
const RECOMMEND_LINK_DEFAULTS: RecommendLinkValues = {
  goal: 'demand',
  isl: 2048,
  osl: 128,
  concurrency: 1,
  ttft: 1000,
  tpot: 30,
  demandRate: DEFAULT_DEMAND_RATE,
};

/** Match a retained request back to the sizing goal that produced it. */
function goalFromParams(params: RecommendParams | null): SizingGoal {
  if (!params) return 'demand';
  const objective = params.objective
    ?? (params.sla_mode === 'none' ? 'throughput_demand' : 'min_gpus');
  if (objective === 'concurrency_capacity') return 'capacity';
  if (objective === 'throughput_demand') return 'demand';
  return 'latency';
}

/**
 * Word a serving mode for the collapsed summary.
 *
 * `null` is the page's default, not a third mode: the request pins no mode and
 * the service returns whichever deployment answers the workload.
 */
function describeServingMode(mode: 'agg' | 'disagg' | null): string {
  if (mode === 'agg') return 'aggregated';
  if (mode === 'disagg') return 'disaggregated';
  return 'service default (aggregated or disaggregated)';
}

// ─── FlipTile (reused from Quick Estimate pattern) ───────────────────────────

function FlipTile({ dark = false, front, back }: {
  dark?: boolean; front: React.ReactNode; back: React.ReactNode;
}) {
  const [flipped, setFlipped] = React.useState(false);
  return (
    <div
      className={`${styles.flip} ${dark ? styles.tileDark : ''} ${flipped ? styles.flipped : ''}`}
      role="button" tabIndex={0} aria-pressed={flipped}
      onClick={() => setFlipped(f => !f)}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setFlipped(f => !f); } }}
    >
      <div className={`${styles.flipFace} ${styles.flipFront}`}>
        {front}
        <span className={styles.seeMath}>↻ see math</span>
      </div>
      <div className={`${styles.flipFace} ${styles.flipBack}`}>
        {back}
        <span className={styles.seeMath}>↻ flip back</span>
      </div>
    </div>
  );
}

// ─── Phase (disagg pool) tile ────────────────────────────────────────────────

/**
 * Compact parallelism label for a worker/phase. Shows attention dims (TP/PP/DP)
 * and, for MoE, expert dims separately — EP (moe_ep) and ETP (moe_tp).
 */
function parallelLabel(p: {
  tensorParallelSize: number
  pipelineParallelSize: number
  dataParallelSize: number
  contextParallelSize?: number
  moeExpertParallelSize: number | null
  moeTensorParallelSize: number | null
}): string {
  const parts = [`TP${p.tensorParallelSize}`, `PP${p.pipelineParallelSize}`];
  if (p.dataParallelSize > 1) parts.push(`DP${p.dataParallelSize}`);
  if (p.contextParallelSize != null && p.contextParallelSize > 1) parts.push(`CP${p.contextParallelSize}`);
  if (isMoeConfig(p.moeTensorParallelSize, p.moeExpertParallelSize)) {
    if (p.moeExpertParallelSize != null && p.moeExpertParallelSize > 1) parts.push(`EP${p.moeExpertParallelSize}`);
    if (p.moeTensorParallelSize != null && p.moeTensorParallelSize > 1) parts.push(`ETP${p.moeTensorParallelSize}`);
  }
  return parts.join(' · ');
}

function PhaseTile({ name, icon, phase }: {
  name: string; icon: React.ReactNode; phase: PhaseConfig;
}) {
  const poolGpus = phase.workers * phase.gpusPerWorker;
  // gpus/worker dims that are > 1 (matches the SDK's tp·pp·dp·cp definition).
  const gpwFactors = [
    ['TP', phase.tensorParallelSize],
    ['PP', phase.pipelineParallelSize],
    ['DP', phase.dataParallelSize],
    ['CP', phase.contextParallelSize],
  ].filter(([, v]) => (v as number) > 1);
  const gpwMath = gpwFactors.length > 0
    ? gpwFactors.map(([, v]) => v).join(' × ')
    : '1';
  return (
    <FlipTile
      front={
        <>
          <span className={styles.tileLabel}>{icon} {name}</span>
          <span className={styles.tileValue}>
            {poolGpus}<span className={styles.tileUnit}>GPUs</span>
          </span>
          <span className={styles.tileSub}>
            {phase.workers} worker{phase.workers === 1 ? '' : 's'} × {phase.gpusPerWorker} GPU/worker · {parallelLabel(phase)}
            {phase.batchSize != null ? ` · bs ${phase.batchSize}` : ''}
          </span>
        </>
      }
      back={
        <>
          <div className={styles.backTitle}>{name} pool</div>
          <div className={styles.formula}>
            {parallelLabel(phase)}<br />
            gpus/worker = {gpwMath} = <span className={styles.em}>{phase.gpusPerWorker}</span><br />
            workers = <span className={styles.em}>{phase.workers}</span>
            {phase.batchSize != null && <> · bs = <span className={styles.em}>{phase.batchSize}</span></>}<br />
            pool = <span className={styles.em}>{phase.workers} × {phase.gpusPerWorker} = {poolGpus} GPUs</span>
          </div>
        </>
      }
    />
  );
}

// ─── useCountUp (reused from Quick Estimate) ─────────────────────────────────

function useCountUp(target: number, duration = 750, decimals = 0) {
  const [val, setVal] = React.useState(target);
  const raf = React.useRef<number>(0);
  React.useEffect(() => {
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      setVal(target); return;
    }
    const start = performance.now();
    const tick = (now: number) => {
      const p = Math.min((now - start) / duration, 1);
      const e = 1 - Math.pow(1 - p, 4);
      setVal(target * e);
      if (p < 1) raf.current = requestAnimationFrame(tick);
    };
    raf.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf.current);
  }, [target, duration]);
  const factor = Math.pow(10, decimals);
  return Math.round(val * factor) / factor;
}

// ─── Component ───────────────────────────────────────────────────────────────

export default function Sizing() {
  const { hydrated, hfToken, defaultModel: settingsDefaultModel, defaultSystem: settingsDefaultSystem, inferenceBackend, backendVersion, simulator, costingsEnabled, setDefaultSystem } = useSettings();
  // Framed, one Deploy control creates the resource; standalone, the same
  // position holds the artifact download. They never render together.
  const { canDeploy } = useEmbed();
  const capabilities = useCapabilities();
  // A framed deployment follows the dashboard's capability reply; a standalone
  // one follows whether this deployment can render artifacts. Every deployment
  // action on the page uses this one value so the header, the rows and the
  // dialogs cannot disagree.
  const deployEnabled = canDeploy || capabilities.deploy.available;
  const { modelOptions: allCatalogModels, gpuOptions: allCatalogGpus, modelSpecs, networkOptions, simulatorSupport, simulators, objectives: catalogObjectives, timeoutSeconds: gatewayTimeout, isLoading: catalogLoading } = useCatalog();
  // A simulator may price only a subset of the catalog. Its override narrows
  // the pickers; no override means the top-level catalog is its support.
  // An unavailable simulator has an explicit empty support entry, so its pages
  // never fall back to another simulator's catalogue.
  const support = simulatorSupport[simulator];
  const simulatorUnavailable = support?.available === false;
  const catalogModels = support?.models ?? allCatalogModels;
  const catalogGpus = React.useMemo(
    () => (support
      ? allCatalogGpus.filter(option => support.systems.includes(option.systemId))
      : allCatalogGpus),
    [support, allCatalogGpus],
  );
  const engineBackend = support?.backends.find(backend => backend.id === inferenceBackend)
    ?? support?.backends[0];
  const engineSupport = engineVersionSupport(engineBackend, backendVersion || engineBackend?.defaultVersion);
  const disaggSupported = engineSupport?.disaggregated ?? true;
  // The catalog reports whether a P/D run needs a fabric, so the control
  // follows that capability instead of assuming a topology.
  const fabricRequired = engineBackend?.disaggregationRequiresFabric ?? false;
  // Whether a capacity run can return disaggregated comparison options, so the
  // explanation describes the options the service really offers.
  const capacityOffersDisagg = engineBackend?.capacityOptions.disaggregated ?? false;
  // Name the release in the "cannot disaggregate" explanation without ever
  // rendering an empty version.
  const modeledBackendLabel = [
    inferenceBackend === 'vllm' ? 'vLLM' : inferenceBackend,
    backendVersion || engineBackend?.defaultVersion,
  ].filter(Boolean).join(' ');
  const { pairs: testedPairs, validatedModelIds, isLoading: testedModelsLoading, isAvailable: testedModelsAvailable } = useTestedModels();
  const MODEL_OPTIONS = catalogModels;
  const [networkFabric, setNetworkFabric] = React.useState<string | null>(null);
  const availableNetworks = support?.networks ?? networkOptions;
  // The simulator names the fabric its P/D topology uses by default. Never
  // invent a fabric name: an empty catalog means aggregate-only search.
  const defaultNetworkFabric = support?.defaultNetwork ?? availableNetworks[0] ?? '';
  const selectedNetworkFabric = networkFabric ?? defaultNetworkFabric;

  // eslint-disable-next-line react-hooks/exhaustive-deps -- hydrated gates config.json readiness
  const modelItems: ComboBoxItem[] = React.useMemo(() => buildModelItems(catalogModels, modelSpecs, validatedModelIds), [catalogModels, modelSpecs, validatedModelIds, hydrated]);

  // Input state
  const [model, setModel] = React.useState('');
  const [testedOnly, setTestedOnly] = React.useState(false);
  // Persist the model only after a pick in this tool. Filter-driven
  // replacements must not overwrite the cross-tool default.
  const modelTouched = React.useRef(false);
  const [hfConfig, setHfConfig] = React.useState<Record<string, unknown> | null>(null);
  // A simulator that models a catalog also says which models it cannot price.
  // The default model may be one of them; surface that instead of replacing it.
  const modelUnsupported = model !== '' && (support?.modelsExhaustive ?? false) && !catalogModels.includes(model);

  // Set model from settings after context has loaded from localStorage.
  // Track readiness separately from the value: an intentionally empty saved
  // default is a valid, settled state.
  const modelFromSettings = React.useRef(false);
  const [settingsDefaultsApplied, setSettingsDefaultsApplied] = React.useState(false);
  React.useEffect(() => {
    if (!hydrated || modelFromSettings.current) return;
    modelFromSettings.current = true;
    setModel(settingsDefaultModel);
    setSettingsDefaultsApplied(true);
  }, [hydrated, settingsDefaultModel]);
  const [gpuSystem, setGpuSystem] = React.useState('');
  const [gpuReady, setGpuReady] = React.useState(false);
  // The linked system the shared simulator did not offer yet. It is re-applied
  // once the catalog for the accepted simulator arrives.
  const pendingLinkedSystem = React.useRef<string | null>(null);
  const testedSystemsForModel = React.useMemo(
    () => new Set(testedPairs.filter(pair => pair.modelId === model).map(pair => pair.systemId)),
    [testedPairs, model],
  );
  const validatedSystemsForModel = React.useMemo(
    () => new Set(validatedSystemIdsForModel({ pairs: testedPairs }, model)),
    [testedPairs, model],
  );
  const selectableGpus = React.useMemo(
    () => testedOnly
      ? catalogGpus.filter(gpu => validatedSystemsForModel.has(gpu.systemId))
      : testedSystemsFirst(catalogGpus, testedSystemsForModel),
    [catalogGpus, testedSystemsForModel, testedOnly, validatedSystemsForModel],
  );

  const gpuOptionsLoading = catalogLoading || (testedOnly && testedModelsLoading);
  const testedGpuEmpty = testedOnly && !gpuOptionsLoading && selectableGpus.length === 0;
  // Start from the system remembered across tools. A saved system the current
  // simulator cannot offer falls back to the first selectable one without
  // replacing the stored preference.
  React.useEffect(() => {
    if (!hydrated || catalogLoading || gpuReady) return;
    const preferred = settingsDefaultSystem && selectableGpus.some(gpu => gpu.systemId === settingsDefaultSystem)
      ? settingsDefaultSystem
      : selectableGpus[0]?.systemId ?? '';
    setGpuSystem(preferred);
    setGpuReady(true);
  }, [hydrated, catalogLoading, gpuReady, settingsDefaultSystem, selectableGpus]);
  const [isl, setIsl] = React.useState(2048);
  const [osl, setOsl] = React.useState(128);
  const [maxSeqLen, setMaxSeqLen] = React.useState<number | null>(null);
  const [prefillMaxSeqLen, setPrefillMaxSeqLen] = React.useState<number | null>(null);
  const [decodeMaxSeqLen, setDecodeMaxSeqLen] = React.useState<number | null>(null);
  const [ttft, setTtft] = React.useState(1000);
  const [tpot, setTpot] = React.useState(30);
  // Start at a single user so the first estimate sizes the smallest
  // configuration; see d32b0dd and 0730b07. Users raise this with the presets.
  const [targetConcurrency, setTargetConcurrency] = React.useState(1);
  const [requestLatency, setRequestLatency] = React.useState<number | null>(null);
  const [prefix, setPrefix] = React.useState(DEFAULT_WORKLOAD.prefix ?? 0);

  // GPU sizer (persistent across navigation)
  const { params, runMode, isLoading, result: primaryResult, error, errorCode, elapsed, debugRequest, debugResponse, debugStatus, debugDuration, frontier, startSizing, startPareto, reset } = useRecommend();
  // One line for what the run searched: the search summary and the sweep report
  // overlapping facts, so compose them once instead of printing both.
  const coverageLine = primaryResult
    ? recommendCoverageLine({ searchSummary: primaryResult.searchSummary, sweep: primaryResult.sweep })
    : null;
  // Three sizing goals share one Calculate flow. `demand` asks how many GPUs
  // sustain an arrival rate; `latency` enforces the TTFT/TPOT (or E2E) SLA;
  // `capacity` asks how many GPUs hold N sequences at full context. Both
  // aggregate-only goals report performance without gating on it. Restore the
  // retained request's goal so returning to the page does not force a reset
  // just to reselect the goal that produced the visible result.
  const [goal, setGoal] = React.useState<SizingGoal>(() => goalFromParams(params));
  const [demandRate, setDemandRate] = React.useState(DEFAULT_DEMAND_RATE);
  const isDemand = goal === 'demand';
  const isCapacity = goal === 'capacity';
  // The simulator advertises the goals it can answer. Gate the selector on that
  // capability, never on the simulator's ID.
  const availableObjectives = support?.objectives ?? catalogObjectives;
  const capacitySupported = availableObjectives.includes('concurrency_capacity');
  const paretoSupported = availableObjectives.includes('pareto');
  // Demand and capacity both report a GPU count without a latency SLA. Demand
  // can still search a topology: the fabric control below has three states
  // (simulator default, none, a named fabric). Capacity reports aggregated
  // configurations plus disaggregated comparison options and never searches a
  // topology, so only capacity is aggregate-only.
  const noLatencySlaGoal = isDemand || isCapacity;
  // Demand's three-state control reads its raw selection: null is untouched
  // (omit the field), '' is an explicit "None", and a name is the topology.
  // The latency goals show the resolved default in their control instead.
  const fabricSelectionInput = isDemand ? networkFabric : selectedNetworkFabric;
  // The mode the user or a shared link pinned, or null while nothing has pinned
  // one. A null choice is the page's default: it submits no mode, so the
  // service resolves the deployment and the page reports what it resolved.
  const [servingModeChoice, setServingModeChoice] = React.useState<'agg' | 'disagg' | null>(null);
  // Whether the simulator can search a prefill/decode topology at all: it must
  // model one, the goal must offer the choice, and a P/D search needs a fabric,
  // so a catalog that offers none leaves nothing to search. Both inputs are
  // capability, never a simulator ID.
  const disaggCapable = disaggSupported
    && !noLatencySlaGoal
    && (!fabricRequired || availableNetworks.length > 0);
  // The explicit "None" fabric is an aggregate-only request, so it leaves no P/D
  // topology either.
  const disaggSelectable = disaggCapable && (!fabricRequired || selectedNetworkFabric !== '');
  // Demand chooses a topology directly through the fabric control rather than
  // through a serving-mode pin. Capacity has no topology choice.
  const fabricChoiceAvailable = fabricRequired && (isDemand ? disaggSupported : disaggCapable);
  // Clamp submission; never overwrite the choice. An explicit mode therefore
  // survives a goal or simulator change and applies again as soon as the form
  // can honour it. A pinned prefill/decode mode the form cannot honour falls
  // back to an explicit aggregated request rather than a mode the service would
  // reject, and an unpinned mode submits nothing at all.
  const servingMode: 'agg' | 'disagg' | null =
    servingModeChoice === 'disagg' && !disaggSelectable ? 'agg' : servingModeChoice;
  // Per-pool limits and fabric belong to a pinned prefill/decode mode only: an
  // unpinned run may be served aggregated, and `mode=agg` cannot carry them.
  const disaggregatedView = servingMode === 'disagg';
  // A Pareto sweep is not a sizing goal, so it is unavailable only when the
  // simulator cannot compute one or the workload has no throughput trade-off.
  // It is unavailable for capacity because capacity already reports P/D options.
  const paretoDisabledReason = isCapacity
    ? 'Pareto frontier is not available for concurrency-capacity sizing.'
    : !paretoSupported
      ? 'Pareto frontier is not available for the selected simulator.'
      : null;

  // Model status + HF config
  const [modelCheck, setModelCheck] = React.useState<ModelStatusCheck>({ model: '', status: 'idle' });
  // A status applies only to the model it was computed for. Until the current
  // model is checked, treat it as idle so a stale status cannot authorize
  // saving an unvalidated model as the default.
  const modelStatus = statusForModel(modelCheck, model);
  useRememberDefaultModel(
    model,
    modelTouched.current && !modelUnsupported &&
      (modelStatus === 'supported' || modelStatus === 'catalog' || modelStatus === 'fetched'),
  );

  // Capacity runs return ranked alternatives. The result panel shows whichever
  // option is promoted; every other view keeps the primary recommendation so
  // the search summary and provenance still describe what was submitted.
  const [selectedCapacityOptionId, setSelectedCapacityOptionId] = React.useState<string | null>(null);
  // The Pareto row whose engine the artifact dialog is open for. One dialog
  // serves every row, so a table of dozens of candidates does not mount dozens.
  const [deployCandidate, setDeployCandidate] = React.useState<Candidate | null>(null);
  // The row the frontier panel selects. The header actions act on it, so the
  // page-level control always names the configuration the table shows.
  const [selectedCandidateId, setSelectedCandidateId] = React.useState<string | null>(null);
  // A sweep that leaves `ready` invalidates the row it was opened from.
  React.useEffect(() => {
    if (frontier.status !== 'ready') setDeployCandidate(null);
  }, [frontier.status]);
  React.useEffect(() => {
    setSelectedCapacityOptionId(null);
  }, [primaryResult]);
  const capacityOptions = primaryResult?.capacityOptions ?? [];
  const selectedCapacityOption = capacityOptions.find(
    option => option.optionId === selectedCapacityOptionId,
  ) ?? null;
  const result = selectedCapacityOption?.result ?? primaryResult;
  // The result outlives a remount, but the input goal does not. Derive the
  // result's objective from the request that produced it so returning to
  // /recommend does not relabel a demand or capacity result as a latency one.
  const resultObjective = params?.objective
    ?? (params?.sla_mode === 'none' ? 'throughput_demand' : 'min_gpus');
  const resultIsDemand = resultObjective === 'throughput_demand';
  const resultIsCapacity = resultObjective === 'concurrency_capacity';
  const resultDemandRate = params?.target_request_rate ?? demandRate;
  const resultRequestLatency = params?.request_latency ?? null;
  const resultTtft = params?.ttft ?? ttft;
  const demand = result?.demand;
  const perRequestThroughput = result?.throughput.tokensPerSecondPerUser;
  const demandConcurrency = demand?.concurrencyBasis ? demand.observedConcurrency : null;
  const demandConcurrencyLabel = demandConcurrency == null
    ? 'Replay concurrency'
    : demand?.concurrencyBasis === 'engine_in_flight'
      ? 'Mean in flight at the engine'
      : 'Estimated mean requests in flight';
  const demandConcurrencySummary = demandConcurrency == null
    ? 'replay concurrency unavailable'
    : `${demandConcurrency.toFixed(1)} ${demand?.concurrencyBasis === 'engine_in_flight' ? 'in flight at the engine on average' : 'estimated in flight on average'}`;
  const [debugOpen, setDebugOpen] = React.useState(false);
  const [inputsDirty, setInputsDirty] = React.useState(false);

  // Additional constraints accordion
  const [expanded, setExpanded] = React.useState<string[]>(['perf']);

  const [islInput, setIslInput] = React.useState('2048');
  const [oslInput, setOslInput] = React.useState('128');
  const [maxSeqLenInput, setMaxSeqLenInput] = React.useState('');
  const [prefillMaxSeqLenInput, setPrefillMaxSeqLenInput] = React.useState('');
  const [decodeMaxSeqLenInput, setDecodeMaxSeqLenInput] = React.useState('');
  const [ttftInput, setTtftInput] = React.useState('1000');
  const [tpotInput, setTpotInput] = React.useState('30');
  const [concurrencyInput, setConcurrencyInput] = React.useState('1');
  const [latencyInput, setLatencyInput] = React.useState('');
  const [prefixInput, setPrefixInput] = React.useState(String(DEFAULT_WORKLOAD.prefix ?? 0));
  const [demandRateInput, setDemandRateInput] = React.useState(String(DEFAULT_DEMAND_RATE));

  const invalidISL = islInput === '' || parseInt(islInput, 10) < 1;
  const invalidOSL = oslInput === '' || parseInt(oslInput, 10) < 1;
  // A shared prefix is part of the input, so it cannot outgrow the prompt, a
  // stated context limit, or a pool limit the disaggregated request sends. The
  // service rejects these combinations; the form mirrors them so Calculate
  // cannot submit one. A remembered pool limit is ignored unless the request
  // submits it.
  const invalidPrefix =
    prefix > isl ||
    (maxSeqLen != null && prefix > maxSeqLen) ||
    (disaggregatedView && (
      (prefillMaxSeqLen != null && prefix > prefillMaxSeqLen) ||
      (decodeMaxSeqLen != null && prefix > decodeMaxSeqLen)
    ));
  const invalidTTFT = ttftInput === '' || !Number.isFinite(Number(ttftInput)) || Number(ttftInput) <= 0;
  const invalidTpot = tpotInput === '' || !Number.isFinite(Number(tpotInput)) || Number(tpotInput) <= 0;
  const invalidConcurrency = concurrencyInput === '' || parseInt(concurrencyInput, 10) < 1;
  const invalidLatency = latencyInput !== '' && (!Number.isFinite(Number(latencyInput)) || Number(latencyInput) <= 0);
  const invalidDemandRate = demandRateInput === '' || !Number.isFinite(Number(demandRateInput)) || Number(demandRateInput) <= 0;
  const validSequenceLength = (value: string) => /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value));
  const invalidMaxSeqLen = maxSeqLenInput !== '' && !validSequenceLength(maxSeqLenInput);
  const invalidPrefillMaxSeqLen = prefillMaxSeqLenInput !== '' && !validSequenceLength(prefillMaxSeqLenInput);
  const invalidDecodeMaxSeqLen = decodeMaxSeqLenInput !== '' && !validSequenceLength(decodeMaxSeqLenInput);

  // A Pareto sweep keeps only the fields buildFrontierRequest sends. It has no
  // load target, so demand rate and concurrency never block it; in SLA-free
  // mode it has no latency bound; with an end-to-end bound it drops TTFT/TPOT.
  const invalidParetoInputs = isDemand
    ? false
    : requestLatency != null
      ? invalidLatency
      : invalidTTFT || invalidTpot;

  const markInputsDirty = () => {
    if (primaryResult || isLoading || frontier.status !== 'idle') setInputsDirty(true);
  };
  const { onTestedOnlyChange, forgetPreviousSystem } = useTestedSystemRestore({
    system: gpuSystem,
    catalog: catalogGpus,
    setTestedOnly,
    restoreSystem: value => { setGpuSystem(value); markInputsDirty(); },
  });

  // Clearing a pinned mode must narrow nothing, the fabric included: a
  // remembered "None" is the aggregate-only choice being left behind, and
  // keeping it would disable Disaggregated behind a selector this state hides.
  const clearServingMode = () => {
    if (networkFabric === '') setNetworkFabric(null);
    setServingModeChoice(null);
    markInputsDirty();
  };

  // Pressing the selected mode clears it, so two buttons cover the unpinned
  // default without a third control. A pinned mode the form cannot honour
  // still clears: a choice the reader made is theirs to take back.
  const toggleServingMode = (mode: 'agg' | 'disagg') => {
    if (servingModeChoice === mode) {
      clearServingMode();
      return;
    }
    if (mode === 'disagg' && !disaggSelectable) return;
    setServingModeChoice(mode);
    markInputsDirty();
  };

  const handleSequenceLengthChange = (
    raw: string,
    setInput: (value: string) => void,
    setValue: (value: number | null) => void,
  ) => {
    const value = raw.trim();
    setInput(value);
    const n = Number(value);
    setValue(validSequenceLength(value) ? n : null);
    markInputsDirty();
  };

  const handleIslChange = (raw: string) => {
    const digits = raw.replace(/[^0-9]/g, '');
    setIslInput(digits);
    const n = parseInt(digits, 10);
    if (!isNaN(n) && n >= 1) setIsl(n);
    markInputsDirty();
  };

  const handleOslChange = (raw: string) => {
    const digits = raw.replace(/[^0-9]/g, '');
    setOslInput(digits);
    const n = parseInt(digits, 10);
    if (!isNaN(n) && n >= 1) setOsl(n);
    markInputsDirty();
  };

  const handleTtftChange = (raw: string) => {
    const cleaned = raw.replace(/[^0-9.]/g, '');
    setTtftInput(cleaned);
    const n = Number(cleaned);
    if (Number.isFinite(n) && n > 0) setTtft(n);
    markInputsDirty();
  };

  const handleTpotChange = (raw: string) => {
    const cleaned = raw.replace(/[^0-9.]/g, '');
    setTpotInput(cleaned);
    const n = Number(cleaned);
    if (Number.isFinite(n) && n > 0) setTpot(n);
    markInputsDirty();
  };

  const handleConcurrencyChange = (raw: string) => {
    const digits = raw.replace(/[^0-9]/g, '');
    setConcurrencyInput(digits);
    const n = parseInt(digits, 10);
    if (!isNaN(n) && n >= 1) setTargetConcurrency(n);
    markInputsDirty();
  };

  const handleLatencyChange = (raw: string) => {
    const cleaned = raw.replace(/[^0-9.]/g, '');
    setLatencyInput(cleaned);
    const n = Number(cleaned);
    setRequestLatency(cleaned === '' ? null : (Number.isFinite(n) && n > 0 ? n : null));
    markInputsDirty();
  };

  const handlePrefixChange = (raw: string) => {
    const digits = raw.replace(/[^0-9]/g, '');
    setPrefixInput(digits);
    const n = parseInt(digits, 10);
    setPrefix(isNaN(n) ? 0 : n);
    markInputsDirty();
  };

  const handleDemandRateChange = (raw: string) => {
    const cleaned = raw.replace(/[^0-9.]/g, '');
    setDemandRateInput(cleaned);
    const n = Number(cleaned);
    if (Number.isFinite(n) && n > 0) setDemandRate(n);
    markInputsDirty();
  };

  // Model status check + fetch HF config. Catalog models resolve server-side;
  // everything else (incl. tested models outside the catalog) needs its HF
  // config.json fetched and stored so it can be sent to AISimulators on calculate.
  React.useEffect(() => {
    const reportStatus = (status: ModelCheckStatus) => setModelCheck({ model, status });
    if (catalogLoading) { reportStatus('idle'); return; }
    setHfConfig(null);
    let cancelled = false;
    const timer = setTimeout(() => {
      if (!model.includes('/')) { reportStatus('idle'); return; }
      const isTested = validatedModelIds.includes(model);
      if (!needsHfConfig(model, MODEL_OPTIONS)) {
        reportStatus(isTested ? 'supported' : 'catalog');
        return;
      }
      reportStatus('fetching');
      fetchModelConfig(model, hfToken).then(r => {
        // Ignore a response for a model the user has since moved away from.
        if (cancelled) return;
        if (r.success && r.config) {
          setHfConfig(r.config as Record<string, unknown>);
          // Tested models keep their blue "supported" status even though we
          // fetched the config from HF; others show the neutral "fetched".
          reportStatus(isTested ? 'supported' : 'fetched');
        } else {
          // Tested models stay blue — AISimulators can still resolve them from HF
          // server-side when we send no model_config.
          reportStatus(isTested ? 'supported' : 'error');
        }
      });
    }, 500);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [model, hfToken, MODEL_OPTIONS, catalogLoading, hydrated, validatedModelIds]);

  // Fetch live pricing

  const selectedGpuIsSelectable = selectableGpus.some(gpu => gpu.systemId === gpuSystem);
  const currentGpuOption = selectableGpus.find(g => g.systemId === gpuSystem) ?? selectableGpus[0] ?? null;
  const resultSystemId = params?.system ?? gpuSystem;
  const resultGpuLabel = allCatalogGpus.find(gpu => gpu.systemId === resultSystemId)?.label
    ?? (resultSystemId || currentGpuOption?.label || 'GPU system');

  // The failure explains the request that was submitted, not whatever the form
  // holds after the user edits it. Spell the submitted values for display, and
  // resolve the GPU against the full catalog so a catalog switch cannot replace
  // its name with a raw id.
  const errorSubject = React.useMemo(() => ({
    model: params?.model_path ?? null,
    system: params?.system ? gpuSystemDisplayLabel(params.system, allCatalogGpus) : null,
    backend: params?.backend ? backendDisplayLabel(params.backend) : null,
  }), [params, allCatalogGpus]);

  React.useEffect(() => {
    if (!gpuReady || gpuOptionsLoading || (!testedOnly && selectableGpus.length === 0)) return;
    const nextSystem = selectableGpus.some(gpu => gpu.systemId === gpuSystem)
      ? gpuSystem
      : selectableGpus[0]?.systemId ?? '';
    if (nextSystem !== gpuSystem) {
      setGpuSystem(nextSystem);
      if (primaryResult || isLoading || frontier.status !== 'idle') setInputsDirty(true);
    }
  }, [gpuReady, gpuOptionsLoading, gpuSystem, selectableGpus, testedOnly, primaryResult, isLoading, frontier.status]);

  const restoreLinkedSystem = React.useEffectEvent((pending: string) => {
    if (gpuSystem === pending) return;
    setGpuSystem(pending);
    markInputsDirty();
  });

  // Accepting a shared simulator narrows the catalog, and the effect above
  // replaces a system that simulator does not offer. Put the linked system back
  // once it is selectable; declare this after the replacement so it wins.
  React.useEffect(() => {
    const pending = pendingLinkedSystem.current;
    if (!pending || gpuOptionsLoading) return;
    if (!selectableGpus.some(option => option.systemId === pending)) return;
    pendingLinkedSystem.current = null;
    restoreLinkedSystem(pending);
  }, [gpuOptionsLoading, selectableGpus]);

  const classifierInput = React.useMemo<CanonicalClassifierInput | null>(() => {
    if (!result || !params) return null;
    const phase = (value: PhaseConfig | null): ClassifierPhaseInput | null => value ? {
      tp_size: value.tensorParallelSize,
      pp_size: value.pipelineParallelSize,
      dp_size: value.dataParallelSize,
      cp_size: value.contextParallelSize,
      moe_tp_size: value.moeTensorParallelSize,
      moe_ep_size: value.moeExpertParallelSize,
      workers: value.workers,
      batch_size: value.batchSize,
    } : null;
    return {
      effective: {
        model_id: params.model_path,
        system_id: params.system,
        backend: params.backend ?? inferenceBackend,
        backend_version: params.backend_version ?? result.engineVersion ?? null,
        isl: params.isl,
        osl: params.osl,
        max_seq_len: params.max_seq_len ?? null,
        prefill_max_seq_len: params.prefill_max_seq_len ?? null,
        decode_max_seq_len: params.decode_max_seq_len ?? null,
        concurrency: result.performance.concurrency,
        tp_size: result.recommendation.tensorParallelSize,
        pp_size: result.recommendation.pipelineParallelSize,
        dp_size: result.recommendation.dataParallelSize,
        cp_size: result.recommendation.contextParallelSize,
        moe_tp_size: result.recommendation.moeTensorParallelSize,
        moe_ep_size: result.recommendation.moeExpertParallelSize,
        shared_prefix_tokens: params.prefix ?? 0,
        prefix_caching_enabled: (params.prefix ?? 0) > 0 ? true : null,
        weight_precision: null,
        kv_cache_precision: null,
        moe_quant_mode: null,
        gpu_memory_utilization: null,
        max_num_seqs: null,
        chunked_prefill_enabled: null,
        serving_mode: result.mode,
        replicas: result.recommendation.replicasNeeded,
        prefill: phase(result.phases.prefill),
        decode: phase(result.phases.decode),
        encode: phase(result.phases.encode),
      },
      request: {
        request_kind: 'recommend',
        target_request_rate: params.target_request_rate ?? null,
        target_concurrency: params.target_concurrency ?? null,
        target_latency_ms: params.request_latency ?? null,
        target_ttft_ms: params.ttft ?? null,
        target_tpot_ms: params.tpot ?? null,
        database_mode: null,
        top_n: null,
      },
      model_config: params.model_config ?? null,
    };
  }, [inferenceBackend, params, result]);
  const { prediction: classifierPrediction, isLoading: classifierLoading } = useTestedClassifier(classifierInput);

  // Selection follows the actual value, so clicking a preset, typing matching
  // lengths, or opening a shared view all light the same chip. Keeping the
  // choice in its own state let a link restore the lengths while the chip went
  // on claiming "Default". A cleared field keeps its last accepted number, so
  // invalid input must select nothing.
  const activePreset = invalidISL || invalidOSL
    ? ''
    : (matchWorkloadPreset(
        workloadPresetOptions(getAppConfig().workloadPresets),
        isl,
        osl,
        prefix,
      )?.key ?? '');
  // Selection follows the actual value, so typing a matching concurrency
  // selects the preset and changing it deselects without extra state.
  const activeConcurrencyPreset = matchConcurrencyPresetKey(getAppConfig().concurrencyPresets, concurrencyInput);

  const applyPreset = (p: Pick<WorkloadPreset, 'key' | 'isl' | 'osl' | 'prefix'>) => {
    reset();
    setIsl(p.isl); setIslInput(String(p.isl));
    setOsl(p.osl); setOslInput(String(p.osl));
    const presetPrefix = p.prefix ?? 0;
    setPrefix(presetPrefix); setPrefixInput(String(presetPrefix));
    setInputsDirty(false);
    setExpanded(prev => prev.includes('customize') ? prev : [...prev, 'customize']);
  };

  const resetToDefaults = () => {
    applyPreset(DEFAULT_WORKLOAD);
    setRequestLatency(null); setLatencyInput('');
    setMaxSeqLen(null); setMaxSeqLenInput('');
    setPrefillMaxSeqLen(null); setPrefillMaxSeqLenInput('');
    setDecodeMaxSeqLen(null); setDecodeMaxSeqLenInput('');
  };

  const applyConcurrencyPreset = (p: ConcurrencyPreset) => {
    setTargetConcurrency(p.concurrency); setConcurrencyInput(String(p.concurrency));
    markInputsDirty();
  };

  // One row per link field: how this view exports it and how an incoming link
  // applies it. The table is total over the fields this page owns, so a new
  // contract field fails to compile until it is bound on both sides.
  const linkFields = defineAccessors(recommendLink, {
    model: {
      read: () => model || undefined,
      write: (value) => {
        setModel(value);
        // The link changed the form, not this reader's saved default.
        modelTouched.current = false;
      },
    },
    system: { read: () => gpuSystem || undefined, write: setGpuSystem },
    testedOnly: { read: () => testedOnly ? 'on' : undefined, write: value => setTestedOnly(value === 'on') },
    goal: { read: () => goal, write: setGoal },
    isl: {
      read: () => isl,
      write: (value) => { setIsl(value); setIslInput(String(value)); },
    },
    osl: {
      read: () => osl,
      write: (value) => { setOsl(value); setOslInput(String(value)); },
    },
    // Latency and capacity sizing both submit a target concurrency, so it
    // belongs in every non-demand link; omitting it restored concurrency 1 on
    // a fresh page.
    concurrency: {
      read: () => (isDemand ? undefined : targetConcurrency),
      write: (value) => { setTargetConcurrency(value); setConcurrencyInput(String(value)); },
    },
    ttft: {
      read: () => (goal === 'latency' && requestLatency === null ? ttft : undefined),
      write: (value) => { setTtft(value); setTtftInput(String(value)); },
    },
    tpot: {
      read: () => (goal === 'latency' && requestLatency === null ? tpot : undefined),
      write: (value) => { setTpot(value); setTpotInput(String(value)); },
    },
    e2eLatency: {
      read: () => (goal === 'latency' && requestLatency !== null ? requestLatency : undefined),
      write: (value) => { setRequestLatency(value); setLatencyInput(String(value)); },
    },
    demandRate: {
      read: () => (goal === 'demand' ? demandRate : undefined),
      write: (value) => { setDemandRate(value); setDemandRateInput(String(value)); },
    },
    prefix: {
      read: () => prefix,
      write: (value) => { setPrefix(value); setPrefixInput(String(value)); },
    },
    maxSeqLen: {
      read: () => maxSeqLen ?? undefined,
      write: (value) => { setMaxSeqLen(value); setMaxSeqLenInput(String(value)); },
    },
    servingMode: {
      // A pinned mode is part of the shared contract; an unpinned one is the
      // default, so the link carries nothing and the recipient's own choice
      // stands rather than inheriting a mode nobody picked.
      read: () => servingMode ?? undefined,
      // A link names the topology the author was viewing, so applying it is an
      // explicit choice even while the current simulator cannot honour it.
      write: (value) => setServingModeChoice(value),
    },
    prefillMaxSeqLen: {
      read: () => (disaggregatedView ? prefillMaxSeqLen ?? undefined : undefined),
      write: (value, values) => {
        setPrefillMaxSeqLen(value);
        setPrefillMaxSeqLenInput(String(value));
        // Pool lengths only exist in a prefill/decode mode, so a link written
        // before the mode field described one. A link that names the mode has
        // already been applied and must keep its own choice.
        if (values.servingMode == null) setServingModeChoice('disagg');
      },
    },
    decodeMaxSeqLen: {
      read: () => (disaggregatedView ? decodeMaxSeqLen ?? undefined : undefined),
      write: (value, values) => {
        setDecodeMaxSeqLen(value);
        setDecodeMaxSeqLenInput(String(value));
        if (values.servingMode == null) setServingModeChoice('disagg');
      },
    },
    // The field has three meanings and the link must carry the one the page
    // submits: omitted for a goal or backend that makes no topology claim, the
    // name for a P/D search, and sentinel-encoded "none" for an explicit
    // aggregate-only request. Reading the raw selection instead would export a
    // remembered fabric name for a request that sends null.
    fabric: {
      read: () => {
        const submitted = resolveSearchFabric(
          fabricRequired,
          goal,
          disaggSupported,
          fabricSelectionInput,
          servingMode,
        );
        if (submitted === undefined) return undefined;
        return submitted === null || submitted === '' ? FABRIC_NONE : submitted;
      },
      write: (value, values) => {
        setNetworkFabric(value === FABRIC_NONE ? '' : value);
        // A named fabric is the topology a pre-mode latency link described, and
        // "None" was that link's aggregate-only request. Demand's fabric
        // control *is* its topology choice, so a demand link must not pin a
        // serving mode. Read the goal from the link itself: this write runs
        // once, before the goal it applies is visible to the render closure.
        // Demand is the link default, so an omitted goal is a demand link.
        const linkGoal = values.goal ?? RECOMMEND_LINK_DEFAULTS.goal;
        if (linkGoal !== 'demand' && values.servingMode == null) {
          setServingModeChoice(value === FABRIC_NONE ? 'agg' : 'disagg');
        }
      },
    },
  });

  // A shared view applies after settings, the catalog, and the starting model
  // have settled. URL values change this form only; nothing is persisted, and
  // opening a link never submits a request. The provenance trio is applied for
  // the session by `useLinkProvenance` instead of by this form.
  const shared = useSharedView(recommendLink, {
    fields: linkFields,
    ready: hydrated && gpuReady && settingsDefaultsApplied && !catalogLoading,
    defaults: RECOMMEND_LINK_DEFAULTS,
    // A link that predates the system-prompt default described a cold request.
    absent: { prefix: 0, testedOnly: 'off' },
    provenance: {
      simulator: simulator || undefined,
      backend: inferenceBackend,
      backendVersion: backendVersion || undefined,
    },
    // A retained result no longer matches the form the link just described.
    onApplied: () => {
      forgetPreviousSystem();
      // A new link supersedes any system still waiting on an accepted
      // simulator; carrying it over would rewrite a different view.
      pendingLinkedSystem.current = null;
      markInputsDirty();
    },
  });
  const linkWarnings = shared.warnings;

  // A link generated with another simulator is never switched silently: this
  // page shows the shared values and offers the switch. A matching simulator
  // applies the shared backend and version to this view only.
  const { sharedSimulator, acceptSharedSimulator } = useLinkProvenance(
    () => shared.parsed?.values ?? null,
    hydrated && gpuReady && settingsDefaultsApplied && !catalogLoading,
  );

  const useSharedSimulator = () => {
    forgetPreviousSystem();
    // The catalog narrows to the shared simulator on the next render, which
    // replaces a system that simulator does not offer. Keep the linked system
    // to re-apply once it is selectable again, and mark any visible output
    // stale because a different simulator will produce the next result.
    pendingLinkedSystem.current = shared.parsed?.values?.system ?? null;
    markInputsDirty();
    acceptSharedSimulator();
  };

  // The recommend provider keeps the submitted request and its result across
  // navigation, but this page's form starts from scratch. Compare each restored
  // or newly submitted request with the visible form so a stale result is never
  // presented as matching the inputs that produced it.
  const checkedSubmittedParams = React.useRef<typeof params>(null);
  const hasDisplayedResult = primaryResult != null || runMode === 'pareto';
  // The view the collapsed summary reports: what the visible result was served
  // in, or the view the next run pins once the form has moved on. Neither,
  // while the page leaves the choice to the service.
  const reportedServingMode: 'agg' | 'disagg' | null =
    !inputsDirty && hasDisplayedResult && result ? result.mode : null;
  const statedServingMode: 'agg' | 'disagg' | null = reportedServingMode ?? servingModeChoice;
  // A pinned mode the service did not return is worth saying out loud: the
  // request asked for one deployment and the answer named another.
  const pinnedViewServedDifferently = reportedServingMode != null
    && servingModeChoice != null
    && reportedServingMode !== servingModeChoice;
  React.useEffect(() => {
    if (!hydrated || !settingsDefaultsApplied || catalogLoading || !params || !hasDisplayedResult) return;
    if (checkedSubmittedParams.current === params) return;
    checkedSubmittedParams.current = params;
    const currentObjective = isCapacity
      ? 'concurrency_capacity'
      : isDemand
        ? 'throughput_demand'
        : 'min_gpus';
    const matches = submittedInputsMatch(params, {
      model,
      system: gpuSystem,
      isl,
      osl,
      objective: currentObjective,
      ttft,
      tpot,
      targetConcurrency,
      demandRate,
      requestLatency,
      prefix,
      maxSeqLen,
      prefillMaxSeqLen: disaggregatedView ? prefillMaxSeqLen : null,
      decodeMaxSeqLen: disaggregatedView ? decodeMaxSeqLen : null,
      effectiveFabric: resolveSearchFabric(
        fabricRequired,
        goal,
        disaggSupported,
        fabricSelectionInput,
        servingMode,
      ),
      servingMode,
    });
    if (!matches) setInputsDirty(true);
  }, [hydrated, settingsDefaultsApplied, catalogLoading, params, hasDisplayedResult, model, gpuSystem, isl, osl, ttft, tpot, targetConcurrency, demandRate, prefix, maxSeqLen, prefillMaxSeqLen, decodeMaxSeqLen, servingMode, disaggregatedView, requestLatency, isCapacity, isDemand, goal, fabricRequired, disaggSupported, fabricSelectionInput]);

  const sizingObjective: RecommendObjective = isCapacity
    ? 'concurrency_capacity'
    : isDemand
      ? 'throughput_demand'
      : 'min_gpus';

  // One builder for both buttons: a Pareto sweep is the same request minus the
  // mode. Both read the same fabric, so the control, the sweep, and the copied
  // link describe one topology. Building them separately let the paths drift.
  const buildRecommendParams = ({ pareto = false }: { pareto?: boolean } = {}): RecommendParams => {
    const fabric = resolveSearchFabric(
      fabricRequired,
      goal,
      disaggSupported,
      fabricSelectionInput,
      servingMode,
    );
    return {
      model_path: model,
      system: gpuSystem,
      isl,
      osl,
      sla_mode: noLatencySlaGoal ? 'none' : 'enforce',
      objective: sizingObjective,
      ...(isCapacity
        ? { target_concurrency: targetConcurrency }
        : isDemand
          ? { target_request_rate: demandRate }
          : {
              target_concurrency: targetConcurrency,
              // An end-to-end bound replaces the decomposed TTFT/TPOT bounds; the
              // request schema rejects sending both shapes at once.
              ...(requestLatency != null
                ? { request_latency: requestLatency }
                : { ttft, tpot }),
            }),
      prefix,
      ...(maxSeqLen != null ? { max_seq_len: maxSeqLen } : {}),
      ...(disaggregatedView && prefillMaxSeqLen != null ? { prefill_max_seq_len: prefillMaxSeqLen } : {}),
      ...(disaggregatedView && decodeMaxSeqLen != null ? { decode_max_seq_len: decodeMaxSeqLen } : {}),
      backend: inferenceBackend,
      ...(backendVersion ? { backend_version: backendVersion } : {}),
      // Send the HF config for models AISimulators can't resolve from its catalog.
      ...(needsHfConfig(model, MODEL_OPTIONS) && hfConfig ? { model_config: hfConfig } : {}),
      simulator,
      // The simulator reports whether it answers one bounded search or streams
      // GPU windows. This is a proxy hint and is never forwarded upstream.
      search_strategy: support?.recommendSearch ?? 'windowed',
      // Omitted for an aggregate-only goal and for a backend that models no
      // fabric; null asks for aggregate candidates only; a name is the topology
      // the search should model.
      ...(fabric === undefined ? {} : { fabric }),
      // The selected serving mode, for a goal that can act on it. Demand
      // chooses a topology through the fabric instead, and capacity reports the
      // deployments it sized, so a mode here would state a narrowing the
      // response does not honour. A sweep rejects the field, so it omits the
      // mode and reports the deployments it covered. An unpinned view sends
      // nothing, leaving the deployment to the service.
      ...(pareto || noLatencySlaGoal || servingMode == null ? {} : { mode: servingMode }),
    };
  };

  const handleCalculate = () => {
    setInputsDirty(false);
    startSizing(buildRecommendParams());
  };

  const paretoBlockedReason = paretoDisabledReason
    ?? (isLoading ? 'Wait for the current calculation to finish.' : null)
    ?? (gpuOptionsLoading ? 'Wait for the GPU catalog to load.' : null)
    ?? (!selectedGpuIsSelectable ? 'Choose an available GPU system to run a Pareto sweep.' : null)
    ?? (simulatorUnavailable || modelUnsupported || !model.includes('/') || invalidISL || invalidOSL ||
      invalidPrefix || invalidMaxSeqLen || (disaggregatedView && (invalidPrefillMaxSeqLen || invalidDecodeMaxSeqLen)) ||
      invalidParetoInputs ? 'Review the sizing inputs before running a Pareto sweep.' : null);

  const handlePareto = () => {
    if (paretoBlockedReason) return;
    setInputsDirty(false);
    // A sweep rejects the mode field, so it reads only the fabric the selected
    // view submits; the response reports which deployments the search covered.
    startPareto(buildRecommendParams({ pareto: true }));
  };

  // Local memory analysis using the same engine as Quick Estimate
  // Animated values
  const gpuCount = useCountUp(result?.recommendation.gpusNeeded ?? 0);
  const ttftMs = useCountUp(result?.performance.ttftLatencyMs ?? 0, 750, 0);
  const e2eLatencyMs = useCountUp(result?.performance.requestLatencyMs ?? 0, 750, 0);
  const tpsVal = useCountUp(result?.throughput.tokensPerSecond ?? 0, 750, 0);
  const memVal = useCountUp(result?.memory.value ?? 0, 750, 1);
  // `performance.concurrency` falls back to 0 when the simulator measured
  // none; the response's concurrency block keeps "not measured" distinct.
  const measuredConcurrency = result
    ? (result.concurrencyTarget ? result.concurrencyTarget.achieved : result.performance.concurrency)
    : null;
  const concurrencySummary = resultIsDemand
    ? demandConcurrencySummary
    : measuredConcurrency != null ? `${measuredConcurrency} concurrent users` : 'concurrency not measured';

  // Cost is for the whole deployment: whole replicas billed as whole rented
  // instances or bought as whole servers, from the same offers Hybrid savings uses.
  const costingAvailable = costingsEnabled && capabilities.costings.available;
  const pricer = useDeploymentPricer(costingAvailable);
  const costShape = result
    ? {
      systemId: resultSystemId,
      gpusPerReplica: result.recommendation.gpusPerReplica,
      replicas: result.recommendation.replicasNeeded,
    }
    : null;
  const costTdp = allCatalogGpus.find(option => option.systemId === resultSystemId)?.tdpWatts ?? null;
  const deploymentCost = costShape ? pricer.price(costShape, costTdp) : null;
  const costTiles = deploymentCost ? describeDeploymentCost(deploymentCost) : null;
  const demandOutputTokPerSecond = isDemand ? demandRate * osl : 0;
  // Capacity reserves the peak context a resident sequence can reach. Prefix
  // caching does not shrink that, so it is not subtracted.
  const capacityContextTokens = maxSeqLen ?? isl + osl;

  const sweepCandidateRows = frontier.status === 'ready' ? frontier.candidates : [];
  const gate = { isLoading, inputsDirty, params };
  const saveBlockedReason = actionGateBlockedReason(gate, 'save');
  const deployBlockedReason = actionGateBlockedReason(gate, 'deploy');

  // Save and deploy describe the same configuration, so both follow the
  // frontier table's selection. A projected row saves the sizing result; a row
  // the sweep measured saves that candidate.
  const save = resolveSaveTarget({
    runMode,
    isLoading,
    inputsDirty,
    params,
    result,
    candidates: sweepCandidateRows,
    selectedCandidateId,
  });

  // A deployment is rendered from evaluated limits. A sweep has no single
  // result, so the header follows the selected frontier row and names it; a
  // plain sizing answer renders its own result.
  const deploy = resolveDeployTarget({
    runMode,
    isLoading,
    inputsDirty,
    params,
    result,
    candidates: sweepCandidateRows,
    selectedCandidateId,
  });

  /**
   * The link for the run being saved.
   *
   * The link normally reads simulator, backend, and topology from the current
   * settings. Those can move after a run without touching the form, so every
   * saved link names the values that produced the snapshot. A sweep resolves
   * the deployment itself and reports no mode, so a saved sweep link drops the
   * form's mode pin together with the fabric and pool lengths that only exist
   * for a pinned disaggregated view; otherwise replaying it would show a
   * topology the run never reported.
   */
  const savedRunLink = (
    simulatorName: string | null | undefined,
    backendName?: string | null,
  ): string => {
    // The submitted backend is a string; a link only names a backend its
    // contract knows. An unrecognized one leaves the field out rather than
    // claiming the current setting produced this run.
    const runBackend = recommendLink.fields.backend.safeParse(
      backendName ?? params?.backend ?? inferenceBackend,
    );
    const pinnedMode = params?.mode != null;
    return shared.build({
      simulator: simulatorName || undefined,
      backend: runBackend.success ? runBackend.data : undefined,
      backendVersion: params?.backend_version ?? undefined,
      ...(pinnedMode
        ? {}
        : {
            servingMode: undefined,
            fabric: undefined,
            prefillMaxSeqLen: undefined,
            decodeMaxSeqLen: undefined,
          }),
    });
  };

  const systemTdp = (systemId: string) => allCatalogGpus.find(option => option.systemId === systemId)?.tdpWatts ?? null;

  const buildResultEntry = (): ComparisonEntry | null => {
    if (result == null || params == null || isLoading || inputsDirty) return null;
    const systemOption = selectableGpus.find(option => option.systemId === params.system);
    return buildRecommendEntry({
      link: savedRunLink(result.simulator),
      model: params.model_path,
      system: params.system,
      systemLabel: systemOption?.label ?? params.system,
      backend: params.backend ?? inferenceBackend,
      backendVersion: params.backend_version ?? null,
      goal: sizingGoalFrom(params),
      costing: pricer.costing({
        systemId: params.system,
        gpusPerReplica: result.recommendation.gpusPerReplica,
        replicas: result.recommendation.replicasNeeded,
      }, systemTdp(params.system)),
      result,
      modelInfo: result.modelInfo ?? null,
      deploymentModelConfigData: params.model_config ?? null,
    });
  };

  const buildCandidateSnapshot = (candidate: Candidate): ComparisonEntry | null => {
    if (params == null || isLoading || inputsDirty) return null;
    if (candidateSaveBlock(candidate) != null) return null;
    const gpus = candidate.used_gpus;
    if (gpus == null) return null;
    const systemOption = selectableGpus.find(option => option.systemId === params.system);
    const runBackend = candidate.engine?.backend ?? params.backend ?? inferenceBackend;
    return buildCandidateEntry({
      link: savedRunLink(candidate.simulator, runBackend),
      model: params.model_path,
      system: params.system,
      systemLabel: systemOption?.label ?? params.system,
      backend: runBackend,
      backendVersion: params.backend_version ?? null,
      workload: { isl: params.isl, osl: params.osl },
      gpus,
      costing: pricer.costing(candidateDeploymentShape(candidate, params.system, gpus), systemTdp(params.system)),
      candidate,
      modelInfo: frontier.status === 'ready' ? frontier.modelInfo ?? null : null,
      deploymentModelConfigData: params.model_config ?? null,
    });
  };

  /** One builder per row, used by both the table control and the header. */
  const buildEntryFor = (candidate: Candidate): ComparisonEntry | null =>
    isSizingProjection(candidate) ? buildResultEntry() : buildCandidateSnapshot(candidate);

  const buildSavedEntry = (): ComparisonEntry | null => {
    if (save.kind === 'candidate' && save.candidate != null) return buildCandidateSnapshot(save.candidate);
    if (save.kind === 'result') return buildResultEntry();
    return null;
  };

  return (
    <div className={styles.page}>
      {/* ─── Header ─── */}
      <PageActions>
        <SaveToComparisonButton
          buildEntry={buildSavedEntry}
          disabledReason={save.disabledReason}
          accessibleName={save.accessibleName ?? undefined}
        />
        {canDeploy
          ? <ClusterDeployButton
            engine={deploy.target?.engine ?? null}
            system={deploy.target?.system ?? ''}
            isl={deploy.target?.isl ?? 0}
            osl={deploy.target?.osl ?? 0}
            concurrency={deploy.target?.concurrency ?? null}
            disabledReason={deploy.disabledReason}
            modelConfigData={deploy.target?.modelConfigData ?? null}
            accessibleName={deploy.target?.accessibleName ?? undefined}
          />
          : deployEnabled && <DownloadManifestButton
            engine={deploy.target?.engine ?? null}
            system={deploy.target?.system ?? ''}
            isl={deploy.target?.isl ?? 0}
            osl={deploy.target?.osl ?? 0}
            concurrency={deploy.target?.concurrency ?? null}
            modelConfigData={deploy.target?.modelConfigData ?? null}
            disabledReason={deploy.disabledReason}
            accessibleName={deploy.target?.accessibleName ?? undefined}
          />
        }
        <CopyLinkButton getUrl={shared.build} />
        <TourButton />
      </PageActions>
      <div className={styles.header}>
        <h1 className="gc-page-title">Recommend sizing</h1>
        <p className={styles.subtitle}>
          Start with just a model name — we fill the rest, then let you tune every assumption.
        </p>
      </div>

      {linkWarnings.length > 0 && <WarningPanel warnings={linkWarnings} />}

      {sharedSimulator && (
        <SharedViewProvenance
          sharedSimulator={sharedSimulator}
          currentSimulator={simulator}
          simulators={simulators}
          onUseShared={useSharedSimulator}
        />
      )}

      {/* ─── Input card ─── */}
      <div className={`${styles.card} ${styles.inputCard}`} data-tour="model">
        {/* Model + GPU row */}
        <div className={styles.inputGrid}>
          <div>
            <ComboBox
              id="adv-model"
              value={model}
              onChange={(value, source) => { modelTouched.current = source === 'user'; setModel(value); markInputsDirty(); }}
              items={modelItems}
              placeholder="e.g. meta-llama/Llama-3.1-70B-Instruct"
              allowCustom
              supportedModels={testedModelsAvailable || testedOnly ? validatedModelIds : undefined}
              testedOnly={testedOnly}
              onTestedOnlyChange={onTestedOnlyChange}
              hfToken={hfToken}
            />
          </div>

          <GpuSystemInput
            id="adv-gpu"
            value={gpuSystem}
            onChange={value => {
              pendingLinkedSystem.current = null;
              forgetPreviousSystem();
              setGpuSystem(value);
              markInputsDirty();
              if (value) setDefaultSystem(value);
            }}
            gpuOptions={selectableGpus}
            testedSystemIds={[...validatedSystemsForModel]}
            preferredSystemIds={[...testedSystemsForModel]}
            emptyLabel={testedGpuEmpty ? 'No tested GPU systems for this model.' : undefined}
          />
        </div>
        {testedGpuEmpty && <TestedGpuEmptyState registryAvailable={testedModelsAvailable} />}

        {simulatorUnavailable && (
          <div style={{ marginTop: 12, fontSize: 13, color: 'var(--gc-danger)' }}>
            The capabilities for <strong>{support ? support.label : 'the selected simulator'}</strong> could not be read,
            so it cannot size workloads. Choose another simulator in Settings.
          </div>
        )}

        {modelUnsupported && (
          <div style={{ marginTop: 12, fontSize: 13, color: 'var(--gc-danger)' }}>
            <strong>{model}</strong> is not in the {support ? support.label : 'selected simulator'} model catalog,
            which lists every model that simulator can price. Choose a catalog model or switch simulators in Settings.
          </div>
        )}

        {fabricChoiceAvailable && (
          <div style={{ marginTop: 14, maxWidth: 360 }}>
            {isDemand ? (
              <>
                <div className={styles.fieldLabel}>
                  <label htmlFor="recommend-network-fabric">Inter-node fabric</label>
                  <FieldHelp
                    label="Inter-node fabric"
                    body={
                      <>
                        The interconnect used between disaggregated prefill and decode pools; it sets the
                        bandwidth and latency for moving KV cache. Simulator default uses{' '}
                        {defaultNetworkFabric || 'the fabric named by the simulator'}. None keeps the search
                        aggregated only. A named fabric searches aggregated and disaggregated candidates over
                        that fabric.
                      </>
                    }
                  />
                </div>
                <FormSelect
                  id="recommend-network-fabric"
                  // The control carries the request's three meanings directly:
                  // untouched omits the field, "None" sends null, a name sends
                  // that fabric. It never writes the serving-mode choice.
                  value={
                    networkFabric === null
                      ? FABRIC_SIMULATOR_DEFAULT
                      : networkFabric === ''
                        ? FABRIC_NONE
                        : networkFabric
                  }
                  isDisabled={availableNetworks.length === 0}
                  onChange={(_, value) => {
                    setNetworkFabric(
                      value === FABRIC_SIMULATOR_DEFAULT
                        ? null
                        : value === FABRIC_NONE
                          ? ''
                          : value,
                    );
                    markInputsDirty();
                  }}
                >
                  <FormSelectOption
                    value={FABRIC_SIMULATOR_DEFAULT}
                    label={`Simulator default${defaultNetworkFabric ? ` (${defaultNetworkFabric})` : ''}`}
                  />
                  <FormSelectOption value={FABRIC_NONE} label="None (aggregate candidates only)" />
                  {availableNetworks.map(network => (
                    <FormSelectOption key={network} value={network} label={network} />
                  ))}
                </FormSelect>
              </>
            ) : servingMode == null ? (
              // An unpinned mode sends no fabric, so naming one here would
              // decide the deployment the page just left to the service.
              <div style={{ fontSize: 13, color: 'var(--gc-text-2)' }}>
                The service chooses the fabric.
              </div>
            ) : (
              <>
                <div className={styles.fieldLabel}>
                  <label htmlFor="recommend-network-fabric">Inter-node fabric</label>
                  <FieldHelp
                    label="Inter-node fabric"
                    body={
                      disaggregatedView
                        ? `The interconnect used between prefill and decode pools. ${defaultNetworkFabric || 'The simulator default'} is the default fabric; choosing another searches aggregated and P/D candidates over that fabric, while None keeps the search aggregated.`
                        : 'No fabric is sent; the search is aggregated only.'
                    }
                  />
                </div>
                <FormSelect
                  id="recommend-network-fabric"
                  // Show what the request will submit. An aggregated mode sends an
                  // explicit null even when a fabric name is still remembered, so
                  // displaying the remembered name would claim a topology the
                  // request does not use.
                  value={disaggregatedView ? selectedNetworkFabric : ''}
                  isDisabled={availableNetworks.length === 0}
                  onChange={(_, value) => {
                    setNetworkFabric(value);
                    // A named fabric is a prefill/decode topology; "None" is the
                    // aggregate-only request. Record the explicit choice so a later
                    // capability change does not silently reverse it.
                    setServingModeChoice(value === '' ? 'agg' : 'disagg');
                    markInputsDirty();
                  }}
                >
                  <FormSelectOption value="" label="None (aggregate candidates only)" />
                  {availableNetworks.map(network => (
                    <FormSelectOption key={network} value={network} label={network} />
                  ))}
                </FormSelect>
              </>
            )}
          </div>
        )}

        {/* Pareto runs the sizing recommendation and the sweep together. */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 12, marginTop: 16 }} data-tour="calculate">
          <Button
            variant="secondary"
            onClick={handlePareto}
            isDisabled={paretoBlockedReason != null}
          >
            {isLoading && runMode === 'pareto' ? 'Running Pareto...' : 'Pareto frontier'}
          </Button>
          <Button
            variant="primary"
            onClick={handleCalculate}
            isDisabled={isLoading || simulatorUnavailable || !selectedGpuIsSelectable || modelUnsupported || !model.includes('/') || invalidISL || invalidOSL || invalidPrefix || invalidMaxSeqLen || (disaggregatedView && (invalidPrefillMaxSeqLen || invalidDecodeMaxSeqLen)) || gpuOptionsLoading || (isDemand ? invalidDemandRate : isCapacity ? invalidConcurrency : (invalidTTFT || invalidTpot || invalidConcurrency || invalidLatency))}
          >
            {isLoading && runMode === 'sizing' ? 'Calculating...' : 'Calculate'}
          </Button>
        </div>
        {invalidPrefix && (
          <div style={{ fontSize: 13, color: 'var(--gc-danger)', marginTop: 6, textAlign: 'right' }}>
            Shared prefix cannot exceed the input length or context limit.
          </div>
        )}
        {settingsDefaultsApplied && !catalogLoading && paretoDisabledReason && (
          <div style={{ fontSize: 13, color: 'var(--gc-text-2)', marginTop: 6, textAlign: 'right' }}>
            {paretoDisabledReason}
          </div>
        )}
      </div>

      {inputsDirty && (
        <WarningPanel
          warnings={[
            runMode === 'pareto'
              ? 'Inputs have changed since the last Pareto sweep. Click Pareto frontier to update the results.'
              : 'Inputs have changed since the last submitted calculation. Click Calculate to update results.',
          ]}
        />
      )}

      {hydrated && (
        <div data-tour="workload-presets" style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '12px' }}>
          <span style={{ fontSize: '12px', fontWeight: 600, fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--gc-text-2)', whiteSpace: 'nowrap' }}>Workload:</span>
          <Button className="gc-preset-button" variant={activePreset === DEFAULT_WORKLOAD.key ? 'secondary' : 'tertiary'} size="sm" aria-pressed={activePreset === DEFAULT_WORKLOAD.key} onClick={resetToDefaults}>Default</Button>
          {getAppConfig().workloadPresets.map(p => (
            <Button key={p.key} className="gc-preset-button" variant={activePreset === p.key ? 'secondary' : 'tertiary'} size="sm" aria-pressed={activePreset === p.key} onClick={() => applyPreset(p)}>
              {p.label}
            </Button>
          ))}
        </div>
      )}

      {/* ---------- concurrency presets ---------- */}
      {!isDemand && hydrated && getAppConfig().concurrencyPresets.length > 0 && (
        <div data-tour="concurrency-presets" style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '12px' }}>
          <span style={{ fontSize: '12px', fontWeight: 600, fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--gc-text-2)', whiteSpace: 'nowrap' }}>Concurrency:</span>
          {getAppConfig().concurrencyPresets.map(p => (
            <Button key={p.key} className="gc-preset-button" variant={activeConcurrencyPreset === p.key ? 'secondary' : 'tertiary'} size="sm" aria-pressed={activeConcurrencyPreset === p.key} onClick={() => applyConcurrencyPreset(p)}>
              {p.label}
            </Button>
          ))}
        </div>
      )}

      {/* ---------- sizing goal ---------- */}
      <div className={styles.goalRow} data-tour="goal">
        <span className={styles.goalLabel}>Sizing goal:</span>
        <ToggleGroup aria-label="Sizing goal">
          <ToggleGroupItem
            text="Latency SLO"
            isSelected={goal === 'latency'}
            onChange={() => {
              if (goal !== 'latency') { reset(); setGoal('latency'); }
            }}
          />
          <ToggleGroupItem
            text="Throughput demand"
            isSelected={goal === 'demand'}
            onChange={() => {
              if (goal !== 'demand') { reset(); setGoal('demand'); }
            }}
          />
          {capacitySupported && (
            <ToggleGroupItem
              text="Concurrency capacity"
              isSelected={goal === 'capacity'}
              onChange={() => {
                if (goal !== 'capacity') { reset(); setGoal('capacity'); }
              }}
            />
          )}
        </ToggleGroup>
        <span className={styles.goalHint}>
          {isCapacity
            ? 'Find the fewest GPUs whose weights and KV cache hold a number of concurrent sequences. Latency and throughput are reported, not gated.'
            : isDemand
              ? 'Find the fewest GPUs that sustain an arrival rate. No latency target is applied.'
              : 'Find the fewest GPUs that meet TTFT/TPOT (or end-to-end) latency targets.'}
        </span>
      </div>

      <InfoStrip data-tour="targets">
        {isCapacity ? (
          <>
            Based on your configuration — ISL: {isl}, OSL: {osl}, {targetConcurrency} concurrent {targetConcurrency === 1 ? 'sequence' : 'sequences'} at {capacityContextTokens.toLocaleString()} tokens each, no latency target.
          </>
        ) : isDemand ? (
          <>
            Based on your configuration — ISL: {isl}, OSL: {osl}, Demand: {demandRate} req/s
            {' '}(≈ {Math.round(demandOutputTokPerSecond).toLocaleString()} output tok/s at OSL {osl}), no latency target.
          </>
        ) : requestLatency != null ? (
          <>
            Based on your configuration — ISL: {isl}, OSL: {osl}, E2E target: {formatLatencyBound(requestLatency)}s
            {prefix > 0 ? `, prefix ${prefix.toLocaleString()} tokens` : ''}, {targetConcurrency} concurrent {targetConcurrency === 1 ? 'user' : 'users'}.
          </>
        ) : (
          <>
            Based on your configuration — ISL: {isl}, OSL: {osl}, Maximum TTFT: {formatLatencyBound(ttft)}s
            {prefix > 0 ? `, prefix ${prefix.toLocaleString()} tokens` : ''}, Maximum TPOT: {tpot} ms, {targetConcurrency} concurrent {targetConcurrency === 1 ? 'user' : 'users'}.
          </>
        )}
        {!noLatencySlaGoal && (
          <>
            {' '}Serving mode: {describeServingMode(statedServingMode)}.
          </>
        )}
        {' '}<InfoStripAction onClick={() => setExpanded(expanded.includes('customize') ? expanded.filter(e => e !== 'customize') : [...expanded, 'customize'])}>
          Adjust? (edit fields below)
        </InfoStripAction>
      </InfoStrip>

      {/* ─── Customization section (ISL/OSL/TTFT + HF token + constraints) ─── */}
      {expanded.includes('customize') && (
        <div className={`${styles.card}`} style={{ marginBottom: 16 }}>
          <div className={styles.cardBody}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 12 }}>
              <span style={{ fontSize: '12px', fontWeight: 600, fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--gc-text-2)', whiteSpace: 'nowrap' }}>
                Serving mode: <Term k="servingMode" />
              </span>
              {!noLatencySlaGoal && (
                <span role="group" aria-label="Serving mode" style={{ display: 'contents' }}>
                  <Button
                    className="gc-preset-button"
                    variant={servingModeChoice === 'agg' ? 'secondary' : 'tertiary'}
                    size="sm"
                    aria-pressed={servingModeChoice === 'agg'}
                    onClick={() => toggleServingMode('agg')}
                  >
                    Aggregated
                  </Button>
                  <Button
                    className="gc-preset-button"
                    variant={servingModeChoice === 'disagg' ? 'secondary' : 'tertiary'}
                    size="sm"
                    aria-pressed={servingModeChoice === 'disagg'}
                    // A pinned mode stays pressable so its own press can clear
                    // it, even while the form cannot submit that view.
                    isDisabled={!disaggSelectable && servingModeChoice !== 'disagg'}
                    onClick={() => toggleServingMode('disagg')}
                  >
                    Disaggregated
                  </Button>
                </span>
              )}
              {!noLatencySlaGoal && disaggregatedView && (
                <span style={{ fontSize: 13, fontWeight: 400, color: 'var(--gc-text-2)' }}>Separate prefill and decode inputs.</span>
              )}
              {!noLatencySlaGoal && pinnedViewServedDifferently && (
                <span style={{ fontSize: 13, fontWeight: 400, color: 'var(--gc-text-2)' }}>
                  The last run returned
                  {reportedServingMode === 'agg' ? ' an aggregated' : ' a disaggregated'} recommendation instead.
                </span>
              )}
              {!noLatencySlaGoal && !disaggSelectable && (
                <span style={{ fontSize: 13, fontWeight: 400, color: 'var(--gc-text-2)' }}>
                  {!disaggSupported
                    ? `The selected simulator does not model prefill/decode disaggregation for ${modeledBackendLabel || 'the selected backend'}.`
                    : availableNetworks.length === 0
                      ? 'No network fabric is available.'
                      : 'Choose a network fabric first.'}
                </span>
              )}
              {noLatencySlaGoal && (
                <span style={{ fontSize: 13, fontWeight: 400, color: 'var(--gc-text-2)' }}>
                  {isCapacity
                    ? capacityOffersDisagg
                      ? 'Capacity sizing reports aggregated and disaggregated options; it does not search one serving mode.'
                      : 'Capacity sizing reports the aggregated deployments that hold the target; it does not search one serving mode.'
                    : 'Demand sizing reports the deployment that sustains the arrival rate; choose a fabric to search aggregated and P/D candidates, or None to keep it aggregated.'}
                </span>
              )}
            </div>
            <div className={styles.paramGrid} style={{ gridTemplateColumns: 'repeat(4, 1fr)' }}>
              <div>
                <label className={styles.fieldLabel}>Avg input tokens (ISL) <Term k="isl" /></label>
                <input
                  type="number"
                  className={invalidISL ? styles.paramInputInvalid : styles.paramInput}
                  value={islInput}
                  onChange={e => handleIslChange(e.target.value)}
                  min={1}
                />
              </div>
              <div>
                <label className={styles.fieldLabel}>Avg output tokens (OSL) <Term k="osl" /></label>
                <input
                  type="number"
                  className={invalidOSL ? styles.paramInputInvalid : styles.paramInput}
                  value={oslInput}
                  onChange={e => handleOslChange(e.target.value)}
                  min={1}
                />
              </div>
              <div>
                <label className={styles.fieldLabel}>
                  {isCapacity
                    ? <>Concurrent sequences <Term k="concurrentSequences" /></>
                    : isDemand
                      ? <>Demand (req/s) <FieldHelp
                          label="Demand (req/s)"
                          body={`The request arrival rate the deployment must sustain. The default is ${DEFAULT_DEMAND_RATE} req/s; raise it for peak traffic or lower it for a smaller baseline. Demand sizing finds the fewest GPUs that meet this rate without applying a latency target.`}
                        /></>
                      : <>Max TTFT (ms) <Term k="ttft" /></>}
                </label>
                {isCapacity ? (
                  <input
                    type="number"
                    className={invalidConcurrency ? styles.paramInputInvalid : styles.paramInput}
                    value={concurrencyInput}
                    onChange={e => handleConcurrencyChange(e.target.value)}
                    min={1}
                  />
                ) : isDemand ? (
                  <input
                    type="number"
                    className={invalidDemandRate ? styles.paramInputInvalid : styles.paramInput}
                    value={demandRateInput}
                    onChange={e => handleDemandRateChange(e.target.value)}
                    min={0.1}
                    step={0.1}
                    placeholder="10"
                  />
                ) : (
                  <input
                    type="number"
                    className={invalidTTFT ? styles.paramInputInvalid : styles.paramInput}
                    value={ttftInput}
                    onChange={e => handleTtftChange(e.target.value)}
                    min={0.1}
                    step={0.1}
                  />
                )}
              </div>
              <div>
                <label className={styles.fieldLabel}>Shared prefix tokens <Term k="prefix" /></label>
                <input
                  type="number"
                  className={invalidPrefix ? styles.paramInputInvalid : styles.paramInput}
                  value={prefixInput}
                  onChange={e => handlePrefixChange(e.target.value)}
                  aria-invalid={invalidPrefix}
                  aria-describedby={invalidPrefix ? 'recommend-shared-prefix-error' : undefined}
                  min={0}
                />
                {invalidPrefix && (
                  <div
                    id="recommend-shared-prefix-error"
                    className={styles.helperText}
                    style={{ color: 'var(--gc-danger)' }}
                  >
                    Shared prefix cannot exceed the input length or context limit.
                  </div>
                )}
              </div>
            </div>

            {isCapacity ? (
              <div className={styles.paramGrid} style={{ marginTop: 12, gridTemplateColumns: 'repeat(3, 1fr)' }}>
                <div>
                  <div className={styles.fieldLabel}>
                    Context per sequence
                    <FieldHelp
                      label="Context per sequence"
                      body={`Each sequence reserves ${maxSeqLen != null ? 'the max sequence length' : 'the peak prompt plus output length (ISL + OSL)'}${prefix > 0 ? `, including the requested shared prefix of ${prefix.toLocaleString()} tokens` : ', with no shared prefix'}.`}
                    />
                  </div>
                  <div style={{ fontFamily: 'var(--mono)', fontSize: 20, fontWeight: 700 }}>
                    {capacityContextTokens.toLocaleString()} tokens
                  </div>
                </div>
                <div>
                  <div className={styles.fieldLabel}>
                    Sequences to hold
                    <FieldHelp
                      label="Sequences to hold"
                      body="The number of concurrent sequences capacity sizing must keep resident. Model weights plus KV cache must hold all of them at once; this is a memory constraint, not a traffic rate."
                    />
                  </div>
                  <div style={{ fontFamily: 'var(--mono)', fontSize: 20, fontWeight: 700 }}>
                    {targetConcurrency.toLocaleString()}
                  </div>
                </div>
                <div>
                  <div className={styles.fieldLabel}>
                    Latency targets
                    <FieldHelp
                      label="Latency targets"
                      body="Concurrency capacity sizes for memory residency only. Resulting latency and throughput are reported, not used as a pass/fail target."
                    />
                  </div>
                  <div style={{ fontFamily: 'var(--mono)', fontSize: 20, fontWeight: 700 }}>
                    Not applied
                  </div>
                </div>
              </div>
            ) : isDemand ? (
              <div className={styles.paramGrid} style={{ marginTop: 12, gridTemplateColumns: 'repeat(2, 1fr)' }}>
                <div>
                  <div className={styles.fieldLabel}>
                    Derived output throughput
                    <FieldHelp
                      label="Derived output throughput"
                      body={`The output token rate implied by demand: ${demandRate} req/s × ${osl} output tokens per request = ${Math.round(demandOutputTokPerSecond).toLocaleString()} tok/s.`}
                    />
                  </div>
                  <div style={{ fontFamily: 'var(--mono)', fontSize: 20, fontWeight: 700 }}>
                    {Math.round(demandOutputTokPerSecond).toLocaleString()} tok/s
                  </div>
                </div>
                <div>
                  <div className={styles.fieldLabel}>
                    Latency targets
                    <FieldHelp
                      label="Latency targets"
                      body="Throughput demand mode sizes for the arrival rate only. Switch to Latency SLO to enforce TTFT, TPOT, or end-to-end targets."
                    />
                  </div>
                  <div style={{ fontFamily: 'var(--mono)', fontSize: 20, fontWeight: 700 }}>
                    Not applied
                  </div>
                </div>
              </div>
            ) : (
              <div className={styles.paramGrid} style={{ marginTop: 12, gridTemplateColumns: 'repeat(3, 1fr)' }}>
                <div>
                  <label className={styles.fieldLabel}>Target concurrency <Term k="concurrent" /></label>
                  <input
                    type="number"
                    className={invalidConcurrency ? styles.paramInputInvalid : styles.paramInput}
                    value={concurrencyInput}
                    onChange={e => handleConcurrencyChange(e.target.value)}
                    min={1}
                  />
                </div>
                <div>
                  <label className={styles.fieldLabel}>Max TPOT (ms) <Term k="tpot" /></label>
                  <input
                    type="number"
                    className={invalidTpot ? styles.paramInputInvalid : styles.paramInput}
                    value={tpotInput}
                    onChange={e => handleTpotChange(e.target.value)}
                    min={0.1}
                    step={0.1}
                  />
                </div>
                <div>
                  <label className={styles.fieldLabel}>Max E2E latency (ms) <Term k="requestLatency" /></label>
                  <input
                    type="number"
                    className={invalidLatency ? styles.paramInputInvalid : styles.paramInput}
                    value={latencyInput}
                    onChange={e => handleLatencyChange(e.target.value)}
                    placeholder="Auto"
                    min={1}
                  />
                </div>
              </div>
            )}

            <Accordion style={{ marginTop: 16 }}>
              <AccordionItem isExpanded={expanded.includes('context-window')}>
                <AccordionToggle
                  id="context-window-toggle"
                  onClick={() => setExpanded(
                    expanded.includes('context-window')
                      ? expanded.filter(e => e !== 'context-window')
                      : [...expanded, 'context-window']
                  )}
                >
                  <span style={{ fontWeight: 600 }}>Context window sizing</span>
                </AccordionToggle>
                <AccordionContent>
                  <div style={{ paddingTop: 12 }}>
                    <div className={styles.paramGrid} style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
                      <div>
                        <label className={styles.fieldLabel}>Max sequence length (tokens) <Term k="maxModelLen" /></label>
                        <input
                          type="text"
                          inputMode="numeric"
                          className={invalidMaxSeqLen ? styles.paramInputInvalid : styles.paramInput}
                          value={maxSeqLenInput}
                          onChange={e => handleSequenceLengthChange(e.target.value, setMaxSeqLenInput, setMaxSeqLen)}
                          min={1}
                          placeholder="ISL + OSL"
                          aria-invalid={invalidMaxSeqLen}
                        />
                      </div>
                      {disaggregatedView && (
                        <div>
                          <label className={styles.fieldLabel}>Prefill length (tokens) <Term k="prefillMaxSeqLen" /></label>
                          <input
                            type="text"
                            inputMode="numeric"
                            className={invalidPrefillMaxSeqLen ? styles.paramInputInvalid : styles.paramInput}
                            value={prefillMaxSeqLenInput}
                            onChange={e => handleSequenceLengthChange(e.target.value, setPrefillMaxSeqLenInput, setPrefillMaxSeqLen)}
                            min={1}
                            placeholder="Optional override"
                            aria-invalid={invalidPrefillMaxSeqLen}
                          />
                        </div>
                      )}
                      {disaggregatedView && (
                        <div>
                          <label className={styles.fieldLabel}>Decode length (tokens) <Term k="decodeMaxSeqLen" /></label>
                          <input
                            type="text"
                            inputMode="numeric"
                            className={invalidDecodeMaxSeqLen ? styles.paramInputInvalid : styles.paramInput}
                            value={decodeMaxSeqLenInput}
                            onChange={e => handleSequenceLengthChange(e.target.value, setDecodeMaxSeqLenInput, setDecodeMaxSeqLen)}
                            min={1}
                            placeholder="Optional override"
                            aria-invalid={invalidDecodeMaxSeqLen}
                          />
                        </div>
                      )}
                    </div>
                  </div>
                </AccordionContent>
              </AccordionItem>
            </Accordion>
          </div>
        </div>
      )}

      {/* ─── Loading ─── */}
      {isLoading && runMode === 'sizing' && (
        <div className={styles.card}>
          <GpuChipLoader elapsed={elapsed} timeoutSeconds={gatewayTimeout} />
        </div>
      )}

      {/* ─── Error ─── */}
      {error && (
        <ApiErrorAlert
          code={errorCode}
          message={error}
          failureTitle="Sizing failed"
          subject={errorSubject}
          testId="recommend-error"
        />
      )}

      <TestedPerformanceFeedback
        prediction={classifierPrediction}
        isLoading={classifierLoading}
        modelId={params?.model_path ?? model}
        systemId={params?.system ?? gpuSystem}
        predictionInput={classifierInput}
        predictionThroughput={result?.capacity?.performanceAvailable === false ? null : (result?.throughput.tokensPerSecond ?? null)}
        headerRight={result ? (
          <ResultProvenance simulator={result.simulator} label="Sizing recommendation" />
        ) : undefined}
        notice={result && !result.memoryAvailable
          ? 'Memory estimates are unavailable for this result; the memory tile is hidden.'
          : undefined}
      >
        {primaryResult && coverageLine && (
          <div style={{ fontSize: 13, color: 'var(--gc-text-2)' }}>{coverageLine}</div>
        )}
      </TestedPerformanceFeedback>

      {/* ─── Result tiles ─── */}
      {result && (
        <>
          <div className={styles.tilesGrid} data-tour="results">
            {/* GPUs Required */}
            <FlipTile
              dark
              front={
                <>
                  <span className={styles.tileLabel}>
                    <MicrochipIcon /> GPUs required
                    <Label isCompact color={result.mode === 'disagg' ? 'purple' : 'blue'} style={{ marginLeft: 'auto' }}>
                      {result.mode === 'disagg' ? 'disagg' : 'agg'}
                    </Label>
                  </span>
                  <span className={styles.tileValue} data-testid="recommend-gpus">
                    {gpuCount}<span className={styles.tileUnit}>× {resultGpuLabel}</span>
                  </span>
                  <span className={styles.tileSub}>
                    {result.mode === 'disagg'
                      ? `${result.recommendation.replicasNeeded} ${result.recommendation.replicasNeeded === 1 ? 'replica' : 'replicas'} × ${result.recommendation.gpusPerReplica} GPUs/replica · ${concurrencySummary}${result.concurrencyTarget ? ` · target ${result.concurrencyTarget.requested}` : ''}`
                      : `${parallelLabel(result.recommendation)} · ${
                          resultIsDemand
                            ? demandConcurrencySummary
                            : resultIsCapacity
                              ? `${result.capacity?.capacitySequences ?? result.performance.concurrency} sequences fit · ${result.capacity?.targetConcurrency ?? result.performance.concurrency} requested`
                              : `${concurrencySummary}${result.concurrencyTarget ? ` · target ${result.concurrencyTarget.requested}` : ''}`
                        }`}
                  </span>
                </>
              }
              back={
                result.mode === 'disagg' ? (
                  <>
                    <div className={styles.backTitle}>Disagg topology (xPyD)</div>
                    <div className={styles.formula}>
                      {([
                        ['prefill', result.phases.prefill],
                        ['decode', result.phases.decode],
                        ['encode', result.phases.encode],
                      ] as const)
                        .filter(([, p]) => p != null)
                        .map(([label, p]) => (
                          <React.Fragment key={label}>
                            {label}: <span className={styles.em}>{p!.workers} × {p!.gpusPerWorker} = {p!.workers * p!.gpusPerWorker}</span> GPUs<br />
                          </React.Fragment>
                        ))}
                      gpus/replica ={' '}
                      <span className={styles.em}>
                        {([result.phases.prefill, result.phases.decode, result.phases.encode]
                          .filter((p): p is PhaseConfig => p != null)
                          .map(p => p.workers * p.gpusPerWorker)
                          .join(' + '))} = {result.recommendation.gpusPerReplica}
                      </span><br />
                      total = <span className={styles.em}>{result.recommendation.gpusPerReplica} × {result.recommendation.replicasNeeded} {result.recommendation.replicasNeeded === 1 ? 'replica' : 'replicas'} = {result.recommendation.gpusNeeded} GPUs</span><br />
                      {result.concurrencyTarget && (
                        <>concurrency target = <span className={styles.em}>{result.concurrencyTarget.requested}</span> · {result.concurrencyTarget.achieved != null ? <>measured <span className={styles.em}>{result.concurrencyTarget.achieved}</span></> : 'concurrency not measured'}</>
                      )}
                    </div>
                  </>
                ) : (
                  <>
                    <div className={styles.backTitle}>GPU topology</div>
                    <div className={styles.formula}>
                      tensor parallel = <span className={styles.em}>{result.recommendation.tensorParallelSize}</span><br />
                      pipeline parallel = <span className={styles.em}>{result.recommendation.pipelineParallelSize}</span><br />
                      data parallel = <span className={styles.em}>{result.recommendation.dataParallelSize}</span><br />
                      {result.recommendation.contextParallelSize > 1 &&
                        <>context parallel = <span className={styles.em}>{result.recommendation.contextParallelSize}</span><br /></>}
                      {result.recommendation.moeExpertParallelSize != null && result.recommendation.moeExpertParallelSize > 1 &&
                        <>expert parallel (EP) = <span className={styles.em}>{result.recommendation.moeExpertParallelSize}</span><br /></>}
                      {result.recommendation.moeTensorParallelSize != null && result.recommendation.moeTensorParallelSize > 1 &&
                        <>expert tensor parallel (ETP) = <span className={styles.em}>{result.recommendation.moeTensorParallelSize}</span><br /></>}
                      gpus/worker = <span className={styles.em}>{result.recommendation.gpusPerReplica}</span><br />
                      total = <span className={styles.em}>{result.recommendation.gpusPerReplica} × {result.recommendation.replicasNeeded} {result.recommendation.replicasNeeded === 1 ? 'replica' : 'replicas'} = {result.recommendation.gpusNeeded} GPUs</span><br />
                      {result.concurrencyTarget && (
                        <>concurrency target = <span className={styles.em}>{result.concurrencyTarget.requested}</span> · {result.concurrencyTarget.achieved != null ? <>measured <span className={styles.em}>{result.concurrencyTarget.achieved}</span></> : 'concurrency not measured'}</>
                      )}
                    </div>
                  </>
                )
              }
            />

            {/* Capacity outcome, demand outcome, or TTFT */}
            {resultIsCapacity ? (
              <FlipTile
                front={
                  <>
                    <span className={styles.tileLabel}><MemoryIcon /> Capacity</span>
                    <span className={styles.tileValue}>
                      {result.capacity?.capacitySequences ?? '—'}<span className={styles.tileUnit}>seq</span>
                    </span>
                    <span className={styles.tileSub}>
                      {result.capacity?.fits ? (
                        <Label color="green" isCompact icon={<CheckCircleIcon />}>holds target</Label>
                      ) : (
                        <Label color="orange" isCompact icon={<ExclamationTriangleIcon />}>
                          short by {result.capacity?.shortfallSequences ?? '—'}
                        </Label>
                      )}
                      <span> · target {result.capacity?.targetConcurrency ?? targetConcurrency} sequences</span>
                    </span>
                  </>
                }
                back={
                  <>
                    <div className={styles.backTitle}>Concurrency capacity</div>
                    <div className={styles.formula}>
                      target: <span className={styles.em}>{result.capacity?.targetConcurrency ?? targetConcurrency} sequences</span><br />
                      context per sequence: <span className={styles.em}>
                        {(result.capacity?.contextPerSequenceTokens ?? capacityContextTokens).toLocaleString()} tokens
                      </span><br />
                      KV capacity: <span className={styles.em}>
                        {(result.capacity?.capacityTokens ?? 0).toLocaleString()} tokens
                      </span><br />
                      fits: <span className={styles.em}>{result.capacity?.capacitySequences ?? '—'} sequences</span><br />
                      {result.capacity != null && result.capacity.sharedPrefixTokens > 0 && (
                        <>shared prefix cached once per attention-DP rank: <span className={styles.em}>{result.capacity.sharedPrefixTokens.toLocaleString()} tokens</span><br /></>
                      )}
                      {result.capacity?.shortfallTokens != null && (
                        <>shortfall: <span className={styles.em}>{result.capacity.shortfallTokens.toLocaleString()} {result.capacity.sharedPrefixTokens > 0 ? 'suffix ' : ''}tokens</span><br /></>
                      )}
                      {result.capacity?.minimumGpus != null && (
                        <>fewest GPUs for one sequence: <span className={styles.em}>{result.capacity.minimumGpus}</span><br /></>
                      )}
                      replicas: <span className={styles.em}>{result.capacity?.replicas ?? result.recommendation.replicasNeeded}</span>
                      {result.capacity && result.capacity.attentionDp > 1 && (
                        <> · attention DP: <span className={styles.em}>{result.capacity.attentionDp}</span></>
                      )}
                    </div>
                    <p className={styles.formulaNote}>
                      Capacity is decided by the KV-cache estimate for the selected aggregated shape.
                      Performance is informational and never gates the fit.
                    </p>
                  </>
                }
              />
            ) : resultIsDemand ? (
              <FlipTile
                front={
                  <>
                    <span className={styles.tileLabel}><TachometerAltIcon /> Demand sizing estimate</span>
                    <span className={styles.tileValue}>
                      {result.demand?.achievedRps != null
                        ? result.demand.achievedRps.toFixed(1)
                        : '—'}<span className={styles.tileUnit}>req/s</span>
                    </span>
                    <span className={styles.tileSub}>
                      {result.demand?.met === false ? (
                        <>
                          <Label color="orange" isCompact icon={<ExclamationTriangleIcon />}>
                            estimate below target
                          </Label>
                          {result.sweep?.budgetExhausted && <span> · search incomplete</span>}
                        </>
                      ) : result.demand?.met ? (
                        <Label color="green" isCompact icon={<CheckCircleIcon />}>estimate meets target</Label>
                      ) : null}
                      <span>{demand && ' · '}target {demand?.targetRps ?? resultDemandRate} req/s</span>
                    </span>
                  </>
                }
                back={
                  <>
                    <div className={styles.backTitle}>Throughput demand</div>
                    <div className={styles.formula}>
                      target: <span className={styles.em}>{result.demand?.targetRps ?? resultDemandRate} req/s</span><br />
                      sizing estimate: <span className={styles.em}>
                        {result.demand?.achievedRps != null ? `${result.demand.achievedRps.toFixed(2)} req/s` : 'not measured'}
                      </span><br />
                      best sizing estimate: <span className={styles.em}>
                        {result.demand?.bestObservedRps != null ? `${result.demand.bestObservedRps.toFixed(2)} req/s` : '—'}
                      </span><br />
                      completed requests: <span className={styles.em}>
                        {demand?.completedRequests ?? 'unavailable'}
                      </span><br />
                      sizing window: <span className={styles.em}>
                        {result.demand?.windowSeconds != null ? `${result.demand.windowSeconds.toFixed(2)} s` : '—'}
                      </span>
                    </div>
                    <p className={styles.formulaNote}>
                      The sizing estimate can use a shorter window that subtracts mean request latency.
                      Full replay throughput includes completions after arrivals stop.
                    </p>
                    {result.demand?.met === false && result.sweep?.budgetExhausted && (
                      <p className={styles.formulaNote}>
                        The search stopped at its time budget before it finished the GPU ladder, so
                        this is the best rate among the configurations that were evaluated, not a
                        proven ceiling. Raise the GPU ceiling or lower the target rate and run again.
                      </p>
                    )}
                  </>
                }
              />
            ) : resultRequestLatency != null ? (
              <FlipTile
                front={
                  <>
                    <span className={styles.tileLabel}><ClockIcon /> E2E latency</span>
                    <span className={styles.tileValue}>
                      {e2eLatencyMs.toLocaleString()}<span className={styles.tileUnit}>ms</span>
                    </span>
                    <span className={styles.tileSub}>
                      {result.performance.requestLatencyMs <= resultRequestLatency ? (
                        <Label color="green" isCompact icon={<CheckCircleIcon />}>meets target</Label>
                      ) : (
                        <Label color="orange" isCompact icon={<ExclamationTriangleIcon />}>above target</Label>
                      )}
                    </span>
                  </>
                }
                back={
                  <>
                    <div className={styles.backTitle}>End-to-end latency</div>
                    <div className={styles.formula}>
                      target: <span className={styles.em}>{resultRequestLatency.toLocaleString()} ms</span><br />
                      estimated: <span className={styles.em}>{result.performance.requestLatencyMs.toFixed(1)} ms</span><br />
                      headroom: <span className={styles.em}>{(resultRequestLatency - result.performance.requestLatencyMs).toFixed(1)} ms</span>
                    </div>
                  </>
                }
              />
            ) : (
              <FlipTile
                front={
                  <>
                    <span className={styles.tileLabel}><ClockIcon /> TTFT</span>
                    <span className={styles.tileValue} data-testid="recommend-ttft">
                      {ttftMs}<span className={styles.tileUnit}>ms</span>
                    </span>
                    <span className={styles.tileSub}>
                      {result.performance.ttftLatencyMs <= resultTtft ? (
                        <Label color="green" isCompact icon={<CheckCircleIcon />}>meets target</Label>
                      ) : (
                        <Label color="orange" isCompact icon={<ExclamationTriangleIcon />}>above target</Label>
                      )}
                    </span>
                  </>
                }
                back={
                  <>
                    <div className={styles.backTitle}>Time to first token</div>
                    <div className={styles.formula}>
                      target: <span className={styles.em}>{resultTtft.toLocaleString()} ms</span><br />
                      estimated: <span className={styles.em}>{result.performance.ttftLatencyMs.toFixed(1)} ms</span><br />
                      headroom: <span className={styles.em}>{(resultTtft - result.performance.ttftLatencyMs).toFixed(1)} ms</span><br />
                      TPOT: <span className={styles.em}>{result.performance.tpotMs.toFixed(1)} ms</span>
                    </div>
                  </>
                }
              />
            )}

            {/* Throughput (hidden when a capacity run had no performance simulation) */}
            {(!resultIsCapacity || result.capacity?.performanceAvailable) && (
            <FlipTile
              front={
                <>
                  <span className={styles.tileLabel}><TachometerAltIcon /> {resultIsDemand ? 'Replay output throughput' : 'Throughput'}</span>
                  <span className={styles.tileValue} data-testid="recommend-throughput">
                    {tpsVal}<span className={styles.tileUnit}>tok/s</span>
                  </span>
                  <span className={styles.tileSub}>
                    {resultIsDemand
                      ? `${result.throughput.tokensPerSecondPerGpu.toFixed(1)}/GPU · ${demand?.replayCompletionRps != null ? `${demand.replayCompletionRps.toFixed(2)} completed req/s` : 'replay completion rate unavailable'}`
                      : `${result.throughput.tokensPerSecondPerGpu.toFixed(1)}/GPU${perRequestThroughput == null ? '' : ` · ${perRequestThroughput.toFixed(2)}/user`}`}
                  </span>
                </>
              }
              back={
                <>
                  <div className={styles.backTitle}>Throughput breakdown</div>
                  <div className={styles.formula}>
                    total: <span className={styles.em}>{result.throughput.tokensPerSecond.toFixed(1)} tok/s</span><br />
                    per GPU: <span className={styles.em}>{result.throughput.tokensPerSecondPerGpu.toFixed(1)} tok/s</span><br />
                    {resultIsDemand ? (
                      <>
                        replay window through final completion: <span className={styles.em}>
                          {demand?.replayWindowSeconds != null ? `${demand.replayWindowSeconds.toFixed(2)} s` : 'unavailable'}
                        </span><br />
                        decode speed per request: <span className={styles.em}>
                          {perRequestThroughput != null
                            ? `${perRequestThroughput.toFixed(2)} tok/s`
                            : 'unavailable'}
                        </span>
                      </>
                    ) : (
                      <>
                        per user: <span className={styles.em}>{perRequestThroughput == null
                          ? 'unavailable'
                          : `${perRequestThroughput.toFixed(2)} tok/s`}</span><br />
                        concurrency: <span className={styles.em}>{result.performance.concurrency}</span>
                      </>
                    )}
                  </div>
                </>
              }
            />
            )}

            {/* Peak memory per GPU (only when supplied by the selected simulator) */}
            {result.memoryAvailable && <FlipTile
              front={
                <>
                  <span className={styles.tileLabel}><MemoryIcon /> Peak mem / GPU</span>
                  <span className={styles.tileValue} data-testid="recommend-peak-memory">
                    {memVal}<span className={styles.tileUnit}>GB</span>
                  </span>
                  <span className={styles.tileSub}>
                    {result.mode === 'disagg' ? 'worst case across pools' : 'peak usage per GPU'}
                  </span>
                </>
              }
              back={
                <>
                  <div className={styles.backTitle}>Memory per GPU</div>
                  <div className={styles.formula}>
                    {result.mode === 'disagg' ? (
                      <>
                        {([
                          ['prefill', result.phases.prefill],
                          ['decode', result.phases.decode],
                          ['encode', result.phases.encode],
                        ] as const)
                          .filter(([, p]) => p != null && p.memoryGb != null)
                          .map(([label, p]) => (
                            <React.Fragment key={label}>
                              {label}: <span className={styles.em}>{p!.memoryGb!.toFixed(1)} GB/GPU</span><br />
                            </React.Fragment>
                          ))}
                        peak = <span className={styles.em}>{result.memory.value.toFixed(1)} GB/GPU</span> (worst case)
                      </>
                    ) : (
                      <>
                        {result.memory.breakdown && (
                          <>
                            weights: <span className={styles.em}>{result.memory.breakdown.weightsGb.toFixed(1)} GB</span><br />
                            KV cache: <span className={styles.em}>{result.memory.breakdown.kvCacheGb.toFixed(1)} GB</span><br />
                            overhead: <span className={styles.em}>{result.memory.breakdown.overheadGb.toFixed(1)} GB</span><br />
                          </>
                        )}
                        peak: <span className={styles.em}>{result.memory.value.toFixed(1)} {result.memory.unit}</span> / GPU<br />
                      </>
                    )}
                  </div>
                </>
              }
            />}

            {/* Hardware cost — only when costings is enabled and the deployment has
                a pricing service. Each path is a whole-unit price from the offer
                catalogue; a path with no price says why below the tiles. */}
            {costTiles && (['rented', 'owned'] as const).map(path => {
              const tile = costTiles[path];
              if (tile.status !== 'priced' || tile.monthlyUsd == null) return null;
              const label = path === 'rented' ? 'Rented GPU cost' : 'Purchased hardware cost';
              return (
                <FlipTile
                  key={path}
                  front={
                    <>
                      <span className={styles.tileLabel}><DollarSignIcon /> {label}</span>
                      <span className={styles.tileValue}>
                        ${Math.round(tile.monthlyUsd).toLocaleString()}<span className={styles.tileUnit}>/mo</span>
                      </span>
                      <span className={styles.tileSub}>{tile.basis}</span>
                    </>
                  }
                  back={
                    <>
                      <div className={styles.backTitle}>{label}</div>
                      <div className={styles.formula}>
                        {tile.detail.map(line => <React.Fragment key={line}>{line}<br /></React.Fragment>)}
                        {tile.fiveYearUsd != null && <>5-year total: <span className={styles.em}>${Math.round(tile.fiveYearUsd).toLocaleString()}</span><br /></>}
                        {tile.priceNotes.map(note => <React.Fragment key={note}>{note}<br /></React.Fragment>)}
                        <br />{HARDWARE_SCOPE_NOTE}
                      </div>
                    </>
                  }
                />
              );
            })}
          </div>

          {result.mode === 'disagg' && (result.phases.prefill || result.phases.decode || result.phases.encode) && (
            <div className={styles.phaseSection}>
              <div className={styles.phaseHeading}>
                Disaggregated pools <span>per replica — {result.recommendation.gpusPerReplica} GPUs</span>
                {result.fabric && <span> · {result.fabric}</span>}
              </div>
              <div className={styles.phaseGrid}>
                {result.phases.prefill && <PhaseTile name="Prefill" icon={<MicrochipIcon />} phase={result.phases.prefill} />}
                {result.phases.decode && <PhaseTile name="Decode" icon={<MicrochipIcon />} phase={result.phases.decode} />}
                {result.phases.encode && <PhaseTile name="Encode" icon={<MicrochipIcon />} phase={result.phases.encode} />}
              </div>
            </div>
          )}

          {costingsEnabled && !capabilities.costings.available && (
            <div className={styles.card} style={{ marginBottom: 24, fontSize: '13px', color: 'var(--gc-text-2)' }}>
              <DollarSignIcon /> Cost estimates are unavailable here.{' '}
              {capabilities.costings.reason
                ?? 'This deployment has no pricing service configured.'}
            </div>
          )}

          {costingAvailable && pricer.isLoading && (
            <div className={styles.card} role="status" style={{ marginBottom: 24, fontSize: '13px', color: 'var(--gc-text-2)' }}>
              <DollarSignIcon /> Loading hardware prices…
            </div>
          )}

          {costingAvailable && !pricer.isLoading && pricer.error != null && !pricer.ready && (
            <div className={styles.card} style={{ marginBottom: 24, fontSize: '13px', color: 'var(--gc-text-2)' }}>
              <DollarSignIcon /> Hardware prices could not be loaded: {pricer.error}
            </div>
          )}

          {costTiles && (costTiles.rented.status === 'unavailable' || costTiles.owned.status === 'unavailable') && (
            <div className={styles.card} style={{ marginBottom: 24, fontSize: '13px', color: 'var(--gc-text-2)' }}>
              <DollarSignIcon />{' '}
              {costTiles.rented.status === 'unavailable' && <>Rented GPU cost unavailable: {costTiles.rented.unavailableReason} </>}
              {costTiles.owned.status === 'unavailable' && <>Purchased hardware cost unavailable: {costTiles.owned.unavailableReason}</>}
            </div>
          )}

          {/* ─── Estimated serving performance ─── */}
          <div className={styles.card} style={{ marginBottom: 24 }}>
            <Accordion>
              <AccordionItem isExpanded={expanded.includes('perf')}>
                <AccordionToggle
                  id="perf-toggle"
                  onClick={() => setExpanded(
                    expanded.includes('perf') ? expanded.filter(e => e !== 'perf') : [...expanded, 'perf']
                  )}
                >
                  <span style={{ fontWeight: 600 }}>Estimated serving performance</span>
                </AccordionToggle>
                <AccordionContent>
                  <div className={styles.cardBody}>
                    {resultIsCapacity && !result.capacity?.performanceAvailable ? (
                      <div style={{ fontSize: 13, color: 'var(--gc-text-2)' }}>
                        Performance simulation was unavailable for this configuration
                        {result.capacity?.performanceUnavailableReason
                          ? `: ${result.capacity.performanceUnavailableReason}`
                          : ''}. The capacity result does not depend on it.
                      </div>
                    ) : (
                      <div className={styles.paramGrid}>
                        <div>
                          <div className={styles.fieldLabel}>Request latency</div>
                          <div style={{ fontFamily: 'var(--mono)', fontSize: 20, fontWeight: 700 }}>
                            {(result.performance.requestLatencyMs / 1000).toFixed(1)}s
                          </div>
                          <div style={{ fontSize: 13, color: 'var(--gc-text-2)', marginTop: 4 }}>
                            End-to-end for {osl} output tokens
                          </div>
                        </div>
                        <div>
                          <div className={styles.fieldLabel}>{resultIsDemand ? demandConcurrencyLabel : 'Concurrency'}</div>
                          <div style={{ fontFamily: 'var(--mono)', fontSize: 20, fontWeight: 700 }}>
                            {resultIsDemand ? demandConcurrency?.toFixed(1) ?? 'Unavailable' : result.performance.concurrency}
                          </div>
                          {!resultIsDemand && (
                            <div style={{ fontSize: 13, color: 'var(--gc-text-2)', marginTop: 4 }}>
                              Concurrent users supported
                            </div>
                          )}
                        </div>
                        <div>
                          <div className={styles.fieldLabel}>TPOT</div>
                          <div style={{ fontFamily: 'var(--mono)', fontSize: 20, fontWeight: 700 }}>
                            {result.performance.tpotMs.toFixed(1)} ms
                          </div>
                          <div style={{ fontSize: 13, color: 'var(--gc-text-2)', marginTop: 4 }}>
                            Time per output token
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </AccordionContent>
              </AccordionItem>
            </Accordion>
          </div>

          {/* Memory layout bar hidden — local estimates don't match API internals */}

          {/* ─── Warnings ─── */}
          {result.warnings.length > 0 && (
            <div className={styles.warningsList}>
              {result.warnings.map((w, i) => (
                <div key={i} className={styles.warningItem}>
                  <ExclamationTriangleIcon style={{ color: 'var(--gc-warn)', flexShrink: 0, marginTop: 1 }} />
                  <span>{w.message}</span>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {/* ─── Capacity comparison (promote any option to the result above) ─── */}
      {resultIsCapacity && capacityOptions.length > 0 && (
        <CapacityOptionsPanel
          options={capacityOptions}
          selectedOptionId={selectedCapacityOption?.optionId ?? null}
          gpuLabel={resultGpuLabel}
          onSelect={setSelectedCapacityOptionId}
        />
      )}

      {/* ─── Pareto frontier (sweep plus the sizing recommendation collated in) ─── */}
      {runMode === 'pareto' && (
        <FrontierPanel
          state={frontier}
          gpuLabel={resultGpuLabel}
          onRetry={handlePareto}
          retryDisabledReason={paretoBlockedReason}
          elapsed={elapsed}
          timeoutSeconds={gatewayTimeout}
          deployEnabled={deployEnabled}
          deployAction={canDeploy ? 'deploy' : 'download'}
          onDeploy={setDeployCandidate}
          buildEntryFor={buildEntryFor}
          deployBlockedReason={deployBlockedReason}
          saveBlockedReason={saveBlockedReason}
          onSelectionChange={setSelectedCandidateId}
        />
      )}

      {/* A projected row was measured at the sizing target; a sweep row was
          measured at a load the sweep chose, so it is not claimed here. This
          mirrors the header action's resolution for the same row. */}
      {deployEnabled && (canDeploy
        ? deployCandidate?.engine != null && (
          <DeploymentDialog
            engine={deployCandidate.engine}
            system={params?.system ?? ''}
            isl={params?.isl ?? 0}
            osl={params?.osl ?? 0}
            concurrency={deployCandidate != null && isSizingProjection(deployCandidate)
              ? params?.target_concurrency ?? null
              : null}
            modelConfigData={params?.model_config ?? null}
            disabledReason={deployBlockedReason}
            onClose={() => setDeployCandidate(null)}
          />
        )
        : (
          <DeployArtifactDialog
            isOpen={deployCandidate != null}
            onClose={() => setDeployCandidate(null)}
            engine={deployCandidate?.engine ?? null}
            system={params?.system ?? ''}
            isl={params?.isl ?? 0}
            osl={params?.osl ?? 0}
            concurrency={deployCandidate != null && isSizingProjection(deployCandidate)
              ? params?.target_concurrency ?? null
              : null}
            modelConfigData={params?.model_config ?? null}
          />
        ))}

      {/* ─── Debug panel ─── */}
      <DebugPanel
        runs={exchangeRuns({ request: debugRequest, response: debugResponse })}
        status={debugStatus}
        duration={debugDuration}
        open={debugOpen}
        onToggle={setDebugOpen}
        endpoint="POST /api/recommend"
      />
    </div>
  );
}
