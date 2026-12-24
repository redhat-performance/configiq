'use client';

import * as React from 'react';
import { loadAppConfig } from '@/lib/app-config';
import { useCatalog } from '@/lib/hooks/useCatalog';
import { isFramed } from '@/lib/embed/framed';
import { normalizeSimulatorId, simulatorIdMigrations } from '@/lib/simulator-ids';

export type InferenceBackend = 'vllm' | 'tensorrt-llm' | 'sglang';

/**
 * Provenance carried by a shared link, applied for the current session only.
 * Omitted fields keep the user's own settings.
 */
export interface SessionViewOverride {
  simulator?: Simulator;
  backend?: InferenceBackend;
  backendVersion?: string;
}
/**
 * A simulator identifier discovered from GET /simulators. It is deliberately an
 * open string: the backend service owns the list, and a build of this app must
 * keep working when a simulator is added or retired.
 */
export type Simulator = string;
/** Empty means "no explicit choice"; the catalog's default simulator applies. */
const NO_SIMULATOR = '';

/**
 * Whether a simulator advertises support for a backend. The answer comes from
 * that simulator's own catalog entry, never from a table in this file.
 */
export function simulatorSupportsBackend(
  simulator: Simulator,
  backend: InferenceBackend,
  support: { backends: Array<{ id: string }> } | undefined,
): boolean {
  if (!simulator) return true
  return support?.backends.some(option => option.id === backend) ?? true
}
// A hosted-model pricing feed. 'merged' is the one constant the API always
// exposes; the individual feeds (openrouter, litellm, …) are discovered at
// runtime from /health, so this is intentionally an open string rather than a
// closed union — new feeds appear (and retired ones disappear) with no
// frontend change.
export type PricingSource = string;
export const DEFAULT_PRICING_SOURCE = 'merged';

const STORAGE_KEYS = {
  defaultModel: 'settings_default_model',
  defaultSystem: 'settings_default_system',
  hfToken: 'hf_token',
  inferenceBackend: 'settings_inference_backend',
  simulator: 'settings_simulator',
  // v2: the old key held the fleet-wide newest version, which is not queryable
  // on every system. Dropping it clears those stale literal pins.
  backendVersion: 'settings_backend_version_v2',
  costingsEnabled: 'settings_costings_enabled',
  /** Retired setting. Read only to delete a value an earlier version saved. */
  retiredDeploymentEnabled: 'settings_deployment_enabled',
  deploymentTarget: 'settings_deployment_target',
  preferredCloudProvider: 'settings_preferred_cloud_provider',
  pricingSource: 'settings_pricing_source',
  recipesIncludeOlder: 'settings_recipes_include_older',
  recipesIncludeNewer: 'settings_recipes_include_newer',
} as const;

/**
 * A version pin means something different in each simulator (an AISim
 * namespace vs. a literal engine release), so it is stored per simulator.
 * On load, the default simulator migrates the legacy unsuffixed key to its
 * scoped key.
 */
function versionStorageKey(simulator: Simulator): string {
  return `${STORAGE_KEYS.backendVersion}:${simulator || '_default'}`;
}

/**
 * Move a version pin saved under a retired simulator id to the current one.
 *
 * Storage can be readable but not writable, in which case a copy throws. That
 * must not stop the provider from hydrating: the caller still uses the pin
 * from the returned map, and the retired key stays for the next load to retry.
 * Only a successful copy removes it.
 */
function migrateRetiredVersions(): Map<string, string> {
  const carried = new Map<string, string>();
  for (const [retired, current] of simulatorIdMigrations()) {
    const retiredKey = versionStorageKey(retired);
    const retiredPin = localStorage.getItem(retiredKey);
    if (retiredPin === null) continue;
    const currentKey = versionStorageKey(current);
    if (localStorage.getItem(currentKey) !== null) {
      // The current key already holds the reader's choice; drop the stale
      // retired copy so it cannot be migrated again later.
      try {
        localStorage.removeItem(retiredKey);
      } catch {
        // Keep it for a later attempt; it is stale, not lost.
      }
      continue;
    }
    try {
      localStorage.setItem(currentKey, retiredPin);
      localStorage.removeItem(retiredKey);
    } catch {
      carried.set(currentKey, retiredPin);
    }
  }
  return carried;
}

interface SettingsState {
  hydrated: boolean;
  defaultModel: string;
  defaultSystem: string;
  hfToken: string;
  inferenceBackend: InferenceBackend;
  simulator: Simulator;
  backendVersion: string;
  costingsEnabled: boolean;
  /**
   * Deployment target saved by the reader, or null to use a default. The
   * service owns which target is its default; this is only an override.
   */
  deploymentTarget: string | null;
  /**
   * Deployment target this deployment starts framed pages on, or null. Used
   * only while the reader has saved no target of their own; the target catalog
   * still decides whether that id exists and is available here.
   */
  defaultDeploymentTarget: string | null;
  preferredCloudProvider: string | null;
  pricingSource: PricingSource;
  /**
   * Whether the Recipes page also lists recipes for releases older or newer than
   * the cluster's. Both start off. A recipe for a newer release can be inspected
   * and downloaded as published, never deployed, so turning this on adds nothing
   * a reader could deploy by mistake.
   */
  recipesIncludeOlder: boolean;
  recipesIncludeNewer: boolean;
  setDefaultModel: (v: string) => void;
  setDefaultSystem: (v: string) => void;
  setHfToken: (v: string) => void;
  setInferenceBackend: (v: InferenceBackend) => void;
  setSimulator: (v: Simulator) => void;
  setBackendVersion: (v: string) => void;
  /**
   * Apply a shared view's provenance for this session only. Never written to
   * localStorage: opening someone else's link must not change your defaults.
   */
  applyViewForSession: (view: SessionViewOverride) => void;
  setCostingsEnabled: (v: boolean) => void;
  setDeploymentTarget: (v: string | null) => void;
  setPreferredCloudProvider: (v: string | null) => void;
  setPricingSource: (v: PricingSource) => void;
  setRecipesIncludeOlder: (v: boolean) => void;
  setRecipesIncludeNewer: (v: boolean) => void;
}

const SettingsContext = React.createContext<SettingsState>({
  hydrated: false,
  defaultModel: '',
  defaultSystem: '',
  hfToken: '',
  inferenceBackend: 'vllm',
  simulator: NO_SIMULATOR,
  backendVersion: '',
  costingsEnabled: false,
  deploymentTarget: null,
  defaultDeploymentTarget: null,
  preferredCloudProvider: null,
  pricingSource: 'merged',
  recipesIncludeOlder: false,
  recipesIncludeNewer: false,
  setDefaultModel: () => {},
  setDefaultSystem: () => {},
  setHfToken: () => {},
  setInferenceBackend: () => {},
  setSimulator: () => {},
  setBackendVersion: () => {},
  applyViewForSession: () => {},
  setCostingsEnabled: () => {},
  setDeploymentTarget: () => {},
  setPreferredCloudProvider: () => {},
  setPricingSource: () => {},
  setRecipesIncludeOlder: () => {},
  setRecipesIncludeNewer: () => {},
});

export function SettingsProvider({ children }: { children: React.ReactNode }) {
  const { simulators, isLoading: catalogLoading } = useCatalog();
  // The default is the entry the catalogue marks as such; fall back to the
  // first in service order, matching how the proxy resolves a missing flag.
  const defaultSimulator = simulators.find(entry => entry.default)?.id ?? simulators[0]?.id ?? '';
  const [hydrated, setHydrated] = React.useState(false);
  const [defaultModel, setDefaultModelState] = React.useState('');
  const [defaultSystem, setDefaultSystemState] = React.useState('');
  const [hfToken, setHfTokenState] = React.useState('');
  const [inferenceBackendState, setInferenceBackendState] = React.useState<InferenceBackend>('vllm');
  // An explicit choice; empty means the catalog's default simulator applies.
  const [simulatorChoice, setSimulatorChoiceState] = React.useState<Simulator>(NO_SIMULATOR);
  const [sessionOverride, setSessionOverride] = React.useState<SessionViewOverride | null>(null);
  const simulator = sessionOverride?.simulator ?? (simulatorChoice || defaultSimulator);
  const [backendVersionState, setBackendVersionState] = React.useState('');
  const backendVersion = sessionOverride?.backendVersion ?? backendVersionState;
  const inferenceBackend = sessionOverride?.backend ?? inferenceBackendState;
  const [costingsEnabled, setCostingsEnabledState] = React.useState(false);
  const [deploymentTarget, setDeploymentTargetState] = React.useState<string | null>(null);
  const [defaultDeploymentTarget, setDefaultDeploymentTargetState] = React.useState<string | null>(null);
  const [preferredCloudProvider, setPreferredCloudProviderState] = React.useState<string | null>(null);
  const [pricingSource, setPricingSourceState] = React.useState<PricingSource>(DEFAULT_PRICING_SOURCE);
  const [recipesIncludeOlder, setRecipesIncludeOlderState] = React.useState(false);
  const [recipesIncludeNewer, setRecipesIncludeNewerState] = React.useState(false);

  const initialized = React.useRef(false);
  React.useEffect(() => {
    // Wait for the catalog so a saved default model's simulator pin migrates to
    // the right per-simulator key. A failed catalog still hydrates below.
    if (catalogLoading || initialized.current) return;
    initialized.current = true;

    async function init() {
      // Load config.json first — gives us the defaults to fall back to
      const config = await loadAppConfig();

      // A framed page is a plugin page, and the deployment may want it to start
      // from different assumptions than the same site visited directly. Read at
      // call time, because the frame — and therefore this answer — is per
      // document, not per build. These are only defaults: a saved choice below
      // always wins, and nothing here grants an action.
      const embedded = isFramed(window) ? config.embeddedDefaults : null;

      // localStorage overrides config; null means "never saved by user" so use config default
      const savedModel = localStorage.getItem(STORAGE_KEYS.defaultModel);
      setDefaultModelState(savedModel !== null ? savedModel : config.defaultModel);

      const savedSystem = localStorage.getItem(STORAGE_KEYS.defaultSystem);
      setDefaultSystemState(savedSystem !== null ? savedSystem : config.defaultSystem);

      setHfTokenState(localStorage.getItem(STORAGE_KEYS.hfToken) ?? '');

      const savedBackend = localStorage.getItem(STORAGE_KEYS.inferenceBackend) as InferenceBackend | null;
      const activeBackend: InferenceBackend = savedBackend ?? config.defaultBackend as InferenceBackend;
      setInferenceBackendState(activeBackend);

      // The simulator id is an open string discovered from the service; keep
      // whatever was saved. An unknown or retired id surfaces the API's
      // explicit error instead of being silently replaced with another
      // simulator here. The one exception is an id this app itself renamed:
      // reading it as the current id is a data migration, not a substitution.
      const rawSimulator = localStorage.getItem(STORAGE_KEYS.simulator) ?? '';
      const savedSimulator = normalizeSimulatorId(rawSimulator);

      // A deployment-configured default is a suggestion, so it only applies
      // when the catalogue offers that simulator. One this service does not
      // list is dropped here, and the catalogue's own default applies instead —
      // a page must never start on an id it cannot select.
      const preferredSimulator = embedded?.simulator ?? '';
      const profileSimulator = preferredSimulator !== ''
        && simulators.some(entry => entry.id === preferredSimulator)
        ? preferredSimulator
        : '';
      // What this profile rests on when the reader has not chosen: their saved
      // simulator, else the configured default, else the catalogue's own.
      const restingSimulator = savedSimulator || profileSimulator || defaultSimulator;
      setSimulatorChoiceState(savedSimulator || profileSimulator);

      // A pin saved before a simulator rename sits under the retired id,
      // whichever simulator the profile rests on: an explicit choice, or the
      // catalog default the retired id used to name. Move it to the current
      // key on every load, so a profile that later switches to that simulator
      // still finds the reader's choice. An existing current-key value wins,
      // including an explicit empty string.
      const carriedVersions = migrateRetiredVersions();

      const activeVersionKey = versionStorageKey(restingSimulator);
      // The legacy unsuffixed key only ever held the default simulator's pin,
      // so migrate it to the simulator this profile actually resolves to.
      const legacyVersion = localStorage.getItem(STORAGE_KEYS.backendVersion);
      const savedVersion = localStorage.getItem(activeVersionKey)
        ?? carriedVersions.get(activeVersionKey)
        ?? legacyVersion;
      setBackendVersionState(savedVersion ?? '');
      if (legacyVersion !== null) {
        localStorage.setItem(activeVersionKey, legacyVersion);
        localStorage.removeItem(STORAGE_KEYS.backendVersion);
      }

      const savedCostings = localStorage.getItem(STORAGE_KEYS.costingsEnabled);
      setCostingsEnabledState(savedCostings === 'true');

      // The experimental switch this key held is gone: availability is a
      // capability now, so a saved value would only be a stale preference.
      localStorage.removeItem(STORAGE_KEYS.retiredDeploymentEnabled);

      // An absent key means "no saved override"; do not persist a resolved id.
      setDeploymentTargetState(localStorage.getItem(STORAGE_KEYS.deploymentTarget));
      // The configured default is not a saved choice: the deploy dialogs read
      // it as a fallback, and the target catalog has the final say.
      setDefaultDeploymentTargetState(embedded?.deploymentTarget ?? null);

      setPreferredCloudProviderState(localStorage.getItem(STORAGE_KEYS.preferredCloudProvider));

      // Any non-empty string is accepted; feeds are validated at fetch time by
      // the API (which 400s on an unknown source) and the Sources selector
      // resets to merged if the persisted feed is no longer offered.
      const savedPricingSource = localStorage.getItem(STORAGE_KEYS.pricingSource);
      if (savedPricingSource) {
        setPricingSourceState(savedPricingSource);
      }

      setRecipesIncludeOlderState(localStorage.getItem(STORAGE_KEYS.recipesIncludeOlder) === 'true');
      setRecipesIncludeNewerState(localStorage.getItem(STORAGE_KEYS.recipesIncludeNewer) === 'true');

      setHydrated(true);
    }
    init();
  }, [catalogLoading, defaultSimulator, simulators]);

  const setDefaultModel = React.useCallback((v: string) => {
    setDefaultModelState(v);
    localStorage.setItem(STORAGE_KEYS.defaultModel, v);
  }, []);

  const setDefaultSystem = React.useCallback((v: string) => {
    setDefaultSystemState(v);
    localStorage.setItem(STORAGE_KEYS.defaultSystem, v);
  }, []);

  const setHfToken = React.useCallback((v: string) => {
    setHfTokenState(v);
    if (v) {
      localStorage.setItem(STORAGE_KEYS.hfToken, v);
    } else {
      localStorage.removeItem(STORAGE_KEYS.hfToken);
    }
  }, []);

  // The simulator whose settings a change is saved under. A shared view can
  // override the simulator for this session only, and changing the backend or
  // version ends that override: the value belongs to the simulator the profile
  // will rest on, not to the one the link borrowed for a moment.
  const restingSimulator = simulatorChoice || defaultSimulator;

  const setInferenceBackend = React.useCallback((v: InferenceBackend) => {
    setSessionOverride(null);
    setInferenceBackendState(v);
    localStorage.setItem(STORAGE_KEYS.inferenceBackend, v);
    // Settings resolves the backend's default version from the live catalog.
    setBackendVersionState('');
    localStorage.setItem(versionStorageKey(restingSimulator), '');
  }, [restingSimulator]);

  const setSimulator = React.useCallback((v: Simulator) => {
    // An explicit choice ends any shared-view override.
    setSessionOverride(null);
    setSimulatorChoiceState(v);
    localStorage.setItem(STORAGE_KEYS.simulator, v);
    // Load the version saved for the simulator being switched to. The two
    // simulators' version namespaces are unrelated, so never carry one over.
    setBackendVersionState(localStorage.getItem(versionStorageKey(v)) ?? '');
  }, []);

  const setBackendVersion = React.useCallback((v: string) => {
    setSessionOverride(null);
    setBackendVersionState(v);
    localStorage.setItem(versionStorageKey(restingSimulator), v);
  }, [restingSimulator]);

  const applyViewForSession = React.useCallback((view: SessionViewOverride) => {
    setSessionOverride(view);
  }, []);

  const setCostingsEnabled = React.useCallback((v: boolean) => {
    setCostingsEnabledState(v);
    localStorage.setItem(STORAGE_KEYS.costingsEnabled, String(v));
  }, []);

  const setDeploymentTarget = React.useCallback((v: string | null) => {
    setDeploymentTargetState(v);
    if (v) {
      localStorage.setItem(STORAGE_KEYS.deploymentTarget, v);
    } else {
      localStorage.removeItem(STORAGE_KEYS.deploymentTarget);
    }
  }, []);

  const setPreferredCloudProvider = React.useCallback((v: string | null) => {
    setPreferredCloudProviderState(v);
    if (v) {
      localStorage.setItem(STORAGE_KEYS.preferredCloudProvider, v);
    } else {
      localStorage.removeItem(STORAGE_KEYS.preferredCloudProvider);
    }
  }, []);

  const setPricingSource = React.useCallback((v: PricingSource) => {
    setPricingSourceState(v);
    localStorage.setItem(STORAGE_KEYS.pricingSource, v);
  }, []);

  const setRecipesIncludeOlder = React.useCallback((v: boolean) => {
    setRecipesIncludeOlderState(v);
    localStorage.setItem(STORAGE_KEYS.recipesIncludeOlder, String(v));
  }, []);

  const setRecipesIncludeNewer = React.useCallback((v: boolean) => {
    setRecipesIncludeNewerState(v);
    localStorage.setItem(STORAGE_KEYS.recipesIncludeNewer, String(v));
  }, []);

  const value = React.useMemo<SettingsState>(
    () => ({
      hydrated, defaultModel, defaultSystem, hfToken, inferenceBackend, simulator, backendVersion,
      costingsEnabled, deploymentTarget, defaultDeploymentTarget, preferredCloudProvider, pricingSource,
      recipesIncludeOlder, recipesIncludeNewer,
      setDefaultModel, setDefaultSystem, setHfToken, setInferenceBackend, setSimulator, setBackendVersion,
      applyViewForSession,
      setCostingsEnabled, setDeploymentTarget, setPreferredCloudProvider, setPricingSource,
      setRecipesIncludeOlder, setRecipesIncludeNewer,
    }),
    [hydrated, defaultModel, defaultSystem, hfToken, inferenceBackend, simulator, backendVersion,
     costingsEnabled, deploymentTarget, defaultDeploymentTarget, preferredCloudProvider, pricingSource,
     recipesIncludeOlder, recipesIncludeNewer,
     setDefaultModel, setDefaultSystem, setHfToken, setInferenceBackend, setSimulator, setBackendVersion,
     applyViewForSession,
     setCostingsEnabled, setDeploymentTarget, setPreferredCloudProvider, setPricingSource,
     setRecipesIncludeOlder, setRecipesIncludeNewer],
  );

  return (
    <SettingsContext.Provider value={value}>
      {children}
    </SettingsContext.Provider>
  );
}

export function useSettings(): SettingsState {
  return React.useContext(SettingsContext);
}
