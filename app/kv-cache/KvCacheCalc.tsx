'use client'

import * as React from 'react'
import { Alert, Button, Spinner } from '@patternfly/react-core'
import { formatBytes } from '@/lib/utils/format'
import { useCountUp } from '@/app/predict/performanceHelpers'
import { hasDefaultMemoryFractionForVersion, systemMemoryFraction, useCatalog } from '@/lib/hooks/useCatalog'
import { useTestedModels } from '@/lib/hooks/useTestedModels'
import { TestedGpuEmptyState } from '@/components/ui/TestedGpuEmptyState'
import { useTestedSystemRestore } from '@/lib/hooks/useTestedSystemRestore'
import { validatedSystemIdsForModel } from '@/lib/tested-models/registry-types'
import { useSettings } from '@/contexts/SettingsContext'
import { backendDisplayLabel } from '@/lib/backend-labels'
import { useRememberDefaultModel } from '@/lib/hooks/useRememberedDefaults'
import { getAppConfig } from '@/lib/app-config'
import { DEFAULT_WORKLOAD, matchWorkloadPresetByTokens, workloadPresetOptions, type WorkloadPreset } from '@/lib/workload-presets'
import { matchConcurrencyPresetKey, type ConcurrencyPreset } from '@/lib/concurrency-presets'
import { ModelInput, type ModelStatus } from '@/components/ui/ModelInput';
import { ComboBox, type ComboBoxItem } from '@/components/ModelComboBox/ModelComboBox';
import { buildModelItems, needsHfConfig } from '@/lib/model-options';
import { fetchModelConfig } from '@/lib/huggingface/fetch-config';
import { GpuSystemInput } from '@/components/ui/GpuSystemInput'
import { InfoStrip, InfoStripAction } from '@/components/ui/InfoStrip'
import { WarningPanel } from '@/components/ui/WarningPanel'
import { SharedViewProvenance } from '@/components/ui/SharedViewProvenance'
import { DebugPanel } from '@/components/DebugPanel/DebugPanel'
import { exchangeRuns } from '@/lib/debug/types'
import { CopyLinkButton } from '@/components/help/CopyLinkButton'
import { TourButton } from '@/components/help/TourButton'
import { kvCacheLink, type KvCacheLinkValues, type MemoryFractionKind } from '@/lib/deep-links/pages'
import { defineAccessors } from '@/lib/deep-links/shared-view'
import { useSharedView } from '@/lib/deep-links/useSharedView'
import { useLinkProvenance } from '@/lib/deep-links/useLinkProvenance'
import { buildKvCachePayload, type KvCacheCalcResult } from '@/lib/api/kv-cache-calc'
import styles from './KvCacheCalc.module.css'


const BREAKDOWN_COLORS: Record<string, string> = {
  // Segments carry white labels, so their fills stay dark enough for white in
  // both schemes; `--gc-link` and `--gc-success` go pale in dark mode.
  kv: 'var(--gc-link-fill)',
  weights: '#5e40be',
  activations: 'var(--gc-warn)',
  runtime: '#3e8635',
  comm: '#009596',
}

/** Parallelism inputs for one disagg pool (string-backed, parsed at calc time). */
interface PhaseParallelInput {
  tp: string
  pp: string
  moeTp: string
  moeEp: string
}

/** A computed KV-cache result tagged with its pool label ('' for agg). */
interface PhaseResult {
  label: string
  result: KvCacheCalcResult
}

/** Parallelism fields sent to /api/memory for one pool. */
interface PhaseParallel {
  tp: number
  pp: number
  moeTp: number
  moeEp: number
}

function parsePhaseParallel(p: PhaseParallelInput): PhaseParallel {
  return {
    tp: Math.max(1, parseInt(p.tp, 10) || 1),
    pp: Math.max(1, parseInt(p.pp, 10) || 1),
    moeTp: parseInt(p.moeTp, 10) || 0,
    moeEp: parseInt(p.moeEp, 10) || 0,
  }
}

function invalidPhaseParallel(p: PhaseParallelInput): boolean {
  return p.tp === '' || parseInt(p.tp, 10) < 1 || p.pp === '' || parseInt(p.pp, 10) < 1
}

export default function KvCacheCalc() {
  // The backend and version are global settings, not page inputs: this view
  // estimates memory with whatever Settings resolves, and links it back there.
  const { hydrated, hfToken, defaultModel: settingsDefaultModel, defaultSystem: settingsDefaultSystem, inferenceBackend, backendVersion, simulator, setDefaultSystem } = useSettings()
  const { modelOptions: allCatalogModels, gpuOptions: allCatalogGpus, modelSpecs, backendOptions, simulatorSupport, simulators, isLoading: catalogLoading } = useCatalog()
  const { pairs: testedPairs, validatedModelIds, isLoading: testedModelsLoading, isAvailable: testedModelsAvailable } = useTestedModels()
  // A simulator may price only a subset of the catalog. Its override narrows
  // the pickers; no override means the top-level catalog is its support. An
  // unavailable simulator has an explicit empty support entry, so this page
  // never falls back to another simulator's catalogue.
  const support = simulatorSupport[simulator]
  const simulatorUnavailable = support?.available === false
  const catalogModels = support?.models ?? allCatalogModels
  const catalogGpus = React.useMemo(
    () => (support
      ? allCatalogGpus.filter(option => support.systems.includes(option.systemId))
      : allCatalogGpus),
    [support, allCatalogGpus],
  )
  const MODEL_OPTIONS = catalogModels

  const [model, setModel] = React.useState('')
  const [testedOnly, setTestedOnly] = React.useState(false)
  // Persist the model only after a pick in this tool. Filter-driven and
  // fallback replacements must not overwrite the cross-tool default.
  const modelTouched = React.useRef(false)
  const [system, setSystem] = React.useState('')
  const [gpuReady, setGpuReady] = React.useState(false)
  const testedSystemsForModel = React.useMemo(
    () => new Set(validatedSystemIdsForModel({ pairs: testedPairs }, model)),
    [testedPairs, model],
  )
  const selectableGpus = React.useMemo(
    () => testedOnly ? catalogGpus.filter(gpu => testedSystemsForModel.has(gpu.systemId)) : catalogGpus,
    [catalogGpus, testedSystemsForModel, testedOnly],
  )
  const gpuOptionsLoading = catalogLoading || (testedOnly && testedModelsLoading)
  const testedGpuEmpty = testedOnly && !gpuOptionsLoading && selectableGpus.length === 0
  // A shared simulator narrows the catalog, which can replace the linked
  // system. Keep it to put back once that simulator offers it again.
  const pendingLinkedSystem = React.useRef<string | null>(null)

  // Initialise the model from settings once context has loaded from localStorage.
  const fromSettings = React.useRef(false)
  React.useEffect(() => {
    if (!hydrated || fromSettings.current) return
    fromSettings.current = true
    setModel(settingsDefaultModel)
  }, [hydrated, settingsDefaultModel])

  // Start from the system remembered across tools. A saved system the current
  // catalog cannot offer falls back to the first available one without
  // replacing the stored preference.
  React.useEffect(() => {
    if (!hydrated || catalogLoading || gpuReady) return
    const preferred = settingsDefaultSystem && selectableGpus.some(gpu => gpu.systemId === settingsDefaultSystem)
      ? settingsDefaultSystem
      : selectableGpus[0]?.systemId ?? ''
    setSystem(preferred)
    setGpuReady(true)
  }, [hydrated, catalogLoading, gpuReady, settingsDefaultSystem, selectableGpus])

  const defaultMaxNumTokens = DEFAULT_WORKLOAD.isl + DEFAULT_WORKLOAD.osl
  const [maxNumTokens, setMaxNumTokens] = React.useState(defaultMaxNumTokens)
  const [maxBatchSize, setMaxBatchSize] = React.useState(128)
  const [tpSize, setTpSize] = React.useState(1)
  const [ppSize, setPpSize] = React.useState(1)
  const [moeTpSize, setMoeTpSize] = React.useState('')
  const [moeEpSize, setMoeEpSize] = React.useState('')
  // Disagg: prefill and decode pools have independent parallelism.
  const [servingMode, setServingMode] = React.useState<'agg' | 'disagg'>('agg')
  const [prefillPar, setPrefillPar] = React.useState<PhaseParallelInput>({ tp: '1', pp: '1', moeTp: '', moeEp: '' })
  const [decodePar, setDecodePar] = React.useState<PhaseParallelInput>({ tp: '1', pp: '1', moeTp: '', moeEp: '' })
  const [memFractionKind, setMemFractionKind] = React.useState<MemoryFractionKind>('of_total')
  const [memFractionValue, setMemFractionValue] = React.useState(1.0)
  const memFractionValueUserEdited = React.useRef(false)
  // A fraction kind chosen by the reader or carried by a link; the backend
  // default only fills an unchanged control.
  const memFractionKindUserEdited = React.useRef(false)
  const [expanded, setExpanded] = React.useState<string[]>([])
  const [loading, setLoading] = React.useState(false)
  const [results, setResults] = React.useState<PhaseResult[]>([])
  const [error, setError] = React.useState<string | null>(null)
  const calcAbortRef = React.useRef<AbortController | null>(null)
  const [debugOpen, setDebugOpen] = React.useState(false)
  const [inputsDirty, setInputsDirty] = React.useState(false)
  const markInputsDirty = () => {
    if (results.length > 0 || loading) setInputsDirty(true)
  }
  const { onTestedOnlyChange, forgetPreviousSystem } = useTestedSystemRestore({
    system,
    catalog: catalogGpus,
    setTestedOnly,
    restoreSystem: value => { setSystem(value); markInputsDirty() },
  })

  React.useEffect(() => {
    if (!gpuReady || gpuOptionsLoading || (!testedOnly && selectableGpus.length === 0)) return
    const nextSystem = selectableGpus.some(gpu => gpu.systemId === system)
      ? system
      : selectableGpus[0]?.systemId ?? ''
    if (nextSystem !== system) {
      setSystem(nextSystem)
      if (results.length > 0 || loading) setInputsDirty(true)
    }
  }, [gpuReady, gpuOptionsLoading, system, selectableGpus, testedOnly, results.length, loading])

  const restoreLinkedSystem = React.useEffectEvent((pending: string) => {
    if (system === pending) return
    setSystem(pending)
    markInputsDirty()
  })

  // Accepting a shared simulator narrows the catalog, and the effect above
  // replaces a system that simulator does not offer. Put the linked system back
  // once it is selectable; declare this after the replacement so it wins.
  React.useEffect(() => {
    const pending = pendingLinkedSystem.current
    if (!pending || gpuOptionsLoading) return
    if (!selectableGpus.some(option => option.systemId === pending)) return
    pendingLinkedSystem.current = null
    restoreLinkedSystem(pending)
  }, [gpuOptionsLoading, selectableGpus])

  const [debugRequest, setDebugRequest] = React.useState<Record<string, unknown> | Record<string, unknown>[] | null>(null)
  const [debugResponse, setDebugResponse] = React.useState<Record<string, unknown> | Record<string, unknown>[] | null>(null)
  const [debugStatus, setDebugStatus] = React.useState<number | null>(null)
  const [debugDuration, setDebugDuration] = React.useState<number | null>(null)

  const [maxNumTokensInput, setMaxNumTokensInput] = React.useState(String(defaultMaxNumTokens))
  const [maxBatchSizeInput, setMaxBatchSizeInput] = React.useState('128')
  const [tpSizeInput, setTpSizeInput] = React.useState('1')
  const [ppSizeInput, setPpSizeInput] = React.useState('1')
  const [memFractionValueInput, setMemFractionValueInput] = React.useState('1.0')

  // A cleared or zero field keeps the last accepted number, so selection has
  // to consult validity; otherwise the chip keeps claiming a preset the form
  // no longer shows.
  const invalidMaxNumTokens = maxNumTokensInput === '' || parseInt(maxNumTokensInput, 10) < 1;

  // This page models one context budget, so the chip selection follows the
  // token total: clicking a preset writes that number and a shared view that
  // restores it must light the same chip. Two shapes with the same total are
  // indistinguishable here, which is why the matcher takes the first.
  const activePreset = invalidMaxNumTokens
    ? ''
    : (matchWorkloadPresetByTokens(
        workloadPresetOptions(getAppConfig().workloadPresets),
        maxNumTokens,
      )?.key ?? '')

  const applyPreset = (p: Pick<WorkloadPreset, 'key' | 'isl' | 'osl'>) => {
    if (calcAbortRef.current) {
      setLoading(false)
      calcAbortRef.current.abort()
    }
    const tokens = p.isl + p.osl
    setMaxNumTokens(tokens); setMaxNumTokensInput(String(tokens))
    setResults([])
    setInputsDirty(false)
  }

  const resetToDefaults = () => applyPreset(DEFAULT_WORKLOAD)

  // Selection follows the actual value, so typing a matching concurrency
  // selects the preset and changing it deselects without extra state.
  const activeConcurrencyPreset = matchConcurrencyPresetKey(getAppConfig().concurrencyPresets, maxBatchSizeInput)

  const applyConcurrencyPreset = (p: ConcurrencyPreset) => {
    setMaxBatchSize(p.concurrency); setMaxBatchSizeInput(String(p.concurrency))
    markInputsDirty()
  }

  // The backend and fraction the catalog reports are read here because both
  // the link's export side and the controls below need them.
  const selectedBackend = backendOptions.find(option => option.id === inferenceBackend)
  // Name the simulator that answered, with the catalog's label and release when
  // this build knows them. The response is the source; the request is not.
  const resultSimulatorLabel = (id: string) => {
    const entry = simulators.find(candidate => candidate.id === id)
    if (!entry) return id
    return entry.version ? `${entry.label} ${entry.version}` : entry.label
  }
  // The fraction the catalog states for this system, or null when it states
  // none. A simulator may leave the choice to its engine; then the control
  // stays blank and the request omits the field rather than sending a number
  // this view never showed.
  const catalogMemoryFraction = systemMemoryFraction(selectedBackend, system)
  const memFractionStated = memFractionValueUserEdited.current || catalogMemoryFraction != null

  // One row per link field this view owns: what it exports and what an incoming
  // link applies. The table is total over the fields the page binds, so a new
  // parameter fails to compile until it is bound here. The backend pair is
  // provenance read from settings, handled by `useLinkProvenance` below.
  const linkFields = defineAccessors(kvCacheLink, {
    model: { read: () => model || undefined, write: setModel },
    system: { read: () => system || undefined, write: setSystem },
    testedOnly: { read: () => testedOnly ? 'on' : undefined, write: value => setTestedOnly(value === 'on') },
    maxNumTokens: {
      read: () => maxNumTokens,
      write: (value) => {
        setMaxNumTokens(value)
        setMaxNumTokensInput(String(value))
      },
    },
    maxBatchSize: {
      read: () => maxBatchSize,
      write: (value) => { setMaxBatchSize(value); setMaxBatchSizeInput(String(value)) },
    },
    tp: {
      read: () => tpSize,
      write: (value) => { setTpSize(value); setTpSizeInput(String(value)) },
    },
    pp: {
      read: () => ppSize,
      write: (value) => { setPpSize(value); setPpSizeInput(String(value)) },
    },
    moeTp: {
      read: () => (moeTpSize ? parseInt(moeTpSize, 10) || undefined : undefined),
      write: (value) => setMoeTpSize(String(value)),
    },
    moeEp: {
      read: () => (moeEpSize ? parseInt(moeEpSize, 10) || undefined : undefined),
      write: (value) => setMoeEpSize(String(value)),
    },
    servingMode: { read: () => servingMode, write: setServingMode },
    // Pool parallelism belongs to a disaggregated view. Carrying it in an
    // aggregated link would describe controls the recipient cannot see.
    prefillTp: {
      read: () => (servingMode === 'disagg' ? parseInt(prefillPar.tp, 10) || undefined : undefined),
      write: (value) => setPrefillPar(c => ({ ...c, tp: String(value) })),
    },
    prefillPp: {
      read: () => (servingMode === 'disagg' ? parseInt(prefillPar.pp, 10) || undefined : undefined),
      write: (value) => setPrefillPar(c => ({ ...c, pp: String(value) })),
    },
    prefillMoeTp: {
      read: () => (servingMode === 'disagg' ? parseInt(prefillPar.moeTp, 10) || undefined : undefined),
      write: (value) => setPrefillPar(c => ({ ...c, moeTp: String(value) })),
    },
    prefillMoeEp: {
      read: () => (servingMode === 'disagg' ? parseInt(prefillPar.moeEp, 10) || undefined : undefined),
      write: (value) => setPrefillPar(c => ({ ...c, moeEp: String(value) })),
    },
    decodeTp: {
      read: () => (servingMode === 'disagg' ? parseInt(decodePar.tp, 10) || undefined : undefined),
      write: (value) => setDecodePar(c => ({ ...c, tp: String(value) })),
    },
    decodePp: {
      read: () => (servingMode === 'disagg' ? parseInt(decodePar.pp, 10) || undefined : undefined),
      write: (value) => setDecodePar(c => ({ ...c, pp: String(value) })),
    },
    decodeMoeTp: {
      read: () => (servingMode === 'disagg' ? parseInt(decodePar.moeTp, 10) || undefined : undefined),
      write: (value) => setDecodePar(c => ({ ...c, moeTp: String(value) })),
    },
    decodeMoeEp: {
      read: () => (servingMode === 'disagg' ? parseInt(decodePar.moeEp, 10) || undefined : undefined),
      write: (value) => setDecodePar(c => ({ ...c, moeEp: String(value) })),
    },
    memFractionKind: {
      read: () => memFractionKind,
      write: (value) => {
        // The linked kind is a choice; the backend default must not replace it.
        memFractionKindUserEdited.current = true
        setMemFractionKind(value)
      },
    },
    memFractionValue: {
      // Only a fraction this view shows and sends belongs in a link.
      read: () => (memFractionStated ? memFractionValue : undefined),
      write: (value) => {
        // Mark the fraction as chosen so the backend default does not replace it.
        memFractionValueUserEdited.current = true
        setMemFractionValue(value)
        setMemFractionValueInput(String(value))
      },
    },
  })

  // A shared view is applied once settings and the catalog have settled, so a
  // catalog default cannot overwrite a value the link asked for. URL values
  // change this view only; remembered defaults are left alone.
  const shared = useSharedView(kvCacheLink, {
    fields: linkFields,
    ready: hydrated && gpuReady && !catalogLoading,
    defaults: {
      maxNumTokens: defaultMaxNumTokens,
      maxBatchSize: 128,
      tp: 1,
      pp: 1,
      servingMode: 'agg',
      prefillTp: 1,
      prefillPp: 1,
      decodeTp: 1,
      decodePp: 1,
    } satisfies KvCacheLinkValues,
    // The page always sends the simulator, backend, and version Settings
    // resolves, so a link records them even though no control here edits them.
    provenance: {
      simulator,
      backend: inferenceBackend,
      backendVersion: backendVersion || undefined,
    },
    // A retained result no longer matches the view the link just applied.
    absent: { testedOnly: 'off' },
    onApplied: () => {
      forgetPreviousSystem()
      pendingLinkedSystem.current = null
      markInputsDirty()
    },
  })
  const linkWarnings = shared.warnings

  // The simulator, backend, and version are provenance, not page state: apply
  // a shared view's values to this session only, exactly as the other tools do,
  // so opening a link never rewrites saved settings. Declared after the shared
  // view so the parsed values it reads already exist.
  const { sharedSimulator, acceptSharedSimulator } = useLinkProvenance(
    () => shared.parsed?.values ?? null,
    hydrated && gpuReady && !catalogLoading,
  )

  const useSharedSimulator = () => {
    // The catalog narrows to the shared simulator on the next render, which can
    // replace a system that simulator does not offer. Keep the linked system to
    // re-apply once it is selectable again, and mark any visible output stale
    // because a different simulator will produce the next result.
    forgetPreviousSystem()
    pendingLinkedSystem.current = shared.parsed?.values?.system ?? null
    markInputsDirty()
    acceptSharedSimulator()
  }

  // Use the selected backend's catalog defaults for the memory controls. The
  // fields remain editable after the backend default has been applied.
  // The fraction is version-keyed, so prefer the selected system's own default;
  // the backend-level figure only describes the fleet's majority version.
  React.useEffect(() => {
    if (!hydrated || catalogLoading) return
    const selectedBackend = backendOptions.find(option => option.id === inferenceBackend)
    if (!selectedBackend) return

    const fraction = systemMemoryFraction(selectedBackend, system)
    if (fraction != null) {
      if (!memFractionValueUserEdited.current) {
        setMemFractionValue(fraction)
        setMemFractionValueInput(String(fraction))
      }
    } else if (!memFractionValueUserEdited.current) {
      // No catalog figure: leave the control blank so it reads as the
      // simulator's own default rather than a number this page invented.
      setMemFractionValue(1.0)
      setMemFractionValueInput('')
    }
    if (!memFractionKindUserEdited.current) {
      setMemFractionKind(selectedBackend.memoryFractionKind)
    }
  }, [inferenceBackend, backendOptions, catalogLoading, hydrated, system])

  const invalidMaxBatchSize = maxBatchSizeInput === '' || parseInt(maxBatchSizeInput, 10) < 1;
  const invalidTpSize = tpSizeInput === '' || parseInt(tpSizeInput, 10) < 1;
  const invalidPpSize = ppSizeInput === '' || parseInt(ppSizeInput, 10) < 1;
  const backendVersionLabel = backendVersion.trim()
    || (selectedBackend?.defaultVersion
      ? `simulator default (${selectedBackend.defaultVersion})`
      : 'simulator default')
  // A pinned release whose system default is unknown needs a stated fraction,
  // because the catalog cannot say the default still applies. A backend that
  // reports no fraction at all has nothing to pin, so it needs no override.
  const needsExplicitMemFraction = Boolean(
    catalogMemoryFraction != null &&
    backendVersion.trim() &&
    !memFractionValueUserEdited.current &&
    !hasDefaultMemoryFractionForVersion(selectedBackend, system, backendVersion),
  )
  const memFractionValueInvalidRange = memFractionValueInput === ''
    || !Number.isFinite(Number(memFractionValueInput))
    || Number(memFractionValueInput) < 0
    || Number(memFractionValueInput) > 1;
  const invalidMemFractionValue = needsExplicitMemFraction
    || (memFractionStated && memFractionValueInvalidRange);
  const invalidParallelism = servingMode === 'disagg'
    ? invalidPhaseParallel(prefillPar) || invalidPhaseParallel(decodePar)
    : invalidTpSize || invalidPpSize;

  const handleMaxNumTokensChange = (raw: string) => {
    const digits = raw.replace(/[^0-9]/g, '');
    setMaxNumTokensInput(digits);
    const n = parseInt(digits, 10);
    if (!isNaN(n) && n >= 1) setMaxNumTokens(n);
    markInputsDirty();
  };
  
  const handleMaxBatchSizeChange = (raw: string) => {
    const digits = raw.replace(/[^0-9]/g, '');
    setMaxBatchSizeInput(digits);
    const n = parseInt(digits, 10);
    if (!isNaN(n) && n >= 1) setMaxBatchSize(n);
    markInputsDirty();
  };

  // eslint-disable-next-line react-hooks/exhaustive-deps -- hydrated gates config.json readiness
  const modelItems: ComboBoxItem[] = React.useMemo(() => buildModelItems(catalogModels, modelSpecs, validatedModelIds), [catalogModels, modelSpecs, validatedModelIds, hydrated]);

  // HF config for models AISimulators can't resolve from its catalog (incl. tested models
  // outside the catalog). Fetched on model change, sent to /api/memory on calc.
  const [hfConfig, setHfConfig] = React.useState<Record<string, unknown> | null>(null);
  // Track which model the config belongs to so a stale fetch cannot validate a
  // newer, still-typing model ID.
  const [hfConfigModel, setHfConfigModel] = React.useState('');

  React.useEffect(() => {
    setHfConfig(null);
    setHfConfigModel('');
    if (catalogLoading || !needsHfConfig(model, catalogModels) || !model.includes('/')) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      fetchModelConfig(model, hfToken).then(r => {
        // Ignore a response for a model the user has since moved away from.
        if (!cancelled && r.success && r.config) {
          setHfConfig(r.config as Record<string, unknown>);
          setHfConfigModel(model);
        }
      });
    }, 500);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [model, hfToken, catalogModels, catalogLoading]);

  const handleTpSizeChange = (raw: string) => {
    const digits = raw.replace(/[^0-9]/g, '');
    setTpSizeInput(digits);
    const n = parseInt(digits, 10);
    if (!isNaN(n) && n >= 1) setTpSize(n);
    markInputsDirty();
  };

  const handlePpSizeChange = (raw: string) => {
    const digits = raw.replace(/[^0-9]/g, '');
    setPpSizeInput(digits);
    const n = parseInt(digits, 10);
    if (!isNaN(n) && n >= 1) setPpSize(n);
    markInputsDirty();
  };

  const handleMemFractionValueChange = (raw: string) => {
    const cleaned = raw.replace(/[^0-9.]/g, '')
    if (cleaned === '') {
      // Clearing the control returns to the simulator's own default: the
      // catalog's figure when it states one, nothing when it does not.
      memFractionValueUserEdited.current = false
      if (catalogMemoryFraction != null) {
        setMemFractionValue(catalogMemoryFraction)
        setMemFractionValueInput(String(catalogMemoryFraction))
      } else {
        setMemFractionValue(1.0)
        setMemFractionValueInput('')
      }
      markInputsDirty()
      return
    }
    memFractionValueUserEdited.current = true
    setMemFractionValueInput(cleaned);
    const n = Number(cleaned);
    if (Number.isFinite(n) && n >= 0 && n <= 1) setMemFractionValue(n);
    markInputsDirty();
  };

  const catalogMatch = MODEL_OPTIONS.includes(model)
  const kvModelStatus: ModelStatus = validatedModelIds.includes(model)
    ? 'supported'
    : catalogMatch ? 'catalog'
    : catalogLoading ? 'fetching'
    : model ? 'idle' : 'idle'

  useRememberDefaultModel(
    model,
    modelTouched.current &&
      (validatedModelIds.includes(model) || catalogMatch || hfConfigModel === model),
  )

  // The same builder the AISimulators client uses, so the proxied body and the
  // shared-view contract are audited against one payload rather than two.
  function buildRequestBody(par: PhaseParallel): Record<string, unknown> {
    return buildKvCachePayload({
      model_path: model,
      system,
      simulator,
      backend: inferenceBackend,
      backend_version: backendVersion.trim() || null,
      max_num_tokens: maxNumTokens,
      max_batch_size: maxBatchSize,
      tp_size: par.tp,
      pp_size: par.pp,
      moe_tp_size: par.moeTp > 0 ? par.moeTp : null,
      moe_ep_size: par.moeEp > 0 ? par.moeEp : null,
      memory_fraction_kind: memFractionKind,
      // Omitted when the view shows no fraction: the simulator applies its own.
      memory_fraction_value: memFractionStated ? memFractionValue : undefined,
      model_config: needsHfConfig(model, catalogModels) && hfConfig ? hfConfig : null,
    })
  }

  async function handleCalculate() {
    if (calcAbortRef.current) calcAbortRef.current.abort()
    const controller = new AbortController()
    calcAbortRef.current = controller

    setInputsDirty(false)
    setLoading(true)
    setError(null)
    setResults([])

    // One request per pool. Agg is a single unlabelled pool; disagg fans out to
    // prefill + decode, each with its own parallelism, against the same /memory
    // endpoint (which already takes tp/pp/moe dims).
    const phases: { label: string; par: PhaseParallel }[] = servingMode === 'disagg'
      ? [
          { label: 'Prefill', par: parsePhaseParallel(prefillPar) },
          { label: 'Decode', par: parsePhaseParallel(decodePar) },
        ]
      : [{ label: '', par: { tp: tpSize, pp: ppSize, moeTp: parseInt(moeTpSize, 10) || 0, moeEp: parseInt(moeEpSize, 10) || 0 } }]

    const requestBodies = phases.map(ph => ({ label: ph.label, body: buildRequestBody(ph.par) }))
    setDebugRequest(servingMode === 'disagg' ? requestBodies : requestBodies[0].body)
    setDebugResponse(null)
    setDebugStatus(null)
    setDebugDuration(null)

    const t0 = performance.now()

    try {
      const responses = await Promise.all(
        requestBodies.map(async ({ label, body }) => {
          const res = await fetch('/api/memory', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: controller.signal,
          })
          const data = await res.json()
          return { label, status: res.status, data }
        }),
      )

      if (controller.signal.aborted) return

      const failed = responses.find(r => r.data?.status === 'failed')

      setDebugResponse(servingMode === 'disagg' ? responses.map(r => r.data) : responses[0].data)
      setDebugStatus(failed?.status ?? responses[responses.length - 1].status)
      setDebugDuration(Math.round(performance.now() - t0))

      if (failed) {
        setError(failed.data.error?.message ?? 'An unexpected error occurred')
        return
      }

      setResults(responses.map(r => ({ label: r.label, result: r.data as KvCacheCalcResult })))
    } catch {
      if (controller.signal.aborted) return
      setDebugDuration(Math.round(performance.now() - t0))
      setError('Failed to connect to the server. Please try again.')
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }

  return (
    <div className={styles.page}>
      {/* Header */}
      <div className={styles.header}>
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16 }}>
          <div>
            <h1 className="gc-page-title">KV cache calculator</h1>
            <p className={styles.subtitle}>
              Calculate KV cache memory requirements for any model on supported GPU systems.
            </p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 'none' }}>
            <CopyLinkButton getUrl={shared.build} />
            <TourButton />
          </div>
        </div>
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

      {/* Input card */}
      <div className={`${styles.card} ${styles.inputCard}`} data-tour="model">
        <div className={styles.inputRow}>
          <div className={styles.field}>
            <ComboBox
              id="kv-model"
              value={model}
              onChange={(value, source) => { modelTouched.current = source === 'user'; setModel(value); markInputsDirty(); }}
              items={modelItems}
              placeholder="Type model name or select from dropdown..."
              allowCustom
              supportedModels={testedModelsAvailable || testedOnly ? validatedModelIds : undefined}
              testedOnly={testedOnly}
              onTestedOnlyChange={onTestedOnlyChange}
            />
          </div>

          <GpuSystemInput
            id="kv-gpu"
            value={system}
            onChange={value => {
              pendingLinkedSystem.current = null
              forgetPreviousSystem()
              setSystem(value)
              markInputsDirty()
              if (value) setDefaultSystem(value)
            }}
            gpuOptions={selectableGpus}
            emptyLabel={testedGpuEmpty ? 'No tested GPU systems for this model.' : undefined}
          />
        </div>
        {testedGpuEmpty && <TestedGpuEmptyState registryAvailable={testedModelsAvailable} />}

        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 16 }} data-tour="calculate">
          <Button
            variant="primary"
            onClick={handleCalculate}
            isDisabled={loading || gpuOptionsLoading || simulatorUnavailable || !selectableGpus.some(option => option.systemId === system) || !model.trim() || invalidMaxNumTokens || invalidMaxBatchSize || invalidParallelism || invalidMemFractionValue}
          >
            {loading ? 'Calculating…' : 'Calculate'}
          </Button>
        </div>
        {simulatorUnavailable && (
          <div style={{ marginTop: 12, fontSize: 13, color: 'var(--gc-danger)' }}>
            The capabilities for <strong>{support ? support.label : 'the selected simulator'}</strong> could not be read,
            so it cannot size a memory breakdown. Choose another simulator in Settings.
          </div>
        )}
      </div>
        {needsExplicitMemFraction && (
          <div className={styles.helperText} role="status" aria-live="polite">
            This version differs from the system default. Enter a memory fraction for the pinned version.
          </div>
        )}

      {inputsDirty && <WarningPanel warnings={['Inputs have changed since the last submitted calculation. Click Calculate to update results.']} />}

      {/* ---------- workload presets ---------- */}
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
      {hydrated && getAppConfig().concurrencyPresets.length > 0 && (
        <div data-tour="concurrency-presets" style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '12px' }}>
          <span style={{ fontSize: '12px', fontWeight: 600, fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--gc-text-2)', whiteSpace: 'nowrap' }}>Concurrency:</span>
          {getAppConfig().concurrencyPresets.map(p => (
            <Button key={p.key} className="gc-preset-button" variant={activeConcurrencyPreset === p.key ? 'secondary' : 'tertiary'} size="sm" aria-pressed={activeConcurrencyPreset === p.key} onClick={() => applyConcurrencyPreset(p)}>
              {p.label}
            </Button>
          ))}
        </div>
      )}

      {/* ---------- info strip ---------- */}
      <InfoStrip data-tour="workload">
        Based on your configuration — Maximum Number of Tokens (ISL + OSL): {maxNumTokens.toLocaleString()}, Batch Size: {maxBatchSize}. 
        {' '}<InfoStripAction onClick={() => setExpanded(expanded.includes('customize') ? expanded.filter(e => e !== 'customize') : [...expanded, 'customize'])}>
          Adjust? (edit fields below)
        </InfoStripAction>
      </InfoStrip>

      {/* ---------- customization section ---------- */}
      {expanded.includes('customize') && (
        <div className={styles.card} style={{ marginBottom: 16 }}>
          <div className={styles.advancedBody} style={{ padding: 20 }}>
            {/* Serving mode (agg / disagg) */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '8px', marginTop: '4px' }}>
              <span style={{ fontSize: '12px', fontWeight: 600, fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--gc-text-2)', whiteSpace: 'nowrap' }}>Serving mode:</span>
              <Button className="gc-preset-button" variant={servingMode === 'agg' ? 'secondary' : 'tertiary'} size="sm" aria-pressed={servingMode === 'agg'} onClick={() => { setServingMode('agg'); setResults([]); setInputsDirty(false); }}>Aggregated</Button>
              <Button className="gc-preset-button" variant={servingMode === 'disagg' ? 'secondary' : 'tertiary'} size="sm" aria-pressed={servingMode === 'disagg'} onClick={() => { setServingMode('disagg'); setResults([]); setInputsDirty(false); }}>Disaggregated</Button>
              {servingMode === 'disagg' && (
                <span style={{ fontSize: '12px', color: 'var(--gc-text-3)' }}>Prefill and decode run on separate GPU pools.</span>
              )}
            </div>
            {/* Serving config */}
            <div className={styles.advancedSectionLabel}>Serving config</div>
            {/* The backend and version are edited in Settings; this view only
                reports the pair it will send. */}
            <div className={styles.servingBackendLine}>
              Backend:{' '}
              <span className={styles.servingBackendValue}>
                {backendDisplayLabel(inferenceBackend)} · {backendVersionLabel}
              </span>
              {' · '}
              <a href="/settings#inference-backend" className={styles.requestLink}>
                Change backend or version in Settings →
              </a>
            </div>
            <div className={styles.advancedRow4}>
              <div className={styles.field}>
                <label htmlFor="kv-mem-val" className={styles.fieldLabel}>Memory fraction</label>
                <input
                  type="number"
                  id="kv-mem-val"
                  value={memFractionStated ? memFractionValueInput : ''}
                  placeholder={memFractionStated ? undefined : 'simulator default'}
                  onChange={e => handleMemFractionValueChange(e.target.value)}
                  min={0}
                  max={1}
                  step={0.05}
                  className={invalidMemFractionValue ? styles.paramInputInvalid : styles.numberInput}
                />
              </div>
              <div className={styles.field}>
                <label htmlFor="kv-mem-kind" className={styles.fieldLabel}>Fraction kind</label>
                <select
                  id="kv-mem-kind"
                  value={memFractionKind}
                  onChange={e => { memFractionKindUserEdited.current = true; setMemFractionKind(e.target.value as MemoryFractionKind); markInputsDirty(); }}
                  className={styles.gpuSelect}
                >
                  <option value="of_total">of_total</option>
                  <option value="of_free">of_free</option>
                </select>
              </div>
              <div className={styles.field}>
                <label htmlFor="kv-tokens" className={styles.fieldLabel}>Max num tokens</label>
                <input
                  type="number"
                  id="kv-tokens"
                  value={maxNumTokensInput}
                  onChange={e => handleMaxNumTokensChange(e.target.value)}
                  min={1}
                  className={invalidMaxNumTokens ? styles.paramInputInvalid : styles.numberInput}
                />
              </div>
              <div className={styles.field}>
                <label htmlFor="kv-batch" className={styles.fieldLabel}>Max batch size</label>
                <input
                  type="number"
                  id="kv-batch"
                  value={maxBatchSizeInput}
                  onChange={e => handleMaxBatchSizeChange(e.target.value)}
                  min={1}
                  className={invalidMaxBatchSize ? styles.paramInputInvalid : styles.numberInput}
                />
              </div>
            </div>

            {/* Parallelism */}
            <div className={styles.advancedSectionLabel}>Parallelism</div>

            {servingMode === 'agg' ? (
              <div className={styles.advancedRow4}>
                <div className={styles.field}>
                  <label htmlFor="kv-tp" className={styles.fieldLabel}>TP size</label>
                  <input
                    type="number"
                    id="kv-tp"
                    value={tpSizeInput}
                    onChange={e => handleTpSizeChange(e.target.value)}
                    min={1}
                    className={invalidTpSize ? styles.paramInputInvalid : styles.numberInput}
                  />
                </div>
                <div className={styles.field}>
                  <label htmlFor="kv-pp" className={styles.fieldLabel}>PP size</label>
                  <input
                    type="number"
                    id="kv-pp"
                    value={ppSizeInput}
                    onChange={e => handlePpSizeChange(e.target.value)}
                    min={1}
                    className={invalidPpSize ? styles.paramInputInvalid : styles.numberInput}
                  />
                </div>
                <div className={styles.field}>
                  <label htmlFor="kv-moe-tp" className={styles.fieldLabel}>MoE TP size</label>
                  <input
                    type="text"
                    id="kv-moe-tp"
                    value={moeTpSize}
                    onChange={e => { setMoeTpSize(e.target.value.replace(/[^0-9]/g, '')); markInputsDirty(); }}
                    placeholder="auto"
                    className={styles.numberInput}
                  />
                </div>
                <div className={styles.field}>
                  <label htmlFor="kv-moe-ep" className={styles.fieldLabel}>MoE EP size</label>
                  <input
                    type="text"
                    id="kv-moe-ep"
                    value={moeEpSize}
                    onChange={e => { setMoeEpSize(e.target.value.replace(/[^0-9]/g, '')); markInputsDirty(); }}
                    placeholder="auto"
                    className={styles.numberInput}
                  />
                </div>
              </div>
            ) : (
              <div className={styles.advancedRow4}>
                <div className={styles.field}>
                  <label htmlFor="kv-p-tp" className={styles.fieldLabel}>Prefill TP</label>
                  <input type="number" id="kv-p-tp" value={prefillPar.tp} min={1}
                    onChange={e => { setPrefillPar(p => ({ ...p, tp: e.target.value.replace(/[^0-9]/g, '') })); markInputsDirty(); }}
                    className={prefillPar.tp === '' || parseInt(prefillPar.tp, 10) < 1 ? styles.paramInputInvalid : styles.numberInput} />
                </div>
                <div className={styles.field}>
                  <label htmlFor="kv-p-pp" className={styles.fieldLabel}>Prefill PP</label>
                  <input type="number" id="kv-p-pp" value={prefillPar.pp} min={1}
                    onChange={e => { setPrefillPar(p => ({ ...p, pp: e.target.value.replace(/[^0-9]/g, '') })); markInputsDirty(); }}
                    className={prefillPar.pp === '' || parseInt(prefillPar.pp, 10) < 1 ? styles.paramInputInvalid : styles.numberInput} />
                </div>
                <div className={styles.field}>
                  <label htmlFor="kv-p-moe-tp" className={styles.fieldLabel}>Prefill MoE TP</label>
                  <input type="text" id="kv-p-moe-tp" value={prefillPar.moeTp} placeholder="auto"
                    onChange={e => { setPrefillPar(p => ({ ...p, moeTp: e.target.value.replace(/[^0-9]/g, '') })); markInputsDirty(); }}
                    className={styles.numberInput} />
                </div>
                <div className={styles.field}>
                  <label htmlFor="kv-p-moe-ep" className={styles.fieldLabel}>Prefill MoE EP</label>
                  <input type="text" id="kv-p-moe-ep" value={prefillPar.moeEp} placeholder="auto"
                    onChange={e => { setPrefillPar(p => ({ ...p, moeEp: e.target.value.replace(/[^0-9]/g, '') })); markInputsDirty(); }}
                    className={styles.numberInput} />
                </div>
                <div className={styles.field}>
                  <label htmlFor="kv-d-tp" className={styles.fieldLabel}>Decode TP</label>
                  <input type="number" id="kv-d-tp" value={decodePar.tp} min={1}
                    onChange={e => { setDecodePar(p => ({ ...p, tp: e.target.value.replace(/[^0-9]/g, '') })); markInputsDirty(); }}
                    className={decodePar.tp === '' || parseInt(decodePar.tp, 10) < 1 ? styles.paramInputInvalid : styles.numberInput} />
                </div>
                <div className={styles.field}>
                  <label htmlFor="kv-d-pp" className={styles.fieldLabel}>Decode PP</label>
                  <input type="number" id="kv-d-pp" value={decodePar.pp} min={1}
                    onChange={e => { setDecodePar(p => ({ ...p, pp: e.target.value.replace(/[^0-9]/g, '') })); markInputsDirty(); }}
                    className={decodePar.pp === '' || parseInt(decodePar.pp, 10) < 1 ? styles.paramInputInvalid : styles.numberInput} />
                </div>
                <div className={styles.field}>
                  <label htmlFor="kv-d-moe-tp" className={styles.fieldLabel}>Decode MoE TP</label>
                  <input type="text" id="kv-d-moe-tp" value={decodePar.moeTp} placeholder="auto"
                    onChange={e => { setDecodePar(p => ({ ...p, moeTp: e.target.value.replace(/[^0-9]/g, '') })); markInputsDirty(); }}
                    className={styles.numberInput} />
                </div>
                <div className={styles.field}>
                  <label htmlFor="kv-d-moe-ep" className={styles.fieldLabel}>Decode MoE EP</label>
                  <input type="text" id="kv-d-moe-ep" value={decodePar.moeEp} placeholder="auto"
                    onChange={e => { setDecodePar(p => ({ ...p, moeEp: e.target.value.replace(/[^0-9]/g, '') })); markInputsDirty(); }}
                    className={styles.numberInput} />
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Error */}
      {error && (
        <div className={styles.errorAlert}>
          <Alert variant={error.toLowerCase().includes('unsupported') ? 'warning' : 'danger'} title="Calculation failed" isInline>
            <p>{error}</p>
            <p style={{ marginTop: 8 }}>
              You can also try using our{' '}
              <a href="/predict" className={styles.errorLink}>
                Predict performance
              </a>{' '}
              for an approximate KV cache calculation.
            </p>
          </Alert>
        </div>
      )}

      {/* Loading */}
      {loading && (
        <div className={styles.loadingWrap}>
          <Spinner size="lg" />
          <span>Calculating KV cache requirements…</span>
        </div>
      )}

      {/* Placeholder */}
      {!loading && results.length === 0 && !error}

      {/* Results — one section per pool (agg = single unlabelled pool) */}
      {results.length > 0 && !loading && (
        <div data-tour="results">
          <div className={styles.helperText} style={{ marginBottom: 8 }}>
            Sized by {resultSimulatorLabel(results[0].result.metadata.simulator)}
          </div>
          {results.map(({ label, result }) => {
            const currentGpu = catalogGpus.find(g => g.systemId === result.metadata.system)
            return (
              <PhaseResults key={label || 'agg'} label={label} result={result} gpuLabel={currentGpu?.label} />
            )
          })}
        </div>
      )}

      {/* Debug panel */}
      <DebugPanel
        runs={exchangeRuns({ request: debugRequest, response: debugResponse })}
        status={debugStatus}
        duration={debugDuration}
        open={debugOpen}
        onToggle={setDebugOpen}
        endpoint="POST /api/memory"
      />
    </div>
  )
}

// ─── Sub-components ─────────────────────────────────────────────────────────


/** Full result rendering for one pool: tiles + memory breakdown + request detail. */
function PhaseResults({ label, result, gpuLabel }: PhaseResult & { gpuLabel?: string }) {
  const [flipped, setFlipped] = React.useState<Record<string, boolean>>({})
  const toggleFlip = (id: string) => setFlipped(prev => ({ ...prev, [id]: !prev[id] }))

  const animKv = useCountUp(result.kvCache.totalBytes, 800)
  const animPerToken = useCountUp(result.kvCache.perTokenBytes, 800)
  const animTokens = useCountUp(result.kvCache.totalTokens, 800)
  const animGpuCap = useCountUp(result.gpuCapacity.totalBytes, 800)

  return (
    <div className={styles.phaseBlock}>
      {label && <div className={styles.phaseTitle}>{label}</div>}

      {result.warnings.length > 0 && <WarningPanel warnings={result.warnings} />}

      <div className={styles.tilesGrid}>
        <TileCard
          id="total"
          dark
          label="Available for KV cache / GPU"
          value={formatBytes(animKv)}
          sub={`${result.kvCache.totalTokens.toLocaleString()} tokens capacity`}
          flipped={flipped.total ?? false}
          onFlip={() => toggleFlip('total')}
          backContent={
            <>
              <div className={styles.backTitle}>KV cache / GPU detail</div>
              <BackRow label="Raw bytes" value={result.kvCache.totalBytes.toLocaleString()} />
              <BackRow label="Total tokens" value={result.kvCache.totalTokens.toLocaleString()} />
              <BackRow label="Per token" value={`${result.kvCache.perTokenBytes.toLocaleString()} B`} />
              <BackRow label="Source" value={result.metadata.source} />
            </>
          }
        />

        <TileCard
          id="pertoken"
          label="Per token"
          value={formatBytes(animPerToken)}
          sub="KV cache memory per token"
          flipped={flipped.pertoken ?? false}
          onFlip={() => toggleFlip('pertoken')}
          backContent={
            <>
              <div className={styles.backTitle}>Per-token detail</div>
              <BackRow label="Bytes/token" value={result.kvCache.perTokenBytes.toLocaleString()} />
              <BackRow label="Total tokens" value={result.kvCache.totalTokens.toLocaleString()} />
            </>
          }
        />

        <TileCard
          id="tokens"
          label="Token capacity"
          value={animTokens.toLocaleString()}
          sub="Max tokens in KV cache"
          flipped={flipped.tokens ?? false}
          onFlip={() => toggleFlip('tokens')}
          backContent={
            <>
              <div className={styles.backTitle}>Capacity detail</div>
              <BackRow label="Total tokens" value={result.kvCache.totalTokens.toLocaleString()} />
              <BackRow label="KV size" value={formatBytes(result.kvCache.totalBytes)} />
              <BackRow label="Per token" value={`${result.kvCache.perTokenBytes.toLocaleString()} B`} />
            </>
          }
        />

        <TileCard
          id="gpu"
          label="GPU memory"
          value={formatBytes(animGpuCap)}
          sub={`${gpuLabel || result.metadata.system} total capacity`}
          flipped={flipped.gpu ?? false}
          onFlip={() => toggleFlip('gpu')}
          backContent={
            <>
              <div className={styles.backTitle}>GPU memory detail</div>
              <BackRow label="Total GPU" value={formatBytes(result.gpuCapacity.totalBytes)} />
              <BackRow label="KV cache" value={formatBytes(result.kvCache.totalBytes)} />
              <BackRow label="KV % of GPU" value={`${((result.kvCache.totalBytes / result.gpuCapacity.totalBytes) * 100).toFixed(1)}%`} />
            </>
          }
        />
      </div>

      <MemoryBreakdownSection result={result} />
      
    </div>
  )
}

interface TileCardProps {
  id: string
  dark?: boolean
  label: string
  value: string
  sub: string
  flipped: boolean
  onFlip: () => void
  backContent: React.ReactNode
}

function TileCard({ id, dark, label, value, sub, flipped, onFlip, backContent }: TileCardProps) {
  return (
    <div
      className={`${styles.tileCard} ${dark ? styles.tileDark : ''}`}
      role="button"
      tabIndex={0}
      aria-pressed={flipped}
      onClick={() => { if (!flipped) onFlip() }}
      onKeyDown={e => {
        if ((e.key === 'Enter' || e.key === ' ') && !flipped) {
          e.preventDefault()
          onFlip()
        }
      }}
    >
      {!flipped ? (
        <>
          <div className={styles.tileLabel}>{label}</div>
          <div className={styles.tileValue} data-testid={`kv-${id}-value`}>{value}</div>
          <div className={styles.tileSub}>{sub}</div>
          <span className={styles.seeMath}>&#8635; details</span>
        </>
      ) : (
        <>
          {backContent}
          <span
            className={styles.seeMath}
            role="button"
            tabIndex={0}
            onClick={e => { e.stopPropagation(); onFlip() }}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); onFlip() } }}
          >
            &#8635; flip back
          </span>
        </>
      )}
    </div>
  )
}

function BackRow({ label, value }: { label: string; value: string }) {
  return (
    <div className={styles.backRow}>
      <span className={styles.backRowLabel}>{label}</span>
      <span className={styles.backRowValue}>{value}</span>
    </div>
  )
}

function MemoryBreakdownSection({ result }: { result: KvCacheCalcResult }) {
  const segments = [
    { label: 'KV cache', bytes: result.kvCache.totalBytes, color: BREAKDOWN_COLORS.kv },
    { label: 'Weights', bytes: result.memoryBreakdown.weightsBytes, color: BREAKDOWN_COLORS.weights },
    { label: 'Activations', bytes: result.memoryBreakdown.activationsBytes, color: BREAKDOWN_COLORS.activations },
    { label: 'Runtime', bytes: result.memoryBreakdown.runtimeOverheadBytes, color: BREAKDOWN_COLORS.runtime },
  ]

  if (result.memoryBreakdown.commOverheadBytes > 0) {
    segments.push({ label: 'Comm', bytes: result.memoryBreakdown.commOverheadBytes, color: BREAKDOWN_COLORS.comm })
  }

  const totalUsed = segments.reduce((s, seg) => s + seg.bytes, 0)
  const gpuTotal = result.gpuCapacity.totalBytes
  const free = Math.max(0, gpuTotal - totalUsed)

  if (totalUsed === 0) return null

  return (
    <div className={styles.breakdownSection}>
      <div className={styles.breakdownTitle}>GPU memory breakdown</div>
      <div className={styles.memoryBar}>
        {segments.map((seg, i) => {
          const pct = gpuTotal > 0 ? (seg.bytes / gpuTotal) * 100 : (seg.bytes / totalUsed) * 100
          if (pct < 0.5) return null
          return (
            <div
              key={i}
              className={styles.memorySegment}
              style={{ width: `${pct}%`, background: seg.color }}
              title={`${seg.label}: ${formatBytes(seg.bytes)} (${pct.toFixed(1)}%)`}
            >
              {pct > 8 ? seg.label : ''}
            </div>
          )
        })}
        {free > 0 && gpuTotal > 0 && (
          <div
            className={styles.memorySegment}
            style={{ width: `${(free / gpuTotal) * 100}%`, background: 'var(--gc-border)', color: 'var(--gc-text-2)' }}
            title={`Free: ${formatBytes(free)}`}
          >
            {(free / gpuTotal) * 100 > 8 ? 'Free' : ''}
          </div>
        )}
      </div>
      <div className={styles.breakdownLegend}>
        {segments.map((seg, i) => (
          <span key={i}>
            <span className={styles.legendDot} style={{ background: seg.color }} />
            {seg.label}: {formatBytes(seg.bytes)}
          </span>
        ))}
        {free > 0 && gpuTotal > 0 && (
          <span>
            <span className={styles.legendDot} style={{ background: 'var(--gc-border)' }} />
            Free: {formatBytes(free)}
          </span>
        )}
      </div>
    </div>
  )
}
