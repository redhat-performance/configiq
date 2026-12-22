'use client'
import * as React from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useCostAssumptions } from '@/contexts/CostAssumptionsContext'
import {
  Alert,
  AlertActionCloseButton,
  AlertActionLink,
  Button,
  Card,
  CardBody,
  ExpandableSection,
  ExpandableSectionToggle,
  Form,
  FormGroup,
  FormSelect,
  FormSelectOption,
  Progress,
  Spinner,
  TextInput,
  ToggleGroup,
  ToggleGroupItem,
} from '@patternfly/react-core'
import { ComboBox } from '@/components/ModelComboBox/ModelComboBox'
import { InfoStrip, InfoStripAction } from '@/components/ui/InfoStrip'
import { FieldHelp } from '@/components/ui/FieldHelp'
import { SimulatorBadge } from '@/components/ui/SimulatorBadge'
import { buildModelItems, needsHfConfig } from '@/lib/model-options'
import { fetchModelConfig } from '@/lib/huggingface/fetch-config'
import { HybridCostCard } from './HybridCostCard'
import { WorkloadChangeNotice, WorkloadConsistency } from './WorkloadConsistency'
import { AppliedCostAssumptions } from './AppliedCostAssumptions'
import { CostBasisStrip, RentalBillingNote } from './CostBasis'
import { SaveToComparisonButton } from '@/components/comparison/SaveToComparisonButton'
import { newComparisonId } from '@/lib/comparison/entry-common'
import { buildHybridSavedEntry, hybridSaveDisabledReason, upsertHybridSaved, type HybridSavedEntry } from '@/lib/hybrid-savings/saved'
import { recommendHandoff } from '@/lib/hybrid-savings/handoff'
import { summarizeComparison } from '@/lib/hybrid-savings/comparison-summary'
import { EvaluationSummary, HardwareScope, ScopeUnsizedNotice } from './HardwareScope'
import { useHybridSizing, type SizingFailure } from './useHybridSizing'
import { evaluationCounts, type SizingFailureSummary } from '@/lib/hybrid-savings/sizing-failures'
import { useSettings } from '@/contexts/SettingsContext'
import { CopyLinkButton } from '@/components/help/CopyLinkButton'
import { TourButton } from '@/components/help/TourButton'
import { WarningPanel } from '@/components/ui/WarningPanel'
import { hybridSavingsLink, type HybridSavingsLinkValues } from '@/lib/deep-links/pages'
import { defineAccessors } from '@/lib/deep-links/shared-view'
import { useSharedView } from '@/lib/deep-links/useSharedView'
import { useLinkProvenance } from '@/lib/deep-links/useLinkProvenance'
import { SharedViewProvenance } from '@/components/ui/SharedViewProvenance'
import { useRememberDefaultModel } from '@/lib/hooks/useRememberedDefaults'
import { useCatalog, type GpuOption } from '@/lib/hooks/useCatalog'
import { useInfrastructureOffers } from '@/lib/hooks/useInfrastructureOffers'
import { useTestedModels } from '@/lib/hooks/useTestedModels'
import { getAppConfig } from '@/lib/app-config'
import { backendDisplayLabel } from '@/lib/backend-labels'
import { providerDisplayName } from '@/lib/provider-labels'
import { gpuSystemDisplayLabel } from '@/lib/tested-models/display'
import { presentApiError } from '@/lib/utils/api-error'
import { DEFAULT_WORKLOAD, type WorkloadPreset } from '@/lib/workload-presets'
import { matchConcurrencyPresetKey, type ConcurrencyPreset } from '@/lib/concurrency-presets'
import {
  useCostings,
  type FrontierModel,
} from '@/lib/hooks/useCostings'
import {
  calculateHybridComparison,
  infrastructureCandidateKey,
  infrastructureOptionsAtVolume,
  HYBRID_PLANNING_HORIZON_TOKENS,
  workloadFacts,
  workloadOutputShare,
  type CloudBillingMode,
  type CostAssumptions,
  type CostLens,
  type CostOption,
  type HybridWorkload,
  type InfrastructurePath,
} from '@/lib/hybrid-savings/calc'
import {
  hasServerPurchaseConfiguration,
} from '@/lib/hybrid-savings/purchase-catalog'
import {
  hasRentedCloudOffer,
} from '@/lib/hybrid-savings/cloud-offer-catalog'
import { applyHostedCachePricing, hostedPriceForWorkload, hostedTokenUsageCost, resolveHostedPricing } from '@/lib/hybrid-savings/hosted-pricing'
import { buildApiModelItems, hostedOfferLabel, hostedPricingSource, isStandardTokenOffer, SAME_API_MODEL } from '@/lib/hybrid-savings/api-models'
import { DEFAULT_HYBRID_WORKLOAD, analyzeRequestMix, estimateSelfHostedPrefix, matchRequestShapePreset } from '@/lib/hybrid-savings/workload-basis'
import { reconciliationOptions, requestsOf, totalsForRequests, type ReconcileOption } from '@/lib/hybrid-savings/workload-reconcile'
import { captureFixedDeployment, fixedDeploymentSamples, type FixedDeploymentCapture } from '@/lib/hybrid-savings/fixed-deployment'
import { formatCostPerMillionOutputTokens, formatPlanningCapacityUse } from '@/lib/hybrid-savings/token-economics'
import { normalizeModelId } from '@/lib/model-metadata'
import { formatLatencyBound } from '@/lib/utils/format'
import styles from './hybrid-savings.module.css'

const CostComparisonChart = dynamic(() => import('./CostComparisonChart'), {
  ssr: false,
  loading: () => (
    <div className={styles.chartLoading} role="status">
      <Spinner size="md" />
      <span>Preparing comparison chart…</span>
    </div>
  ),
})

const FixedDeploymentChart = dynamic(() => import('./FixedDeploymentChart'), {
  ssr: false,
  loading: () => (
    <div className={styles.chartLoading} role="status">
      <Spinner size="md" />
      <span>Preparing fixed-deployment chart…</span>
    </div>
  ),
})

/**
 * The link's own starting points. A field left at one of these is omitted from
 * a generated link, so the recipient falls back to the same value.
 *
 * `prefix` is deliberately not one of them. Links written before the
 * system-prompt default left it out and meant 0, so every generated link states
 * it explicitly and an opened link without it applies 0 (`absent` below).
 */
const HYBRID_LINK_DEFAULTS: HybridSavingsLinkValues = {
  monthlyInputTokens: DEFAULT_HYBRID_WORKLOAD.monthlyInputTokens,
  monthlyOutputTokens: DEFAULT_HYBRID_WORKLOAD.monthlyOutputTokens,
  averageInputTokens: DEFAULT_HYBRID_WORKLOAD.averageInputTokens,
  averageOutputTokens: DEFAULT_HYBRID_WORKLOAD.averageOutputTokens,
  ttft: 1000,
  tpot: 30,
  concurrency: 1,
  selfHostedCacheReadTokens: 0,
  hostedCacheReadTokens: 0,
  hostedCacheWriteTokens: 0,
  hours: 730,
  peak: 1,
  billingMode: 'scale-to-zero',
  costLens: 'fully-loaded',
}

const formatter = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })
const tokenUsageFormatter = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 2,
})
const collectionDateFormatter = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  timeZone: 'UTC', timeZoneName: 'short',
})
function collectionDate(value: string | null | undefined, fallback = 'Not supplied'): string {
  if (!value) return fallback
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? collectionDateFormatter.format(date) : value
}
function collectionLabel(source: string): string {
  const labels: Record<string, string> = {
    'models.litellm': 'LiteLLM', 'models.openrouter': 'OpenRouter',
    'models.curated': 'Curated',
  }
  return labels[source] ?? source
}
function compactNumber(value: number): string {
  return new Intl.NumberFormat('en-US', {
    notation: 'compact',
    maximumFractionDigits: 2,
  }).format(value)
}

function preciseRate(value: number): string {
  if (value >= 1) return formatter.format(value)
  if (value >= 0.01) return value.toFixed(3)
  return value.toPrecision(3)
}

function hostedOfferKey(model: FrontierModel): string {
  return `${model.provider.trim().toLowerCase()}::${model.id.trim().toLowerCase()}::${model.source ?? ''}`
}

function numberValue(raw: string, fallback = 0): number {
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : fallback
}

function billingModeLabel(mode: CloudBillingMode): string {
  if (mode === 'scale-to-zero') return 'Scale to zero'
  if (mode === 'active-window') return 'Active window'
  return 'Always on'
}

function instanceLabel(provider: string | null | undefined, sku: string | null | undefined): string {
  return provider === 'aws' && sku && !sku.startsWith('EC2 ') ? `EC2 ${sku}` : sku ?? ''
}

function requestCountLabel(value: number | null): string {
  return value === null || !Number.isFinite(value) ? 'Not available' : `${formatter.format(value)}/month`
}

/** Compact per-path sizing evidence and whole-deployment layout for Calculation details. */
function deploymentRows(option: CostOption | undefined, path: InfrastructurePath, unavailable: string): React.ReactNode {
  const candidate = option?.candidate
  const deployment = option?.deployment ?? null
  if (!candidate) {
    return <div><dt>Status</dt><dd>{unavailable}</dd></div>
  }
  const unit = path === 'rented' ? 'instance' : 'server'
  const simulatedGpus = candidate.replicasNeeded * candidate.gpusPerReplica
  return <>
    <div><dt>Configuration</dt><dd>{candidate.label}</dd></div>
    <div><dt>Serving mode</dt><dd>{candidate.referenceMode === 'disagg' ? 'Disaggregated prefill / decode' : 'Aggregate'}</dd></div>
    <div><dt>Simulated deployment</dt><dd>{formatter.format(candidate.replicasNeeded)} {candidate.replicasNeeded === 1 ? 'replica' : 'replicas'} · {formatter.format(simulatedGpus)} {simulatedGpus === 1 ? 'GPU' : 'GPUs'}</dd></div>
    <div><dt>Reference throughput</dt><dd>{formatter.format(candidate.clusterOutputTokensPerSecond)} output tokens/s</dd></div>
    <div><dt>Requested concurrency</dt><dd>{candidate.referenceTargetConcurrency != null ? `${formatter.format(candidate.referenceTargetConcurrency)} concurrent requests` : 'Not supplied'}</dd></div>
    <div><dt>Reported concurrency</dt><dd>{candidate.referenceReportedConcurrency != null ? `${formatter.format(candidate.referenceReportedConcurrency)} concurrent requests` : 'Not supplied'}</dd></div>
    <div><dt>Reference latency</dt><dd>{candidate.referenceTtftMs != null && candidate.referenceTpotMs != null ? `${formatter.format(candidate.referenceTtftMs)} ms TTFT · ${formatter.format(candidate.referenceTpotMs)} ms TPOT` : 'Not supplied'}</dd></div>
    {deployment ? <>
      <div><dt>Required replicas (sizing and demand)</dt><dd>{formatter.format(deployment.requiredReplicas)} · {formatter.format(deployment.requiredGpus)} {deployment.requiredGpus === 1 ? 'GPU' : 'GPUs'}</dd></div>
      <div><dt>Whole {unit}s</dt><dd>{formatter.format(deployment.wholeUnits)} · {formatter.format(deployment.availableReplicaSlots)} replica slots</dd></div>
      <div><dt>Planning capacity</dt><dd>{compactNumber(deployment.planningTokenCapacity)} tokens/month · {deployment.planningCapacityUsedPct === null ? 'usage not available' : `${formatPlanningCapacityUse(deployment.planningCapacityUsedPct)} used`}</dd></div>
      <div><dt>Output capacity</dt><dd>{compactNumber(deployment.planningOutputCapacity)} output tokens/month</dd></div>
      {path === 'rented' && <>
        <div><dt>Effective billing mode</dt><dd>{deployment.effectiveBillingMode ? billingModeLabel(deployment.effectiveBillingMode) : 'Not supplied'}</dd></div>
        <div><dt>Billable instance-hours</dt><dd>{deployment.billableInstanceHours === null ? 'Not supplied' : `${formatter.format(deployment.billableInstanceHours)} / month`}</dd></div>
      </>}
    </> : <div><dt>Deployment</dt><dd>Capacity not available for this configuration</dd></div>}
  </>
}

function NumberField({
  id,
  label,
  value,
  onChange,
  min = 0,
  max,
  step,
  formatWithCommas = false,
  labelHelp,
  unavailable,
}: {
  id: string
  label: string
  value: number
  onChange: (value: number) => void
  min?: number
  max?: number
  step?: number | 'any'
  formatWithCommas?: boolean
  /** A "?" popover beside the label: the field's range, formula or basis. */
  labelHelp?: React.ReactElement
  /** A visible state the value cannot show for itself, such as an unavailable rate. */
  unavailable?: string
}) {
  const displayValue = formatWithCommas
    ? Math.round(value).toLocaleString('en-US')
    : value
  const [draft, setDraft] = React.useState<string | null>(null)

  const commit = () => {
    if (draft === null) return
    const normalized = formatWithCommas ? draft.replace(/,/g, '') : draft
    const parsed = Math.max(numberValue(normalized, min), min)
    onChange(max === undefined ? parsed : Math.min(parsed, max))
    setDraft(null)
  }

  return (
    <FormGroup label={label} fieldId={id} labelHelp={labelHelp}>
      <TextInput
        id={id}
        aria-describedby={unavailable ? `${id}-help` : undefined}
        type={formatWithCommas ? 'text' : 'number'}
        inputMode={formatWithCommas ? 'numeric' : undefined}
        min={min}
        max={max}
        step={step}
        value={draft ?? displayValue}
        onFocus={() => setDraft(String(displayValue))}
        onChange={(_event, raw) => {
          if (formatWithCommas && !/^[\d,]*$/.test(raw)) return
          setDraft(raw)
        }}
        onBlur={commit}
        onKeyDown={event => {
          if (event.key === 'Enter') {
            event.preventDefault()
            event.currentTarget.blur()
          }
        }}
      />
      {unavailable && <p id={`${id}-help`} className={styles.fieldHelp}>{unavailable}</p>}
    </FormGroup>
  )
}

/**
 * Explain why individual GPU systems did not size, naming each system the way
 * the catalogue does and keeping the backend diagnostics one click away.
 */
function SizingFailuresAlert({
  failures,
  gpuOptions,
  outcome,
  targetsNote,
  onReviewTargets,
  onRetry,
}: {
  failures: SizingFailure[]
  gpuOptions: GpuOption[]
  /** Set when no system produced a usable result; absent for a partial run. */
  outcome: SizingFailureSummary | null
  targetsNote: React.ReactNode
  onReviewTargets: () => void
  /** Re-runs only the systems that failed. Absent while sizing cannot start. */
  onRetry?: () => void
}) {
  if (failures.length === 0 && !outcome) return null

  const rows = failures.map(failure => {
    const system = gpuSystemDisplayLabel(failure.systemId, gpuOptions)
    return {
      failure,
      system,
      presented: presentApiError(failure.code, failure.message, {
        failureTitle: 'Sizing failed',
        subject: {
          model: failure.model || null,
          backend: failure.backend ? backendDisplayLabel(failure.backend) : null,
        },
      }),
    }
  })
  const variant = rows.some(row => row.presented.variant === 'danger') ? 'danger' : 'warning'

  return (
    <Alert
      variant={variant}
      isInline
      title={outcome
        ? 'Hardware sizing unavailable'
        : rows.length === 1
          ? 'One GPU system could not be sized'
          : `${rows.length} GPU systems could not be sized`}
      actionLinks={<>
        {outcome?.canReviewTargets && <AlertActionLink onClick={onReviewTargets}>Review sizing targets</AlertActionLink>}
        {onRetry && failures.length > 0 && <AlertActionLink onClick={onRetry}>
          {failures.length === 1 ? 'Retry the failed system' : 'Retry the failed systems'}
        </AlertActionLink>}
      </>}
    >
      {outcome && <>
        <p>{outcome.summary}</p>
        {outcome.canReviewTargets && <p>{targetsNote}</p>}
      </>}
      <ul style={{ margin: '0', paddingLeft: 20, lineHeight: 1.8 }}>
        {rows.map(row => (
          <li key={row.failure.systemId}>
            <strong>{row.system}</strong>: {row.presented.summary}
          </li>
        ))}
      </ul>
      <ExpandableSection toggleText="Technical details">
        {rows.map(row => (
          <div key={row.failure.systemId} style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 12.5, color: 'var(--gc-text-2)', marginBottom: 4 }}>
              {row.system}{row.failure.code ? ` · ${row.failure.code}` : ''}
            </div>
            <pre style={{
              margin: 0,
              padding: '8px 10px',
              background: 'var(--gc-bg-2)',
              borderRadius: 4,
              fontFamily: 'var(--mono)',
              fontSize: 12.5,
              lineHeight: 1.45,
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
              color: 'var(--gc-text-2)',
            }}>
              {row.failure.message}
            </pre>
          </div>
        ))}
      </ExpandableSection>
    </Alert>
  )
}

export default function HybridSavings() {
  // The catalog and saved assumptions can hydrate at different times. Hold
  // the initial card status steady until this page itself has mounted.
  const [sizingControlsReady, setSizingControlsReady] = React.useState(false)
  React.useEffect(() => setSizingControlsReady(true), [])
  const {
    hydrated: settingsHydrated,
    defaultModel,
    inferenceBackend,
    simulator,
    backendVersion,
    preferredCloudProvider,
    pricingSource,
    hfToken,
  } = useSettings()
  const hydrated = sizingControlsReady && settingsHydrated
  const { validatedModelIds, isAvailable: testedModelsAvailable } = useTestedModels()
  const {
    gpuOptions: allGpuOptions,
    modelOptions: allModelOptions,
    simulatorSupport,
    simulators,
    backendOptions,
    modelSpecs,
    isLoading: catalogLoading,
    error: catalogError,
  } = useCatalog()
  const support = simulatorSupport[simulator]
  const modelOptions = support?.models ?? allModelOptions
  const selectedBackend = (support?.backends ?? backendOptions).find(backend => backend.id === inferenceBackend)
  const backendSystemVersions = selectedBackend?.systems
  const hasPerSystemVersions = !!backendSystemVersions && Object.keys(backendSystemVersions).length > 0
  // null is automatic selection; a list is a hardware choice that is never widened.
  const [hardwareScope, setHardwareScope] = React.useState<string[] | null>(null)
  const eligibleGpus = React.useMemo(() => allGpuOptions.filter(gpu =>
    (!support || support.systems.includes(gpu.systemId)) &&
    // A backend can report a version without scoping it per system. Preserve
    // the requested pin and let the API validate it, rather than hiding all GPUs.
    (!backendVersion || !hasPerSystemVersions || (backendVersion === 'current' && selectedBackend?.defaultVersion === 'current'
      ? !!backendSystemVersions?.[gpu.systemId]?.length
      : backendSystemVersions?.[gpu.systemId]?.includes(backendVersion)))),
  [allGpuOptions, support, backendSystemVersions, hasPerSystemVersions, selectedBackend, backendVersion])
  const gpuOptions = React.useMemo(
    () => hardwareScope === null ? eligibleGpus : eligibleGpus.filter(gpu => hardwareScope.includes(gpu.systemId)),
    [eligibleGpus, hardwareScope],
  )
  const backendUnavailable = !!support && !selectedBackend
  const costings = useCostings(hydrated, pricingSource, 'models')
  const infrastructure = useInfrastructureOffers(hydrated)
  const hostedSources = React.useMemo(
    () => Object.entries(costings.health?.sources ?? {})
      .filter(([source]) => pricingSource === 'merged' ? source.startsWith('models.') : source === `models.${pricingSource}`),
    [costings.health, pricingSource],
  )
  const staleCostingSources = hostedSources.filter(([, status]) => status.stale).map(([source]) => source)
  const infrastructureStates = Object.values(infrastructure.sources)
  const costingInputsStale = costings.modelsStale || staleCostingSources.length > 0 || infrastructure.stale ||
    infrastructureStates.some(source => source.state === 'stale') ||
    infrastructure.rented.some(offer => offer.stale) || infrastructure.purchased.some(offer => offer.stale)
  const freshnessSummary = costingInputsStale ? 'Stale · check Cost sources'
    : infrastructure.error || infrastructureStates.some(source => source.state === 'unavailable') ? 'Some sources unavailable · check Cost sources'
      : infrastructureStates.some(source => source.state === 'unconfigured') ? 'Some collectors unconfigured · curated estimates may apply'
        : infrastructureStates.length === 0 ? 'Infrastructure source status unavailable' : 'No stale feed reported'

  const [model, setModel] = React.useState('')
  // Only an explicit model pick should replace the saved default; the automatic
  // starting point must never overwrite it.
  const modelTouched = React.useRef(false)
  // A simulator that reports a complete model catalog cannot price a model
  // outside it. Show that explicitly rather than replacing the selection.
  const modelUnsupported = model !== '' && (support?.modelsExhaustive ?? false) && !modelOptions.includes(model)
  const [monthlyInputTokens, setMonthlyInputTokens] = React.useState(DEFAULT_HYBRID_WORKLOAD.monthlyInputTokens)
  const [monthlyOutputTokens, setMonthlyOutputTokens] = React.useState(DEFAULT_HYBRID_WORKLOAD.monthlyOutputTokens)
  const [averageInputTokens, setAverageInputTokens] = React.useState(DEFAULT_HYBRID_WORKLOAD.averageInputTokens)
  const [averageOutputTokens, setAverageOutputTokens] = React.useState(DEFAULT_HYBRID_WORKLOAD.averageOutputTokens)
  const [workloadMode, setWorkloadMode] = React.useState<'tokens' | 'requests'>('tokens')
  // Bumped when a link names an entry mode, so the page can check the totals it restored.
  const [linkedModeCheck, setLinkedModeCheck] = React.useState(0)
  const [linkedModeNotice, setLinkedModeNotice] = React.useState(false)
  const [workloadChange, setWorkloadChange] = React.useState<{ message: string, undo: () => void } | null>(null)
  // What the workload looked like once the change landed. Any later edit, from
  // any control or an applied link, makes Undo stale: it would also revert it.
  const changeBaseline = React.useRef<{ notice: object, key: string } | null>(null)
  const [targetTtftMs, setTargetTtftMs] = React.useState(1000)
  const [targetTpotMs, setTargetTpotMs] = React.useState(30)
  const [targetConcurrency, setTargetConcurrency] = React.useState(1)
  // Selection follows the committed value, so typing a matching concurrency
  // selects the preset and changing it deselects without extra state.
  const activeConcurrencyPreset = matchConcurrencyPresetKey(getAppConfig().concurrencyPresets, targetConcurrency)
  const [prefixTokens, setPrefixTokens] = React.useState(DEFAULT_WORKLOAD.prefix ?? 0)
  // What the reader's own serving stack reported. It only suggests a prefix:
  // the cached prefix above stays what the sizing request carries.
  const [selfCacheReads, setSelfCacheReads] = React.useState(0)
  const [activeHoursPerMonth, setActiveHoursPerMonth] = React.useState(730)
  const [peakToAverage, setPeakToAverage] = React.useState(1)
  const { assumptions: planningAssumptions, hydrated: assumptionsHydrated } = useCostAssumptions()
  const [costLens, setCostLens] = React.useState<CostLens>('fully-loaded')
  const [cloudBillingMode, setCloudBillingMode] = React.useState<CloudBillingMode>('scale-to-zero')
  const assumptions = React.useMemo<CostAssumptions>(() => ({
    ...planningAssumptions, costLens, cloudBillingMode,
  }), [planningAssumptions, costLens, cloudBillingMode])
  const [rentedSelection, setRentedSelection] = React.useState<string | null>(null)
  const [ownedSelection, setOwnedSelection] = React.useState<string | null>(null)
  const [selectionNotice, setSelectionNotice] = React.useState<string | null>(null)
  const [selectedHostedOfferKey, setSelectedHostedOfferKey] = React.useState<string | null>(null)
  const [hostedCache, setHostedCache] = React.useState({ readTokens: 0, writeTokens: 0 })
  const [apiModel, setApiModel] = React.useState(SAME_API_MODEL)
  const [workloadAdvancedOpen, setWorkloadAdvancedOpen] = React.useState(false)
  const [chartOpen, setChartOpen] = React.useState(false)
  const [chartView, setChartView] = React.useState<'workload' | 'fixed'>('workload')
  const [fixedCapture, setFixedCapture] = React.useState<FixedDeploymentCapture | null>(null)
  const [fixedNotice, setFixedNotice] = React.useState<string | null>(null)
  const [calculationDetailsOpen, setCalculationDetailsOpen] = React.useState(false)
  const { candidates, resultSimulator, isSizing, cancelled, progress, sizingError, sizingFailures, failedSystems, lastSizingSignature, runSizing: sizeConfigurations, cancel } = useHybridSizing(infrastructure, preferredCloudProvider)
  const [modelConfig, setModelConfig] = React.useState<{ model: string; config: Record<string, unknown> } | null>(null)
  const [configLoading, setConfigLoading] = React.useState(false)
  const [configError, setConfigError] = React.useState<string | null>(null)
  React.useEffect(() => {
    if (!hydrated || model || modelOptions.length === 0) return
    const configured = modelOptions.find(id => id === defaultModel)
    const qwenStartingPoint = modelOptions.find(id => normalizeModelId(id) === 'qwen/qwen3-8b')
    const firstPriced = modelOptions.find(id =>
      resolveHostedPricing(id, costings.models, 1, 1).selected !== null,
    )
    setModel(configured ?? qwenStartingPoint ?? firstPriced ?? modelOptions[0])
  }, [hydrated, model, modelOptions, defaultModel, costings.models])

  const modelItems = React.useMemo(() => hydrated ? buildModelItems(modelOptions, modelSpecs, validatedModelIds) : [], [modelOptions, modelSpecs, validatedModelIds, hydrated])
  React.useEffect(() => {
    setModelConfig(null)
    setConfigError(null)
    setConfigLoading(false)
    if (catalogLoading || !needsHfConfig(model, modelOptions)) return
    let cancelled = false
    const timer = setTimeout(async () => {
      setConfigLoading(true)
      try {
        const data = await fetchModelConfig(model, hfToken)
        if (cancelled) return
        if (data.success && data.config) setModelConfig({ model, config: data.config })
        else setConfigError(data.error ?? 'Could not load this model configuration.')
      } catch {
        if (!cancelled) setConfigError('Could not load the model configuration. Check your connection or Hugging Face credentials in Settings.')
      } finally {
        if (!cancelled) setConfigLoading(false)
      }
    }, 500)
    return () => { clearTimeout(timer); cancelled = true }
  }, [model, modelOptions, catalogLoading, hfToken])

  useRememberDefaultModel(
    model,
    modelTouched.current && !modelUnsupported &&
      (modelOptions.includes(model) || modelConfig?.model === model),
  )

  const apiModelItems = React.useMemo(() => buildApiModelItems(costings.models, model), [costings.models, model])
  const standardHostedOffers = React.useMemo(() => costings.models.filter(isStandardTokenOffer), [costings.models])
  const hostedComparisonModel = apiModel === SAME_API_MODEL ? model : apiModel
  const requestShape = React.useMemo(() => ({ averageInputTokens, averageOutputTokens }), [averageInputTokens, averageOutputTokens])
  const hostedPricing = React.useMemo(
    () => resolveHostedPricing(
      hostedComparisonModel,
      standardHostedOffers,
      monthlyInputTokens,
      monthlyOutputTokens,
      requestShape,
    ),
    [hostedComparisonModel, standardHostedOffers, monthlyInputTokens, monthlyOutputTokens, requestShape],
  )
  const hostedProviderOffers = hostedPricing.providerMatches
  const hostedModel = selectedHostedOfferKey === null ? hostedProviderOffers[0] ?? null
    : hostedProviderOffers.find(offer => hostedOfferKey(offer) === selectedHostedOfferKey) ?? null
  const baseHostedPrice = React.useMemo(
    () => {
      const price = hostedModel ? hostedPriceForWorkload(hostedModel, requestShape) : null
      return price && hostedModel ? { ...price, label: `${hostedOfferLabel(hostedModel)} hosted API` } : null
    },
    [hostedModel, requestShape],
  )
  const effectiveHostedOfferKey = hostedModel ? hostedOfferKey(hostedModel) : null
  const cacheOfferKey = JSON.stringify([hostedComparisonModel, effectiveHostedOfferKey])
  const [cacheInputOfferKey, setCacheInputOfferKey] = React.useState(cacheOfferKey)
  const hasCacheUsage = hostedCache.readTokens > 0 || hostedCache.writeTokens > 0
  const [hostedCacheReset, setHostedCacheReset] = React.useState(false)
  const currentHostedCache = React.useMemo(() => cacheInputOfferKey === cacheOfferKey
    ? hostedCache : { readTokens: 0, writeTokens: 0 }, [cacheInputOfferKey, cacheOfferKey, hostedCache])
  // Counts that arrive in a shared view belong to whichever offer the view
  // resolves to once prices load, so the first offer key they meet is adopted
  // instead of treated as a change of offer.
  const linkedCachePending = React.useRef(false)
  const [linkedCacheDiscarded, setLinkedCacheDiscarded] = React.useState(false)
  const applyLinkedCache = (field: 'readTokens' | 'writeTokens', value: number, namesOffer: boolean) => {
    if (value > 0 && !namesOffer) {
      setLinkedCacheDiscarded(true)
      return
    }
    if (value > 0) setLinkedCacheDiscarded(false)
    linkedCachePending.current = true
    setHostedCache(previous => ({ ...previous, [field]: value }))
  }
  React.useEffect(() => {
    if (cacheInputOfferKey === cacheOfferKey) {
      // The offer the counts belong to is already the resolved one, so there is
      // nothing left to adopt; the next change of offer is a real change.
      if (linkedCachePending.current && effectiveHostedOfferKey !== null) linkedCachePending.current = false
      return
    }
    if (linkedCachePending.current) {
      if (effectiveHostedOfferKey !== null) {
        linkedCachePending.current = false
        setCacheInputOfferKey(cacheOfferKey)
      }
      return
    }
    if (hasCacheUsage) setHostedCacheReset(true)
    setHostedCache({ readTokens: 0, writeTokens: 0 })
    setCacheInputOfferKey(cacheOfferKey)
  }, [cacheInputOfferKey, cacheOfferKey, hasCacheUsage, effectiveHostedOfferKey, hostedCache])
  React.useEffect(() => {
    // Prices that have not arrived yet cannot say the choice is gone.
    if (costings.isLoading) return
    if (selectedHostedOfferKey && !hostedProviderOffers.some(offer => hostedOfferKey(offer) === selectedHostedOfferKey)) {
      setSelectedHostedOfferKey(null)
      // Counts that came with a link belong to the offer it named. If that offer
      // is no longer listed they price nothing, so they are not applied to
      // whichever offer resolves instead.
      if (linkedCachePending.current) {
        linkedCachePending.current = false
        if (hasCacheUsage) setHostedCacheReset(true)
        setHostedCache({ readTokens: 0, writeTokens: 0 })
      }
    }
  }, [costings.isLoading, hostedProviderOffers, selectedHostedOfferKey, hasCacheUsage])
  const cachePricing = React.useMemo(() => baseHostedPrice
    ? applyHostedCachePricing(baseHostedPrice, monthlyInputTokens, currentHostedCache) : null,
  [baseHostedPrice, monthlyInputTokens, currentHostedCache])
  const hostedPrice = cachePricing?.price ?? null
  const cachePricingApplied = hostedPrice?.cachePricing !== undefined
  const apiModelSelector = <ComboBox id="hybrid-api-model" label="API model"
    value={apiModel} items={apiModelItems} portalMenu
    onChange={value => { setApiModel(value || SAME_API_MODEL); setSelectedHostedOfferKey(null) }} />
  const workloadPresets = hydrated ? [DEFAULT_WORKLOAD, ...getAppConfig().workloadPresets] : [DEFAULT_WORKLOAD]
  const workload = React.useMemo<HybridWorkload>(() => ({
    monthlyInputTokens,
    monthlyOutputTokens,
    averageInputTokens,
    averageOutputTokens,
    activeHoursPerMonth,
    peakToAverage,
  }), [
    monthlyInputTokens,
    monthlyOutputTokens,
    averageInputTokens,
    averageOutputTokens,
    activeHoursPerMonth,
    peakToAverage,
  ])
  const facts = React.useMemo(() => workloadFacts(workload), [workload])
  const requestMix = React.useMemo(() => analyzeRequestMix(workload), [workload])
  const selfCacheSuggestion = React.useMemo(
    () => estimateSelfHostedPrefix(selfCacheReads, requestMix), [selfCacheReads, requestMix],
  )
  const activePreset = matchRequestShapePreset(
    { averageInputTokens, averageOutputTokens },
    workloadPresets,
    prefixTokens,
  )
  const reconcileOptions = React.useMemo(() => reconciliationOptions(workload, prefixTokens), [workload, prefixTokens])
  const monthlyRequests = requestsOf(workload)
  // Conflicting totals imply two request counts, so the summary gives both
  // rather than presenting one as settled.
  const requestSummary = requestMix.sizingRequests === null
    ? 'no requests'
    : requestMix.twoSided && !requestMix.aligned && requestMix.inputImpliedRequests !== null && requestMix.outputImpliedRequests !== null
      ? `${compactNumber(Math.min(requestMix.inputImpliedRequests, requestMix.outputImpliedRequests))}–${compactNumber(requestMix.sizingRequests)} requests/month (totals disagree; sizing uses ${compactNumber(requestMix.sizingRequests)})`
      : `about ${compactNumber(requestMix.sizingRequests)} requests/month`
  const outputShare = workloadOutputShare(workload)
  const hasOutput = facts.monthlyOutputTokens > 0
  const invalidWorkload =
    facts.monthlyTokens <= 0 ||
    facts.monthlyTokens > HYBRID_PLANNING_HORIZON_TOKENS ||
    ![monthlyInputTokens, monthlyOutputTokens, activeHoursPerMonth, peakToAverage, targetTtftMs, targetTpotMs].every(Number.isFinite) ||
    monthlyInputTokens < 0 || monthlyOutputTokens < 0 ||
    !Number.isSafeInteger(averageInputTokens) || averageInputTokens <= 0 ||
    !Number.isSafeInteger(averageOutputTokens) || averageOutputTokens <= 0 ||
    activeHoursPerMonth < 1 ||
    activeHoursPerMonth > assumptions.hoursPerMonth ||
    peakToAverage < 1 ||
    targetTtftMs <= 0 ||
    targetTpotMs <= 0 ||
    targetConcurrency < 1 ||
    !Number.isSafeInteger(targetConcurrency) ||
    prefixTokens < 0 ||
    !Number.isSafeInteger(prefixTokens) ||
    prefixTokens > averageInputTokens

  // Only inputs that change simulator requests belong in this signature.
  // Demand-only changes (monthly volumes, processing hours, peak) rescale
  // existing validated results, and prices never invalidate them.
  const sizingSignature = React.useMemo(() => JSON.stringify({
    model,
    modelConfig: modelConfig?.model === model ? modelConfig.config : null,
    averageInputTokens,
    averageOutputTokens,
    targetTtftMs,
    targetTpotMs,
    targetConcurrency,
    prefixTokens,
    inferenceBackend,
    simulator,
    backendVersion,
    gpuSystems: gpuOptions.map(gpu => gpu.systemId),
  }), [
    model,
    modelConfig,
    averageInputTokens,
    averageOutputTokens,
    targetTtftMs,
    targetTpotMs,
    targetConcurrency,
    prefixTokens,
    inferenceBackend,
    simulator,
    backendVersion,
    gpuOptions,
  ])
  const isStale = lastSizingSignature !== null && lastSizingSignature !== sizingSignature
  const hasCurrentSizingRun = lastSizingSignature === sizingSignature
  const comparison = React.useMemo(() => {
    // Do not show the result cards before Calculate or for superseded inputs.
    // A valid partial estimate can appear before the rest of the catalog finishes.
    if (invalidWorkload || !hasCurrentSizingRun || (isSizing && candidates.length === 0)) return null
    const result = calculateHybridComparison(workload, hostedPrice, candidates, assumptions, { rented: rentedSelection, owned: ownedSelection })
    return result.options.length > 0 ? result : null
  }, [workload, hostedPrice, candidates, assumptions, hasCurrentSizingRun, isSizing, invalidWorkload, rentedSelection, ownedSelection])
  const hostedOption = comparison?.options.find(option => option.key === 'hosted')
  const rentedOption = comparison?.options.find(option => option.key === 'rented')
  const ownedOption = comparison?.options.find(option => option.key === 'owned')

  const comparisonSummary = React.useMemo(
    () => summarizeComparison(comparison?.options ?? [], { hosted: hostedComparisonModel || undefined, selfManaged: model || undefined }),
    [comparison, hostedComparisonModel, model],
  )
  const saveDisabledReason = hybridSaveDisabledReason({ hasComparison: comparison !== null, isSizing, isStale })
  const buildSavedEntry = (): HybridSavedEntry | null => {
    const link = shared.build()
    if (!comparison || !link) return null
    return buildHybridSavedEntry({
      id: newComparisonId(), savedAt: new Date().toISOString(), link,
      model, hostedModel: hostedComparisonModel || null, hostedOffer: hostedModel ? hostedOfferLabel(hostedModel) : null,
      simulator: resultSimulator ?? simulator, backend: inferenceBackend || null, backendVersion: backendVersion || null,
      workload: {
        monthlyInputTokens, monthlyOutputTokens, averageInputTokens, averageOutputTokens, activeHoursPerMonth, peakToAverage,
        peakRequestsPerSecond: facts.peakRequestsPerSecond, prefixTokens, targetTtftMs, targetTpotMs, targetConcurrency,
      },
      costView: assumptions.costLens, billingMode: assumptions.cloudBillingMode,
      analysisMonths: assumptions.analysisMonths, planningCapacityUsePct: assumptions.planningCapacityUsePct,
      hardware: { chosen: hardwareScope !== null, systems: hardwareScope ?? [] },
      counts, pricesStale: costingInputsStale, options: comparison.options, lowest: comparison.cheapest?.key ?? null,
    })
  }
  // The self-managed option to carry into Recommend: the cheaper of the two that were priced.
  const handoffOption = [rentedOption, ownedOption]
    .filter((option): option is CostOption => option !== undefined && option.candidate !== null)
    .sort((a, b) => a.monthlyCost - b.monthlyCost)[0]
  const handoff = handoffOption?.candidate ? recommendHandoff({
    model, systemId: handoffOption.candidate.systemId, isl: averageInputTokens, osl: averageOutputTokens,
    ttftMs: targetTtftMs, tpotMs: targetTpotMs, prefixTokens, peakRequestsPerSecond: facts.peakRequestsPerSecond,
    simulator: resultSimulator ?? simulator, backend: inferenceBackend, backendVersion: backendVersion || null,
  }) : null
  const rentedOptions = React.useMemo(() => infrastructureOptionsAtVolume('rented', workload, candidates, assumptions, facts.monthlyTokens), [workload, candidates, assumptions, facts.monthlyTokens])
  const ownedOptions = React.useMemo(() => infrastructureOptionsAtVolume('owned', workload, candidates, assumptions, facts.monthlyTokens), [workload, candidates, assumptions, facts.monthlyTokens])
  React.useEffect(() => {
    if (lastSizingSignature !== null && !sizingError) setSelectionNotice(null)
  }, [lastSizingSignature, sizingError])
  React.useEffect(() => {
    // Do not erase a valid manual choice while a new sizing run is in progress.
    if (isSizing || isStale || infrastructure.isLoading || lastSizingSignature === null) return
    const reset: string[] = []
    if (rentedSelection && !rentedOptions.some(option => option.candidate && infrastructureCandidateKey(option.candidate, 'rented') === rentedSelection)) {
      setRentedSelection(null)
      reset.push('rented offer')
    }
    if (ownedSelection && !ownedOptions.some(option => option.candidate && infrastructureCandidateKey(option.candidate, 'owned') === ownedSelection)) {
      setOwnedSelection(null)
      reset.push('server configuration')
    }
    if (reset.length) setSelectionNotice(`The selected ${reset.join(' and ')} ${reset.length === 1 ? 'is' : 'are'} no longer eligible. Returned to automatic selection.`)
  }, [isSizing, isStale, infrastructure.isLoading, lastSizingSignature, rentedSelection, ownedSelection, rentedOptions, ownedOptions])

  // Fixed-deployment exploration. The basis signature covers every input the
  // captured physical deployment depends on; prices, cost view and financial
  // assumptions are deliberately excluded so they reprice the same hardware.
  const fixedBasisSignature = React.useMemo(() => JSON.stringify({
    monthlyInputTokens,
    monthlyOutputTokens,
    averageInputTokens,
    averageOutputTokens,
    targetTtftMs,
    targetTpotMs,
    targetConcurrency,
    prefixTokens,
    activeHoursPerMonth,
    peakToAverage,
    planningCapacityUsePct: planningAssumptions.planningCapacityUsePct,
    model,
    modelConfig: modelConfig?.model === model ? modelConfig.config : null,
    simulator,
    inferenceBackend,
    backendVersion,
    rentedSelection,
    ownedSelection,
  }), [
    monthlyInputTokens, monthlyOutputTokens, averageInputTokens, averageOutputTokens,
    targetTtftMs, targetTpotMs, targetConcurrency, prefixTokens, activeHoursPerMonth,
    peakToAverage, planningAssumptions.planningCapacityUsePct, model, modelConfig,
    simulator, inferenceBackend, backendVersion, rentedSelection, ownedSelection,
  ])
  const enterFixedView = (path?: InfrastructurePath) => {
    const chosen = path ?? (rentedOption?.deployment ? 'rented' : 'owned')
    const option = chosen === 'rented' ? rentedOption : ownedOption
    // Automatic selection is resolved to the configuration actually chosen.
    const capture = option ? captureFixedDeployment(chosen, option, fixedBasisSignature) : null
    setFixedCapture(capture)
    if (capture) {
      setChartView('fixed')
      setFixedNotice(null)
    } else {
      // Unreachable through the controls (the Fixed deployment option is
      // disabled without a freezable deployment); kept as a defensive guard
      // with an accurate cause.
      setChartView('workload')
      setFixedNotice('Fixed deployment needs an eligible hardware configuration with modeled capacity.')
    }
  }
  const fixedCandidate = React.useMemo(() => {
    if (!fixedCapture) return null
    return candidates.find(entry => infrastructureCandidateKey(entry, fixedCapture.path) === fixedCapture.candidateKey) ?? null
  }, [fixedCapture, candidates])
  const fixedSamples = React.useMemo(() => {
    if (chartView !== 'fixed' || !fixedCapture || !fixedCandidate) return []
    return fixedDeploymentSamples(workload, hostedPrice, assumptions, fixedCandidate, fixedCapture)
  }, [chartView, fixedCapture, fixedCandidate, hostedPrice, workload, assumptions])
  // Current usage of the FROZEN deployment, not of whatever the automatic
  // selection currently ranks cheapest: a reprice-only change can re-rank the
  // automatic choice while the capture stays valid.
  const fixedCurrentCapacityUsedPct = fixedCapture && fixedCapture.planningTokenCapacity > 0
    ? Math.min(facts.monthlyTokens / fixedCapture.planningTokenCapacity * 100, 100)
    : null
  React.useEffect(() => {
    if (chartView !== 'fixed') return
    // Stay while the captured configuration still resolves among the sized
    // candidates and the basis signature is unchanged. Reprice-only changes
    // (prices, cost view, financial assumptions) may re-rank the automatic
    // selection without invalidating the capture; a refreshed offer that
    // changes the physical layout or availability changes the candidate key,
    // so the capture stops resolving and the view exits.
    if (fixedCapture && fixedCapture.basisSignature === fixedBasisSignature && fixedCandidate) return
    setChartView('workload')
    setFixedCapture(null)
    setFixedNotice('The fixed configuration is no longer available. Showing the workload forecast.')
  }, [chartView, fixedCapture, fixedBasisSignature, fixedCandidate])

  const rentedReadyGpus = React.useMemo(() => gpuOptions.filter(gpu => (
    hasRentedCloudOffer(infrastructure.rented, gpu.systemId)
  )), [gpuOptions, infrastructure.rented])
  const purchaseReadyGpus = React.useMemo(() => gpuOptions.filter(gpu => (
    hasServerPurchaseConfiguration(infrastructure.purchased, gpu.systemId)
  )), [gpuOptions, infrastructure.purchased])
  const priceReadyGpus = React.useMemo(() => gpuOptions.filter(gpu => (
    rentedReadyGpus.some(candidate => candidate.systemId === gpu.systemId) ||
    purchaseReadyGpus.some(candidate => candidate.systemId === gpu.systemId)
  )), [gpuOptions, rentedReadyGpus, purchaseReadyGpus])
  const sizedSystemIds = React.useMemo(
    () => new Set(candidates.map(candidate => candidate.systemId)),
    [candidates],
  )
  const sizedSystemCount = sizedSystemIds.size
  const pricedSystemIds = React.useMemo(() => new Set(candidates
    .filter(candidate => candidate.cloudHourlyCostPerInstance !== null || candidate.purchasePricePerReplica !== null)
    .map(candidate => candidate.systemId)), [candidates])
  const failedSystemIds = React.useMemo(() => new Set(sizingFailures.map(failure => failure.systemId)), [sizingFailures])
  const counts = evaluationCounts({
    evaluatedSystemIds: gpuOptions.map(gpu => gpu.systemId), sizedSystemIds, pricedSystemIds, failedSystemIds,
  })
  const unpricedSystemIds = [...sizedSystemIds].filter(id => !pricedSystemIds.has(id) && gpuOptions.some(gpu => gpu.systemId === id))
  const unfinishedSystemIds = gpuOptions.map(gpu => gpu.systemId)
    .filter(id => !sizedSystemIds.has(id) && !failedSystemIds.has(id))

  // Request mode derives the totals from the request count, so they cannot
  // disagree. A link that names request mode with totals that do disagree
  // (hand-edited, or from a different shape) is shown as the totals it carries,
  // in token mode, where a disagreement is kept as entered and explained.
  const checkedLinkedMode = React.useRef(0)
  React.useEffect(() => {
    if (linkedModeCheck === 0 || checkedLinkedMode.current === linkedModeCheck) return
    checkedLinkedMode.current = linkedModeCheck
    if (workloadMode === 'requests' && requestMix.twoSided && !requestMix.aligned) {
      setWorkloadMode('tokens')
      setLinkedModeNotice(true)
    }
  }, [linkedModeCheck, workloadMode, requestMix])
  const workloadKey = JSON.stringify([monthlyInputTokens, monthlyOutputTokens, averageInputTokens, averageOutputTokens, prefixTokens, workloadMode])
  React.useEffect(() => {
    if (!workloadChange) { changeBaseline.current = null; return }
    // A new notice replaces the old one, so the baseline belongs to the notice.
    if (changeBaseline.current?.notice !== workloadChange) { changeBaseline.current = { notice: workloadChange, key: workloadKey }; return }
    if (changeBaseline.current.key !== workloadKey) setWorkloadChange(null)
  }, [workloadChange, workloadKey])

  /** Make a change the user did not type, remember how to take it back, and say what happened. */
  const changeWorkload = (message: string, apply: () => void) => {
    const saved = { monthlyInputTokens, monthlyOutputTokens, averageInputTokens, averageOutputTokens, prefixTokens, workloadMode }
    apply()
    setWorkloadChange({
      message,
      undo: () => {
        setMonthlyInputTokens(saved.monthlyInputTokens)
        setMonthlyOutputTokens(saved.monthlyOutputTokens)
        setAverageInputTokens(saved.averageInputTokens)
        setAverageOutputTokens(saved.averageOutputTokens)
        setPrefixTokens(saved.prefixTokens)
        setWorkloadMode(saved.workloadMode)
        setWorkloadChange(null)
      },
    })
  }

  const setMonthlyRequests = (requests: number) => {
    const totals = totalsForRequests(requests, averageInputTokens, averageOutputTokens)
    setMonthlyInputTokens(totals.monthlyInputTokens)
    setMonthlyOutputTokens(totals.monthlyOutputTokens)
  }
  // In request mode the totals follow the request shape, so the request count
  // the user entered survives an edit to either average.
  const changeAverageInput = (value: number) => {
    setWorkloadChange(null)
    if (workloadMode === 'requests') setMonthlyInputTokens(totalsForRequests(monthlyRequests, value, 0).monthlyInputTokens)
    setAverageInputTokens(value)
  }
  const changeAverageOutput = (value: number) => {
    setWorkloadChange(null)
    if (workloadMode === 'requests') setMonthlyOutputTokens(totalsForRequests(monthlyRequests, 0, value).monthlyOutputTokens)
    setAverageOutputTokens(value)
  }

  const chooseWorkloadMode = (mode: 'tokens' | 'requests') => {
    setLinkedModeNotice(false)
    if (mode === workloadMode) return
    if (mode === 'tokens') {
      setWorkloadChange(null)
      setWorkloadMode('tokens')
      return
    }
    const totals = totalsForRequests(monthlyRequests, averageInputTokens, averageOutputTokens)
    const changed = monthlyRequests > 0 &&
      (totals.monthlyInputTokens !== monthlyInputTokens || totals.monthlyOutputTokens !== monthlyOutputTokens)
    if (!changed) {
      setWorkloadMode('requests')
      return
    }
    changeWorkload(
      `Monthly tokens now follow ${formatter.format(monthlyRequests)} ${monthlyRequests === 1 ? 'request' : 'requests'} a month, the count sizing already used. ` +
      `Input ${formatter.format(monthlyInputTokens)} → ${formatter.format(totals.monthlyInputTokens)}; ` +
      `output ${formatter.format(monthlyOutputTokens)} → ${formatter.format(totals.monthlyOutputTokens)}.`,
      () => {
        setWorkloadMode('requests')
        setMonthlyInputTokens(totals.monthlyInputTokens)
        setMonthlyOutputTokens(totals.monthlyOutputTokens)
      },
    )
  }

  const reconcile = (option: ReconcileOption) => {
    if (option.to === null) return
    const revised = analyzeRequestMix({ ...workload, [option.field]: option.to })
    changeWorkload(
      `Changed ${option.label.toLowerCase()} from ${formatter.format(option.from)} to ${formatter.format(option.to)} ${option.unit}. ` +
      `Both sides now imply about ${formatter.format(revised.sizingRequests ?? 0)} requests a month.`,
      () => {
        if (option.field === 'averageInputTokens') setAverageInputTokens(option.to!)
        else if (option.field === 'averageOutputTokens') setAverageOutputTokens(option.to!)
        else if (option.field === 'monthlyInputTokens') setMonthlyInputTokens(option.to!)
        else setMonthlyOutputTokens(option.to!)
      },
    )
  }

  const applyProfile = (profile: WorkloadPreset) => {
    const shape = `${formatter.format(profile.isl)} input / ${formatter.format(profile.osl)} output tokens per request`
    const apply = () => {
      setAverageInputTokens(profile.isl)
      setAverageOutputTokens(profile.osl)
      setPrefixTokens(profile.prefix ?? 0)
    }
    if (workloadMode === 'requests') {
      const totals = totalsForRequests(monthlyRequests, profile.isl, profile.osl)
      changeWorkload(
        `Set to ${profile.label}: ${shape}. Monthly tokens recalculated for ${formatter.format(monthlyRequests)} requests a month: ` +
        `${formatter.format(totals.monthlyInputTokens)} input, ${formatter.format(totals.monthlyOutputTokens)} output.`,
        () => { apply(); setMonthlyInputTokens(totals.monthlyInputTokens); setMonthlyOutputTokens(totals.monthlyOutputTokens) },
      )
    } else {
      const revised = analyzeRequestMix({ ...workload, averageInputTokens: profile.isl, averageOutputTokens: profile.osl })
      const kept = revised.twoSided && !revised.aligned && revised.inputImpliedRequests !== null && revised.outputImpliedRequests !== null
        ? `they now imply ${formatter.format(revised.inputImpliedRequests)} requests from the input side and ${formatter.format(revised.outputImpliedRequests)} from the output side`
        : `they imply about ${formatter.format(revised.sizingRequests ?? 0)} requests a month`
      changeWorkload(`Set to ${profile.label}: ${shape}. Your monthly token totals are unchanged; ${kept}.`, apply)
    }
    setWorkloadAdvancedOpen(true)
  }

  const applyConcurrencyPreset = (preset: ConcurrencyPreset) => {
    setTargetConcurrency(preset.concurrency)
  }

  /**
   * `retry` re-runs only the systems that failed and keeps the rest. `force`
   * discards a cancelled run and sizes every system again.
   */
  const runSizing = (retry = false, force = false) => {
    // Performance inputs are unchanged: reuse the validated results instead of
    // repeating simulator requests (demand-only edits already rescaled them).
    if (!retry && !force && !cancelled && lastSizingSignature === sizingSignature && !sizingError && candidates.length > 0) {
      setSelectionNotice(null)
      return
    }
    // A priced system can fill a card as soon as it completes. Give it a
    // head start without skipping unpriced systems or changing the workload.
    const pricedPaths = new Map<string, number>()
    for (const gpu of [...rentedReadyGpus, ...purchaseReadyGpus]) {
      pricedPaths.set(gpu.systemId, (pricedPaths.get(gpu.systemId) ?? 0) + 1)
    }
    const orderedGpus = [...gpuOptions].sort((a, b) => (pricedPaths.get(b.systemId) ?? 0) - (pricedPaths.get(a.systemId) ?? 0))
    // A retry sizes every system that has no result: the ones that failed and,
    // after a cancelled run, the ones that never finished.
    const retrySystems = retry
      ? gpuOptions.filter(gpu => !sizedSystemIds.has(gpu.systemId)).map(gpu => gpu.systemId)
      : undefined
    sizeConfigurations({
      signature: sizingSignature, model, backend: inferenceBackend, simulator, backendVersion,
      searchStrategy: support?.recommendSearch ?? 'windowed',
      averageInputTokens, averageOutputTokens, targetTtftMs, targetTpotMs,
      targetConcurrency, prefixTokens,
      gpuOptions: orderedGpus,
      ...(modelConfig?.model === model ? { modelConfig: modelConfig.config } : {}),
    }, retrySystems)
  }

  const sizingBlockedReason = !hydrated ? 'Loading sizing inputs…'
    : !assumptionsHydrated ? 'Loading cost assumptions…'
    : invalidWorkload ? 'Review the workload inputs.'
    : catalogLoading ? 'Loading the GPU catalog…'
    : backendUnavailable ? 'Choose a supported backend in Settings.'
    : !model ? 'Select a model to size hardware.'
    : modelUnsupported ? 'Choose a model supported by the selected simulator.'
    : configLoading ? 'Loading the model configuration…'
    : needsHfConfig(model, modelOptions) && modelConfig?.model !== model
      ? configError ? 'The model configuration could not be loaded.' : 'Waiting for the model configuration…'
    : hardwareScope !== null && hardwareScope.length === 0 ? 'Choose at least one system to evaluate, or switch the hardware back to Automatic.'
    : gpuOptions.length === 0 ? catalogError ? 'The GPU catalog could not be loaded.'
      : hardwareScope !== null ? 'None of the systems you chose is supported by the selected simulator and backend. Change the selection or switch to Automatic.'
      : 'No GPU systems support the selected simulator and backend settings.'
    : null
  const canCalculate = !isSizing && sizingBlockedReason === null
  const currentSizingError = isStale ? null : sizingError
  const hardwareUnavailable = (path: InfrastructurePath) => {
    if (!hasCurrentSizingRun) return 'Calculate to see an estimate for the current inputs.'
    if (isSizing) return `Sizing hardware… ${progress.completed} of ${progress.total} GPU systems checked.`
    if (currentSizingError) return 'No hardware configuration was verified for this workload.'
    if (infrastructure.isLoading) return 'Sizing complete. Loading hardware prices…'
    if (infrastructure.error) return 'Hardware pricing is unavailable. Check Cost sources.'
    return path === 'rented'
      ? 'No sized configuration has an eligible complete cloud offer.'
      : 'No sized configuration has an eligible complete-server purchase price.'
  }

  // One row per link field: what this view exports and what an incoming link
  // applies. The table is total over the fields this page owns, so a new
  // parameter fails to compile until it is bound here.
  const shared = useSharedView(hybridSavingsLink, {
    fields: defineAccessors(hybridSavingsLink, {
      model: { read: () => model || undefined, write: setModel },
      // An unchanged API model means "the same model as the hosted one".
      apiModel: { read: () => (apiModel !== SAME_API_MODEL ? apiModel : undefined), write: setApiModel },
      monthlyInputTokens: {
        read: () => monthlyInputTokens,
        write: (value) => setMonthlyInputTokens(value),
      },
      monthlyOutputTokens: {
        read: () => monthlyOutputTokens,
        write: (value) => setMonthlyOutputTokens(value),
      },
      workloadMode: {
        read: () => (workloadMode === 'requests' ? 'requests' : undefined),
        write: (value) => { setWorkloadMode(value); setLinkedModeNotice(false); setLinkedModeCheck(check => check + 1) },
      },
      averageInputTokens: {
        read: () => averageInputTokens,
        write: (value) => setAverageInputTokens(value),
      },
      averageOutputTokens: {
        read: () => averageOutputTokens,
        write: (value) => setAverageOutputTokens(value),
      },
      ttft: { read: () => targetTtftMs, write: (value) => setTargetTtftMs(value) },
      tpot: { read: () => targetTpotMs, write: (value) => setTargetTpotMs(value) },
      concurrency: { read: () => targetConcurrency, write: (value) => setTargetConcurrency(value) },
      hardware: {
        read: () => (hardwareScope !== null && hardwareScope.length > 0 ? hardwareScope.join(',') : undefined),
        write: (value) => setHardwareScope(value ? value.split(',').filter(Boolean) : null),
      },
      prefix: { read: () => prefixTokens, write: (value) => setPrefixTokens(value) },
      selfHostedCacheReadTokens: { read: () => selfCacheReads, write: (value) => setSelfCacheReads(value) },
      hostedOffer: {
        read: () => (selectedHostedOfferKey !== null || hasCacheUsage ? effectiveHostedOfferKey ?? undefined : undefined),
        write: (value) => setSelectedHostedOfferKey(value || null),
      },
      // Counts price a particular offer, so a link that names none cannot say
      // which tariffs they belong to and they are not applied.
      hostedCacheReadTokens: {
        read: () => currentHostedCache.readTokens,
        write: (value, linked) => applyLinkedCache('readTokens', value, !!linked.hostedOffer),
      },
      hostedCacheWriteTokens: {
        read: () => currentHostedCache.writeTokens,
        write: (value, linked) => applyLinkedCache('writeTokens', value, !!linked.hostedOffer),
      },
      hours: { read: () => activeHoursPerMonth, write: (value) => setActiveHoursPerMonth(value) },
      peak: { read: () => peakToAverage, write: (value) => setPeakToAverage(value) },
      billingMode: { read: () => cloudBillingMode, write: (value) => setCloudBillingMode(value) },
      costLens: { read: () => costLens, write: (value) => setCostLens(value) },
    }),
    // A shared view applies after settings and the catalogs have settled, so
    // the page's automatic starting model cannot replace the linked one.
    // Nothing is persisted and no calculation is triggered.
    ready: hydrated && assumptionsHydrated && !catalogLoading,
    defaults: HYBRID_LINK_DEFAULTS,
    // A link that predates the system-prompt default described a cold request.
    absent: { workloadMode: 'tokens', hardware: '', prefix: 0, hostedOffer: '', selfHostedCacheReadTokens: 0, hostedCacheReadTokens: 0, hostedCacheWriteTokens: 0 },
    provenance: {
      simulator: simulator || undefined,
      backend: inferenceBackend,
      backendVersion: backendVersion || undefined,
    },
  })
  const linkWarnings = shared.warnings

  // A link generated with another simulator is never switched silently. The
  // reader's own simulator keeps producing the numbers until they accept the
  // shared one for this view; saved settings are never touched.
  const { sharedSimulator, acceptSharedSimulator } = useLinkProvenance(
    () => shared.parsed?.values ?? null,
    hydrated && assumptionsHydrated && !catalogLoading,
  )

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16 }}>
          <div>
            <h1 className="gc-page-title">Hybrid savings</h1>
            <p className={styles.subtitle}>
              Compare inference costs: a hosted API, rented GPU instances and purchased servers, each priced separately at your monthly volume. It does not model splitting traffic between them.
            </p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 'none' }}>
            <CopyLinkButton getUrl={shared.build} />
            <TourButton />
          </div>
        </div>
      </header>

      {linkWarnings.length > 0 && <WarningPanel warnings={linkWarnings} />}

      {sharedSimulator && (
        <SharedViewProvenance
          sharedSimulator={sharedSimulator}
          currentSimulator={simulator}
          simulators={simulators}
          onUseShared={acceptSharedSimulator}
        />
      )}

      {(catalogError || costings.error) && (
        <Alert title="Some shared data could not be loaded" variant="warning" isInline>
          {catalogError ?? costings.error}. Refresh the page or check the Cost sources page before using the result.
        </Alert>
      )}
      {(infrastructure.error || infrastructure.rejectedRecords > 0) && <Alert title="Infrastructure pricing needs attention" variant="warning" isInline>
        {infrastructure.error ?? `${infrastructure.rejectedRecords} incomplete or duplicate pricing records were excluded.`}
        {infrastructure.stale && ' Showing the last successfully loaded snapshot; prices may be stale.'}
      </Alert>}
      {selectionNotice && <Alert title="Hardware selection updated" variant="info" isInline
        actionClose={<AlertActionCloseButton onClose={() => setSelectionNotice(null)} />}>{selectionNotice}</Alert>}
      {backendUnavailable && <Alert title="Selected backend unavailable" variant="warning" isInline>
        This simulator does not support the backend selected in Settings. Choose a supported backend there to calculate.
      </Alert>}
      {modelUnsupported && <Alert title="Model not supported by the selected simulator" variant="danger" isInline>
        {model} is not in the {support ? support.label : 'selected simulator'} model catalog, which lists every model it can price.
        Choose a catalog model or switch simulators in Settings.
      </Alert>}

      <Form noValidate onSubmit={event => { event.preventDefault(); if (canCalculate) void runSizing() }} data-tour="workload">
        <Card className={styles.inputCard}>
          <CardBody>
            <h2>Model and workload</h2>
            <div className={workloadMode === 'requests' ? `${styles.inputGrid} ${styles.inputGridRequests}` : styles.inputGrid}>
              <div className={styles.modelField}>
                <ComboBox id="hybrid-model" value={model} onChange={(value, source) => { modelTouched.current = source === 'user'; setModel(value) }} items={modelItems}
                  allowCustom supportedModels={testedModelsAvailable ? validatedModelIds : undefined} hfToken={hfToken}
                  labelHelp={<FieldHelp label="Model" body="Choose a model checkpoint to compare." />} />
              </div>
              <div className={styles.workloadModeField}>
                <span className={styles.workloadLabel} id="hybrid-workload-mode-label">Enter demand as</span>
                <ToggleGroup aria-labelledby="hybrid-workload-mode-label" isCompact>
                  <ToggleGroupItem text="Monthly tokens" buttonId="hybrid-mode-tokens" isSelected={workloadMode === 'tokens'} onChange={(_event, selected) => { if (selected) chooseWorkloadMode('tokens') }} />
                  <ToggleGroupItem text="Monthly requests" buttonId="hybrid-mode-requests" isSelected={workloadMode === 'requests'} onChange={(_event, selected) => { if (selected) chooseWorkloadMode('requests') }} />
                </ToggleGroup>
                <FieldHelp label="Entering demand" appendTo={() => document.body} body={<>
                  <p><strong>Monthly tokens:</strong> enter the input and output totals you measure or are billed for. They are kept as you enter them, and the page tells you if they do not fit the average request sizes.</p>
                  <p><strong>Monthly requests:</strong> enter how many requests you serve and their average sizes. The monthly token totals are worked out from them, so the two always agree.</p>
                </>} />
              </div>
              {workloadMode === 'tokens' ? (
                <>
                  <NumberField id="hybrid-input-tokens" label="Monthly input tokens" value={monthlyInputTokens} max={HYBRID_PLANNING_HORIZON_TOKENS} step={1_000_000} formatWithCommas onChange={setMonthlyInputTokens} />
                  <NumberField id="hybrid-output-tokens" label="Monthly output tokens" value={monthlyOutputTokens} max={HYBRID_PLANNING_HORIZON_TOKENS} step={1_000_000} formatWithCommas onChange={setMonthlyOutputTokens} />
                </>
              ) : (
                <>
                  <NumberField id="hybrid-requests" label="Monthly requests" value={monthlyRequests} min={1} formatWithCommas onChange={setMonthlyRequests} />
                  <NumberField id="hybrid-average-input" label="Average input tokens per request" value={averageInputTokens} min={1} onChange={changeAverageInput} />
                  <NumberField id="hybrid-average-output" label="Average output tokens per request" value={averageOutputTokens} min={1} onChange={changeAverageOutput} />
                </>
              )}
            </div>
            {workloadMode === 'requests' && (
              <p className={styles.derivedTotals}>
                That is {formatter.format(monthlyInputTokens)} input and {formatter.format(monthlyOutputTokens)} output tokens a month.
              </p>
            )}
            {linkedModeNotice && <p role="status" className={styles.workloadChange}>The link asked for monthly requests, but its monthly totals do not match its request count, so they are shown as monthly tokens, as entered.</p>}
            <WorkloadConsistency mix={requestMix} options={reconcileOptions} onChoose={reconcile} />
            {workloadChange && <WorkloadChangeNotice message={workloadChange.message} onUndo={workloadChange.undo} />}
            <HardwareScope eligible={eligibleGpus} selected={hardwareScope} onChange={setHardwareScope}
              modelLabel={model} backendLabel={backendDisplayLabel(inferenceBackend)} simulatorLabel={simulators.find(candidate => candidate.id === simulator)?.label ?? simulator} />
            <div className={styles.inputActions}>
              <div className={styles.workloadPresets} role="group" aria-label="Workload type" id="hybrid-profile" data-tour="workload-presets">
                <span className={styles.workloadLabel}>Workload:</span>
                {workloadPresets.map(profile => (
                  <Button key={profile.key} type="button" className="gc-preset-button" variant={activePreset?.key === profile.key ? 'secondary' : 'tertiary'} size="sm" aria-pressed={activePreset?.key === profile.key} onClick={() => applyProfile(profile)}>
                    {profile.label}
                  </Button>
                ))}
              </div>
              {hydrated && getAppConfig().concurrencyPresets.length > 0 && (
                <div className={styles.concurrencyPresets} role="group" aria-label="Concurrency" data-tour="concurrency-presets">
                  <span className={styles.workloadLabel}>Concurrency:</span>
                  {getAppConfig().concurrencyPresets.map(preset => (
                    <Button key={preset.key} type="button" className="gc-preset-button" variant={activeConcurrencyPreset === preset.key ? 'secondary' : 'tertiary'} size="sm" aria-pressed={activeConcurrencyPreset === preset.key} onClick={() => applyConcurrencyPreset(preset)}>
                      {preset.label}
                    </Button>
                  ))}
                </div>
              )}
              <div className={styles.calculateAction} data-tour="calculate">
                <Button type="submit" variant="primary" isDisabled={!canCalculate}>Calculate</Button>
              </div>
            </div>
            {isSizing && (
              <div className={styles.sizingProgress} role="status">
                <div className={styles.progressHeading}><span><Spinner size="sm" /> Calculating configurations…</span><Button variant="link" onClick={cancel}>Cancel</Button></div>
                <Progress value={progress.total > 0 ? progress.completed / progress.total * 100 : 0} size="sm" aria-label="GPU sizing progress" />
                <span>{progress.completed} / {progress.total} GPU systems checked</span>
              </div>
            )}
            {!isSizing && sizingBlockedReason && !configError && !invalidWorkload && <p role="status">{sizingBlockedReason}</p>}
            {configError && <Alert title="Model configuration could not be loaded" variant="warning" isInline>{configError}</Alert>}
            <button
              type="button"
              id="hybrid-workload-toggle"
              className={styles.advancedToggle}
              aria-expanded={workloadAdvancedOpen}
              aria-controls="hybrid-advanced-workload"
              onClick={() => setWorkloadAdvancedOpen(open => !open)}
            >
              <span className={styles.advancedToggleIcon} aria-hidden="true">{workloadAdvancedOpen ? '▾' : '▸'}</span>
              <span>Advanced workload</span>
              {!workloadAdvancedOpen && (
                <span className={styles.advancedSummary}>
                  {formatLatencyBound(targetTtftMs)}s TTFT · {formatter.format(targetTpotMs)} ms TPOT · {formatter.format(targetConcurrency)} concurrent {targetConcurrency === 1 ? 'request' : 'requests'} · {formatter.format(prefixTokens)} cached tokens/request · {formatter.format(activeHoursPerMonth)} hours/month · {formatter.format(peakToAverage)}× peak · {billingModeLabel(assumptions.cloudBillingMode)}
                </span>
              )}
            </button>
            <div id="hybrid-advanced-workload" className={styles.advancedBody} role="region" aria-labelledby="hybrid-workload-toggle" hidden={!workloadAdvancedOpen}>
              <p className={styles.advancedLead}>Change these values only when you have workload measurements or a clear response target.</p>
              <h3 className={styles.advancedSectionLabel}>Request shape and targets</h3>
              <div className={styles.workloadGrid}>
                {workloadMode === 'tokens' && <>
                  <NumberField id="hybrid-average-input" label="Average input tokens per request" value={averageInputTokens} min={1} onChange={changeAverageInput} />
                  <NumberField id="hybrid-average-output" label="Average output tokens per request" value={averageOutputTokens} min={1} onChange={changeAverageOutput} />
                </>}
                <NumberField id="hybrid-ttft" label="Maximum TTFT (ms)" value={targetTtftMs} min={1} step="any" onChange={setTargetTtftMs}
                  labelHelp={<FieldHelp label="Maximum TTFT" body="Time to first token, in milliseconds: how long a request may wait before its first output token appears. Sizing adds GPUs until this is met." />} />
                <NumberField id="hybrid-tpot" label="Maximum TPOT (ms/token)" value={targetTpotMs} min={1} step="any" onChange={setTargetTpotMs}
                  labelHelp={<FieldHelp label="Maximum TPOT" body="Time per output token, in milliseconds per token, after the first: how fast the reply streams. 50 ms/token is 20 tokens a second." />} />
              </div>
              <div className={styles.workloadGrid}>
                <NumberField id="hybrid-concurrency" label="Simultaneous requests to size for" value={targetConcurrency} min={1} step={1} onChange={setTargetConcurrency}
                  labelHelp={<FieldHelp label="Simultaneous requests to size for" body="How many requests the deployment must serve at the same moment while meeting the latency targets. It is not a number of users (most users are idle most of the time) and not a rate in requests per second: it is the requests in flight together." />} />
                <NumberField id="hybrid-prefix" label="Cached prefix tokens per request" value={prefixTokens} min={0} max={averageInputTokens} step={1} onChange={setPrefixTokens}
                  labelHelp={<FieldHelp label="Cached prefix tokens per request" body="The part of each prompt a self-hosted deployment reads from its prefix cache. Sizing assumes this many cached tokens per request." />} />
              </div>
              <div className={styles.selfHostedCache} role="group" aria-labelledby="hybrid-self-cache-title">
                <div className={styles.cacheHeading}>
                  <span id="hybrid-self-cache-title">Self-hosted prompt caching · tokens/month</span>
                  <FieldHelp label="Self-hosted prompt caching" appendTo={() => document.body} body={<>
                    <p>Enter the cache-read tokens your own serving stack reports for a month. They are part of your monthly input total, and they do not change the hosted bill.</p>
                    <p>ConfigIQ divides them by the requests it sizes for and suggests that many cached tokens per request. Apply the suggestion to use it as the cached prefix above, or ignore it.</p>
                    <p>The suggestion is an average. The sizing request treats the prefix as shared by every request, while real traffic mixes requests that hit the cache with requests that miss it, and the slower cold requests set the first-token latency. A measured per-request prefix is a better input when you have one.</p>
                  </>} />
                </div>
                <div className={styles.cacheSuggestion}>
                  <NumberField id="hybrid-self-cache-reads" label="Cache reads" value={selfCacheReads} formatWithCommas onChange={setSelfCacheReads} />
                  {selfCacheSuggestion.issue
                    ? <p role="alert" className={styles.cacheIssue}>{selfCacheSuggestion.issue}</p>
                    : selfCacheReads > 0 && <p role="status" className={styles.cacheSuggestionText}>
                      Suggested: {formatter.format(selfCacheSuggestion.prefixTokens)} cached tokens per request.{' '}
                      {selfCacheSuggestion.prefixTokens === prefixTokens
                        ? 'In use.'
                        : <Button type="button" variant="link" isInline size="sm"
                          onClick={() => setPrefixTokens(selfCacheSuggestion.prefixTokens)}>Use as cached prefix</Button>}
                    </p>}
                </div>
              </div>
              <h3 className={styles.advancedSectionLabel}>Processing and billing</h3>
              <div className={styles.workloadGrid}>
                <NumberField id="hybrid-active-hours" label="Processing hours per month" value={activeHoursPerMonth} min={1} max={assumptions.hoursPerMonth} step="any" onChange={setActiveHoursPerMonth} />
                <NumberField id="hybrid-peak" label="Peak demand multiplier" value={peakToAverage} min={1} step="any" onChange={setPeakToAverage} />
                <FormGroup label="Rented billing policy" fieldId="hybrid-billing-mode" className={styles.workloadBilling}>
                  <FormSelect id="hybrid-billing-mode" value={assumptions.cloudBillingMode} onChange={(_event, value) => setCloudBillingMode(value as CloudBillingMode)}>
                    <FormSelectOption value="scale-to-zero" label="Scale to zero — run hardware only while serving" />
                    <FormSelectOption value="active-window" label="Active window — keep required GPUs warm" />
                    <FormSelectOption value="always-on" label="Always on — full month" />
                  </FormSelect>
                </FormGroup>
              </div>
            </div>
          </CardBody>
        </Card>
      </Form>
      <InfoStrip data-tour="assumptions">
        <span className={styles.workloadSummary}>
          <span><strong>Based on {activePreset?.label ?? 'Custom'}</strong> · {formatter.format(averageInputTokens)} input / {formatter.format(averageOutputTokens)} output tokens per request · {formatter.format(activeHoursPerMonth)} hours/month · {billingModeLabel(assumptions.cloudBillingMode)} · {compactNumber(facts.monthlyTokens)} total tokens/month · {requestSummary}</span>
          <InfoStripAction onClick={() => setWorkloadAdvancedOpen(true)}>Adjust</InfoStripAction>
        </span>
      </InfoStrip>
            {invalidWorkload && <Alert title="Review the workload inputs" variant="warning" isInline>The combined monthly token total must be positive and no more than 1T, performance targets must be positive, processing hours must be between 1 and {assumptions.hoursPerMonth}, and peak demand must be at least 1× average. Concurrency must be a positive whole number; cached tokens per request must be a whole number between zero and the average input length.</Alert>}
            {hasCurrentSizingRun && !isSizing && !costings.isLoading && hostedModel === null && model && <Alert title="Hosted comparison unavailable" variant="warning" isInline>
              No compatible standard text price was found for this API model and request length. Choose another API model to compare; rented and purchased sizing still uses {model}.
              {!comparison && <div className={styles.apiModelFallback}>{apiModelSelector}</div>}
            </Alert>}
            {!costings.isLoading && costingInputsStale && (
              <Alert title="Some pricing inputs are stale" variant="warning" isInline>
                The comparison may use the last successfully collected prices
                {staleCostingSources.length > 0 ? ` for ${staleCostingSources.join(', ')}` : ''}. Validate current rates before a purchasing decision.
              </Alert>
            )}
            {isStale && !isSizing && <Alert title="Inputs changed" variant="info" isInline>Refresh the forecast so AISimulators can size the updated workload.</Alert>}
            {sizedSystemCount === 0 && (sizingFailures.length > 0 || currentSizingError) && (
              <SizingFailuresAlert
                failures={sizingFailures}
                gpuOptions={allGpuOptions}
                outcome={currentSizingError}
                targetsNote={<>
                  This run asked for a first token within {formatLatencyBound(targetTtftMs)} s and each following token within {formatter.format(targetTpotMs)} ms at {formatter.format(targetConcurrency)} concurrent {targetConcurrency === 1 ? 'request' : 'requests'}.
                  {currentSizingError && currentSizingError.timedOutSystems > 0 && ' A timeout leaves those systems unverified; it does not rule them out.'}
                  {' '}If your workload allows it, try a longer first-token target or fewer simultaneous requests.
                </>}
                onReviewTargets={() => {
                  setWorkloadAdvancedOpen(true)
                  document.getElementById('hybrid-workload-toggle')?.focus()
                }}
                onRetry={canCalculate && !isStale ? () => runSizing(true) : undefined}
              />
            )}
            {hardwareScope !== null && currentSizingError && !isSizing && <ScopeUnsizedNotice onClear={() => setHardwareScope(null)} />}
            {hasCurrentSizingRun && !isSizing && sizedSystemCount > 0 && (
              <EvaluationSummary counts={counts} failures={sizingFailures} unpricedSystemIds={unpricedSystemIds}
                unfinishedSystemIds={unfinishedSystemIds} gpuOptions={allGpuOptions} scoped={hardwareScope !== null}
                onRetry={canCalculate && !isStale ? () => runSizing(true) : undefined} />
            )}
            {hasCurrentSizingRun && cancelled && !isSizing && <Alert title="Sizing was cancelled" variant="info" isInline>
              Showing the {sizedSystemCount} of {gpuOptions.length} GPU systems that finished. The comparison covers only those systems.
              {canCalculate && <div className={styles.cancelledActions}>
                <Button type="button" variant="secondary" size="sm" onClick={() => runSizing(true)}>Size the remaining systems</Button>
                <Button type="button" variant="link" size="sm" onClick={() => runSizing(false, true)}>Calculate all systems</Button>
              </div>}
            </Alert>}
            {hasCurrentSizingRun && !isSizing && !comparison && !currentSizingError && candidates.length > 0 && !invalidWorkload && <Alert title="Hardware prices not available" variant="info" isInline>
              {infrastructure.isLoading ? 'Sizing is complete. Loading hardware prices…' : 'No eligible rental or purchase price was found for the sized configurations. Check Cost sources.'}
            </Alert>}



      {comparison && (
        <section className={styles.resultsSection} aria-label="Cost comparison" data-tour="results">
          <div className={styles.sectionHeading}>
            <h2>Cost comparison</h2>
            {resultSimulator && !isStale && <SimulatorBadge simulator={resultSimulator} />}
            <SaveToComparisonButton<HybridSavedEntry> buildEntry={buildSavedEntry} persist={upsertHybridSaved} disabledReason={saveDisabledReason} />
            <FormGroup label="Cost view" fieldId="hybrid-cost-view" className={styles.lensControl}>
              <FormSelect id="hybrid-cost-view" value={assumptions.costLens} onChange={(_event, value) => setCostLens(value as CostLens)}>
                <FormSelectOption value="fully-loaded" label="Full TCO" />
                <FormSelectOption value="marginal" label="Direct running costs" />
              </FormSelect>
            </FormGroup>
          </div>
          <div className={styles.comparisonSummary} role="status" data-testid="comparison-summary">
            {!isSizing && comparisonSummary.statements.map(statement => <p key={statement}>{statement}</p>)}
          </div>
          {!isSizing && handoffOption?.candidate && handoff && (
            <p className={styles.handoff} data-testid="recommend-handoff">
              {handoff.ok
                ? <><Link href={handoff.href}>Size and deploy {handoffOption.candidate.label} in Recommend sizing</Link>
                  <span> · opens Recommend at your peak demand of {preciseRate(facts.peakRequestsPerSecond)} requests/s, {formatter.format(averageInputTokens)} input / {formatter.format(averageOutputTokens)} output tokens and your latency targets, so it can also search disaggregated serving.</span></>
                : <span>Recommend sizing is not available from this comparison: {handoff.reason}</span>}
            </p>
          )}
          <CostBasisStrip assumptions={assumptions} />
          <div className={styles.resultGrid}>
            <HybridCostCard title="Hosted API" option={hostedOption} cheapest={!isSizing && comparison.options.length > 1 && comparison.cheapest?.key === 'hosted'} lens={assumptions.costLens}
              unavailable={costings.isLoading ? 'Loading hosted prices…' : costings.error ? 'Hosted prices could not be loaded. Check Cost sources.' : 'No compatible standard text price is available for this request length.'}
              requestedOutputTokens={facts.monthlyOutputTokens}
              selector={<div className={styles.hostedSelectors}>
                {apiModelSelector}
                {hostedProviderOffers.length > 1 ? <ComboBox id="hybrid-hosted-provider" label="Provider" portalMenu preserveOrder
                  value={hostedModel ? hostedOfferKey(hostedModel) : ''} onChange={value => setSelectedHostedOfferKey(value || null)}
                  items={hostedProviderOffers.map((offer, index) => {
                    const isSelectedOffer = hostedOfferKey(offer) === effectiveHostedOfferKey
                    const usageCost = hostedTokenUsageCost(offer, monthlyInputTokens, monthlyOutputTokens, requestShape, isSelectedOffer ? currentHostedCache : undefined)
                    const price = usageCost > 0 && usageCost < 0.01 ? '<$0.01' : tokenUsageFormatter.format(usageCost)
                    return { value: hostedOfferKey(offer), label: hostedOfferLabel(offer), group: '',
                      description: `${price}/month API usage${cachePricingApplied ? (isSelectedOffer ? ' · cache-adjusted' : ' · uncached') : index === 0 ? ' · cheapest' : ''}` }
                  })} />
                  : <p className={styles.apiSourceLine}>{hostedModel && hostedOfferLabel(hostedModel)}</p>}
                {hostedCacheReset && <p role="status" className={styles.calculationNote}>Cache counts were reset because the hosted offer changed.</p>}
                {linkedCacheDiscarded && <p role="status" className={styles.calculationNote}>Cache counts in the link were not applied because it names no hosted offer. Enter them for the offer you choose.</p>}
                {baseHostedPrice && (baseHostedPrice.cacheReadPerMillion !== undefined || baseHostedPrice.cacheWritePerMillion !== undefined || hasCacheUsage) && <div className={styles.hostedCacheControl}>
                  <div className={styles.cacheHeading}>
                    <span id="hybrid-hosted-cache-title">Prompt caching · tokens/month</span>
                    <FieldHelp label="Prompt caching" body="Enter the provider’s cache reads and writes. Both are part of your monthly input total. Leave unreported counts at 0." appendTo={() => document.body} />
                  </div>
                  <div className={`${styles.hostedCacheFields} ${styles.compactFields}`} role="group" aria-labelledby="hybrid-hosted-cache-title">
                      <NumberField id="hybrid-hosted-cache-read" label="Cache reads" value={currentHostedCache.readTokens} formatWithCommas
                        unavailable={baseHostedPrice.cacheReadPerMillion === undefined ? 'Rate not listed' : undefined}
                        labelHelp={baseHostedPrice.cacheReadPerMillion === undefined ? undefined : <FieldHelp label="Cache reads" body={`Billed at $${baseHostedPrice.cacheReadPerMillion} per 1M tokens for this offer and request length.`} appendTo={() => document.body} />}
                        onChange={readTokens => { setHostedCache({ ...currentHostedCache, readTokens }); setHostedCacheReset(false); setLinkedCacheDiscarded(false) }} />
                      <NumberField id="hybrid-hosted-cache-write" label="Cache writes" value={currentHostedCache.writeTokens} formatWithCommas
                        unavailable={baseHostedPrice.cacheWritePerMillion === undefined ? 'Rate not listed' : undefined}
                        labelHelp={baseHostedPrice.cacheWritePerMillion === undefined ? undefined : <FieldHelp label="Cache writes" body={`Billed at $${baseHostedPrice.cacheWritePerMillion} per 1M tokens for this offer and request length.`} appendTo={() => document.body} />}
                        onChange={writeTokens => { setHostedCache({ ...currentHostedCache, writeTokens }); setHostedCacheReset(false); setLinkedCacheDiscarded(false) }} />
                  </div>
                  {cachePricing?.issue && <Alert variant="warning" isInline title="Showing uncached estimate">{cachePricing.issue}</Alert>}
                </div>}
              </div>} />
            <HybridCostCard title="Rented GPU" option={rentedOption} cheapest={!isSizing && comparison.options.length > 1 && comparison.cheapest?.key === 'rented'} lens={assumptions.costLens}
              requestedOutputTokens={facts.monthlyOutputTokens}
              unavailable={hardwareUnavailable('rented')}
              selector={rentedOption ? <ComboBox id="hybrid-rented-configuration" label="Hardware configuration" portalMenu preserveOrder
                value={rentedSelection ?? ''} onChange={value => { setRentedSelection(value || null); setSelectionNotice(null) }}
                items={[
                  { value: '', label: `Automatic · ${rentedOptions[0]?.candidate?.cloudGpusPerInstance ?? 1} × ${rentedOptions[0]?.candidate?.label ?? ''}`, group: '', description: 'Cheapest eligible configuration' },
                  ...rentedOptions.flatMap(option => option.candidate ? [{ value: infrastructureCandidateKey(option.candidate, 'rented'),
                    label: `${option.candidate.cloudGpusPerInstance ?? 1} × ${option.candidate.label}`, group: '',
                    description: `${option.candidate.cloudProvider ? providerDisplayName(option.candidate.cloudProvider) : ''} · ${instanceLabel(option.candidate.cloudProvider, option.candidate.cloudInstanceName)} · ${option.candidate.cloudProviderRegion} · ${formatCostPerMillionOutputTokens(option.costPerMillionOutputTokens)} / 1M output tokens` }] : []),
                ]} /> : undefined}>
              <p className={styles.costSelectionNote}>{rentedOption?.candidate?.cloudProvider ? providerDisplayName(rentedOption.candidate.cloudProvider) : ''} · {instanceLabel(rentedOption?.candidate?.cloudProvider, rentedOption?.candidate?.cloudInstanceName)}</p>
              {rentedOption && <RentalBillingNote option={rentedOption} assumptions={assumptions} activeHoursPerMonth={activeHoursPerMonth}
                onChange={() => { setWorkloadAdvancedOpen(true); window.setTimeout(() => document.getElementById('hybrid-billing-mode')?.focus(), 0) }} />}
            </HybridCostCard>
            <HybridCostCard title="Purchased hardware" option={ownedOption} cheapest={!isSizing && comparison.options.length > 1 && comparison.cheapest?.key === 'owned'} lens={assumptions.costLens}
              requestedOutputTokens={facts.monthlyOutputTokens}
              unavailable={hardwareUnavailable('owned')}
              selector={ownedOption ? <ComboBox id="hybrid-owned-configuration" label="Hardware configuration" portalMenu preserveOrder
                value={ownedSelection ?? ''} onChange={value => { setOwnedSelection(value || null); setSelectionNotice(null) }}
                items={[
                  { value: '', label: `Automatic · ${ownedOptions[0]?.candidate?.purchaseGpusPerServer ?? ownedOptions[0]?.candidate?.gpusPerReplica ?? 1} × ${ownedOptions[0]?.candidate?.label ?? ''} server`, group: '', description: 'Cheapest eligible configuration' },
                  ...ownedOptions.flatMap(option => option.candidate ? [{ value: infrastructureCandidateKey(option.candidate, 'owned'),
                    label: `${option.candidate.purchaseGpusPerServer ?? option.candidate.gpusPerReplica} × ${option.candidate.label} server`, group: '',
                    description: `${formatCostPerMillionOutputTokens(option.costPerMillionOutputTokens)} / 1M output tokens` }] : []),
                ]} /> : undefined}>
              {ownedOption?.candidate?.purchasePriceIndicative && <p className={styles.costSelectionNote}>Indicative hardware price</p>}
            </HybridCostCard>
          </div>
          <Card className={styles.disclosureCard}><CardBody>
            <ExpandableSection isExpanded={chartOpen} onToggle={(_event, expanded) => setChartOpen(expanded)} toggleText="Cost vs workload (break-even analysis)">
              {cachePricingApplied && <p className={styles.calculationNote}>Hosted cache-read and cache-write shares stay fixed as demand changes.</p>}
              {hasOutput ? <>
                <div className={styles.chartControls}>
                  <ToggleGroup id="hybrid-chart-view" className={styles.chartViewSwitch} isFill aria-label="Chart view">
                    <ToggleGroupItem text="Growing demand" buttonId="hybrid-chart-demand" isSelected={chartView === 'workload'}
                      onChange={(_event, selected) => { if (selected) { setChartView('workload'); setFixedNotice(null) } }} />
                    <ToggleGroupItem text="Hardware usage" buttonId="hybrid-chart-hardware" isSelected={chartView === 'fixed'}
                      isDisabled={!rentedOption?.deployment && !ownedOption?.deployment}
                      onChange={(_event, selected) => { if (selected) enterFixedView() }} />
                  </ToggleGroup>
                  {chartView === 'fixed' && fixedCapture && (
                    <div className={styles.fixedPathChoice}>
                      <span>Deployment</span>
                      <ToggleGroup isCompact aria-label="Fixed deployment path">
                        <ToggleGroupItem text="Rented" isSelected={fixedCapture.path === 'rented'} isDisabled={!rentedOption?.deployment}
                          onChange={(_event, selected) => { if (selected) enterFixedView('rented') }} />
                        <ToggleGroupItem text="Purchased" isSelected={fixedCapture.path === 'owned'} isDisabled={!ownedOption?.deployment}
                          onChange={(_event, selected) => { if (selected) enterFixedView('owned') }} />
                      </ToggleGroup>
                    </div>
                  )}
                </div>
                <p className={styles.chartScopeNote}>
                  {chartView === 'fixed'
                    ? 'Hardware usage holds the deployment fixed as sized above and varies how much of it the workload uses; the cost stays the same while the cost per token falls as the hardware fills.'
                    : 'Growing demand sizes the hardware again as demand grows, so the deployment expands with the workload.'}
                </p>
                {fixedNotice && <p className={styles.chartControlNote} role="status">{fixedNotice}</p>}
                {chartView === 'fixed' && fixedCapture ? (
                  <FixedDeploymentChart
                    samples={fixedSamples}
                    currentCapacityUsedPct={fixedCurrentCapacityUsedPct}
                    path={fixedCapture.path}
                    hardwareLabel={`${formatter.format(fixedCapture.wholeUnits)} ${fixedCapture.path === 'rented' ? 'instance' : 'server'}${fixedCapture.wholeUnits === 1 ? '' : 's'} · ${formatter.format(fixedCapture.billedGpus)} GPUs${fixedCandidate ? ` · ${fixedCandidate.label}` : ''}`}
                    hostedModelLabel={apiModel !== SAME_API_MODEL ? hostedComparisonModel : undefined}
                    infrastructureModelLabel={apiModel !== SAME_API_MODEL ? model : undefined}
                  />
                ) : (
                  <CostComparisonChart
                    points={comparison.chartPoints}
                    currentTokens={comparison.monthlyTokens}
                    outputShare={outputShare}
                    rentedBreakEvenTokens={comparison.rentedBreakEvenTokens}
                    ownedBreakEvenTokens={comparison.ownedBreakEvenTokens}
                    rentedLowestCostTokens={comparison.rentedLowestCostTokens}
                    ownedLowestCostTokens={comparison.ownedLowestCostTokens}
                    transitionsVerified={comparison.transitionsVerified && !isSizing}
                    targetConcurrency={targetConcurrency}
                    hostedModelLabel={apiModel !== SAME_API_MODEL ? hostedComparisonModel : undefined}
                    infrastructureModelLabel={apiModel !== SAME_API_MODEL ? model : undefined}
                  />
                )}
              </> : <p className={styles.chartEmpty} role="status">Enter monthly output tokens above zero to see this graph. Monthly costs remain available on the cards.</p>}
            </ExpandableSection>
          </CardBody></Card>
        </section>
      )}

      <Card className={styles.disclosureCard}><CardBody>
        <div className={styles.calculationDetailsHeader}>
          <ExpandableSectionToggle
            isExpanded={calculationDetailsOpen} onToggle={setCalculationDetailsOpen}
            toggleId="hybrid-calculation-details-toggle" contentId="hybrid-calculation-details"
          >Data and assumptions</ExpandableSectionToggle>
          <Link className={styles.assumptionsLink} href="/sources#cost-assumptions">Edit cost assumptions in Cost sources</Link>
        </div>
        <ExpandableSection isDetached isExpanded={calculationDetailsOpen}
          toggleId="hybrid-calculation-details-toggle" contentId="hybrid-calculation-details">
          <section className={styles.dataSourcesSection} aria-labelledby="hybrid-workload-basis-heading">
            <h3 id="hybrid-workload-basis-heading">Workload basis</h3>
            <dl className={styles.calculationList}>
              <div><dt>Monthly input</dt><dd>{compactNumber(monthlyInputTokens)} tokens</dd></div>
              <div><dt>Monthly output</dt><dd>{compactNumber(monthlyOutputTokens)} tokens</dd></div>
              <div><dt>Request shape</dt><dd>{formatter.format(averageInputTokens)} input / {formatter.format(averageOutputTokens)} output tokens per request</dd></div>
              <div><dt>Input-implied requests</dt><dd>{requestCountLabel(requestMix.inputImpliedRequests)}</dd></div>
              <div><dt>Output-implied requests</dt><dd>{requestCountLabel(requestMix.outputImpliedRequests)}</dd></div>
              <div><dt>Requests used for sizing</dt><dd>{requestCountLabel(requestMix.sizingRequests)}</dd></div>
              <div><dt>Simulated output work</dt><dd>{requestMix.sizingRequests !== null ? `${compactNumber(requestMix.sizingRequests * averageOutputTokens)} output tokens` : 'Not available'}</dd></div>
            </dl>
            {!requestMix.twoSided
              ? <p className={styles.calculationNote}>Only one monthly side is positive, so there is no two-sided request mix. Sizing follows the positive side&apos;s implied request count; the hosted invoice uses the entered token totals.</p>
              : !requestMix.aligned && <p className={styles.calculationNote}>Hardware sizing uses the larger request count implied by the input or output totals. The hosted invoice uses the entered token totals, not the larger simulated work.</p>}
          </section>
          <section className={styles.dataSourcesSection} aria-labelledby="hybrid-sizing-deployment-heading">
            <h3 id="hybrid-sizing-deployment-heading">Sizing and deployment</h3>
            <div className={styles.assumptionColumns}>
              <section className={styles.calculationGroup} aria-labelledby="hybrid-reference-performance-heading">
                <h4 id="hybrid-reference-performance-heading">Reference performance</h4>
                <dl className={styles.calculationList}>
                  <div><dt>Backend</dt><dd>{inferenceBackend}{backendVersion ? ` · ${backendVersion} requested` : ''}</dd></div>
                  <div><dt>Simulator</dt><dd>{resultSimulator && !isStale ? <SimulatorBadge simulator={resultSimulator} /> : 'Not yet calculated for current settings'}</dd></div>
                  <div><dt>Concurrency target</dt><dd>{formatter.format(targetConcurrency)} concurrent {targetConcurrency === 1 ? 'request' : 'requests'}</dd></div>
                  <div><dt>Response targets</dt><dd>{formatLatencyBound(targetTtftMs)}s TTFT · {formatter.format(targetTpotMs)} ms TPOT</dd></div>
                  <div><dt>Peak demand</dt><dd>{preciseRate(facts.peakRequestsPerSecond)} requests/s · {formatter.format(peakToAverage)}× average</dd></div>
                  <div><dt>Failover reserve</dt><dd>None</dd></div>
                </dl>
              </section>
              <section className={styles.calculationGroup} aria-labelledby="hybrid-rented-deployment-heading">
                <h4 id="hybrid-rented-deployment-heading">Rented deployment</h4>
                <dl className={styles.calculationList}>{deploymentRows(rentedOption, 'rented', hardwareUnavailable('rented'))}</dl>
              </section>
              <section className={styles.calculationGroup} aria-labelledby="hybrid-owned-deployment-heading">
                <h4 id="hybrid-owned-deployment-heading">Purchased deployment</h4>
                <dl className={styles.calculationList}>{deploymentRows(ownedOption, 'owned', hardwareUnavailable('owned'))}</dl>
              </section>
            </div>
            <p className={styles.calculationNote}>Hardware costs include at least the deployment sized for the concurrency target, then add replicas as monthly demand grows. The reported concurrency is a simulation metric, not the requested load. Scale to zero assumes the reference instances can stop when idle; use Active window or Always on for warm capacity.</p>
          </section>
          <section className={styles.dataSourcesSection} aria-labelledby="hybrid-cost-calculation-heading">
            <h3 id="hybrid-cost-calculation-heading">Cost calculation</h3>
            <dl className={styles.calculationList}>
              <div><dt>Rented billing policy</dt><dd>{billingModeLabel(assumptions.cloudBillingMode)}</dd></div>
              <div><dt>Processing window</dt><dd>{formatter.format(activeHoursPerMonth)} hours/month</dd></div>
              <div><dt>Always-on month</dt><dd>{formatter.format(assumptions.hoursPerMonth)} hours</dd></div>
              <div><dt>Requested output denominator</dt><dd>{compactNumber(facts.monthlyOutputTokens)} output tokens/month</dd></div>
              <div><dt>Cost per 1M output tokens</dt><dd>Selected monthly cost × 1,000,000 ÷ requested monthly output tokens</dd></div>
            </dl>
            {apiModel !== SAME_API_MODEL && (
              <p className={styles.calculationNote}>Hosted API: {hostedComparisonModel} · Rented / purchased: {model}. Costs use the same requested token volumes. Different models are not assumed to provide equivalent answer quality or capability.</p>
            )}
          </section>
          <AppliedCostAssumptions assumptions={assumptions} workload={workload} rented={rentedOption} owned={ownedOption} />
          {/* The browser can already have a warm catalogue when the server has none. */}
          {sizingControlsReady && <section className={styles.dataSourcesSection} aria-labelledby="hybrid-data-sources-heading">
            <h3 id="hybrid-data-sources-heading">Data sources</h3>
            <div className={styles.assumptionColumns}>
            <section className={styles.calculationGroup} aria-labelledby="hybrid-catalogue-details-heading">
              <h4 id="hybrid-catalogue-details-heading">Catalogue coverage</h4>
              <dl className={styles.calculationList}>
                <div><dt>Live catalogue</dt><dd>{modelOptions.length} models · {eligibleGpus.length} GPU systems</dd></div>
                <div><dt>Sizing results</dt><dd>{sizedSystemCount} successful · {failedSystems} failed systems</dd></div>
                <div><dt>Price-ready systems</dt><dd>{priceReadyGpus.length} in the catalogue</dd></div>
                <div><dt>Eligible configurations</dt><dd>{rentedOptions.length} rented · {ownedOptions.length} purchased</dd></div>
                <div><dt>Price coverage</dt><dd>{rentedReadyGpus.length} rented-ready · {purchaseReadyGpus.length} purchase-ready systems</dd></div>
                <div><dt>Cloud filter</dt><dd>{preferredCloudProvider || 'All providers'}</dd></div>
              </dl>
            </section>
            <section className={styles.calculationGroup} aria-labelledby="hybrid-pricing-details-heading">
              <h4 id="hybrid-pricing-details-heading">Prices and freshness</h4>
              <dl className={styles.calculationList}>
                <div><dt>Pricing freshness</dt><dd>{freshnessSummary}{!costings.health && ' · source health unavailable'}</dd></div>
                <div><dt>Hosted prices</dt><dd>Live aicostings feed · {pricingSource}</dd></div>
              {hostedModel && <>
                  <div><dt>Selected API model</dt><dd>{hostedModel.id}</dd></div>
                  <div><dt>Token rates / 1M</dt><dd>${formatter.format(hostedPrice?.inputPerMillion ?? 0)} input · ${formatter.format(hostedPrice?.outputPerMillion ?? 0)} output · standard uncached text{hostedPrice?.requestPerRequest ? ` + $${hostedPrice.requestPerRequest}/request` : ''}</dd></div>
                  <div><dt>Selected pricing source</dt><dd>{hostedPricingSource(hostedModel)}</dd></div>
                  <div><dt>Offer updated</dt><dd>{collectionDate(hostedModel.updated_at)}</dd></div>
                </>}
                <div><dt>Hosted feed updated</dt><dd>{collectionDate(costings.modelsUpdatedAt)}</dd></div>
                {(costings.rejectedModels ?? 0) > 0 && <div><dt>Skipped hosted records</dt><dd>{formatter.format(costings.rejectedModels ?? 0)} with price terms this build cannot read</dd></div>}
                <div><dt>Infrastructure prices</dt><dd>Complete-offers API · {infrastructure.rented.length} rental offers · {infrastructure.purchased.length} server configurations</dd></div>
                <div><dt>Excluded rental rates</dt><dd>{infrastructure.rented.filter(offer => offer.eligibility !== 'standard' || offer.rateKind !== 'on_demand').length} Spot, Capacity Block or inference-platform-only offers excluded from general rental selection</dd></div>
                {Object.entries(infrastructure.sources).map(([source, status]) => <div key={source}>
                  <dt>{source} collection</dt><dd>{status.state}{status.message && ` · ${status.message}`}</dd>
                </div>)}
                {costings.health && <>
                  <div><dt>Tracked hosted sources</dt><dd>{hostedSources.length}</dd></div>
                  <div><dt>Stale sources</dt><dd>{staleCostingSources.map(collectionLabel).join(', ') || 'None reported'}</dd></div>
                  <div><dt>Refresh failures</dt><dd>{hostedSources.filter(([, status]) => status.last_error).map(([source]) => collectionLabel(source)).join(', ') || 'None reported'}</dd></div>
                </>}
              </dl>
              <Link className={styles.sourceDetailsLink} href="/sources">View source collection times</Link>
            </section>
            </div>
            <p className={styles.calculationNote}>Planning estimates, not production guarantees. Validate the selected workload and commercial terms. Freshness describes collection, not a price’s effective date; each flip card identifies collected prices or curated estimates.</p>
          </section>}
        </ExpandableSection>
      </CardBody></Card>

    </div>
  )
}
