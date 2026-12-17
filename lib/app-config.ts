import type { WorkloadPreset } from './workload-presets';
import type { ConcurrencyPreset } from './concurrency-presets';

/**
 * The defaults a deployment wants when its pages are shown inside a dashboard.
 *
 * A plugin page and the same site visited directly are two different front
 * doors, and an operator may want them to start from different assumptions.
 * These values are inputs, not capabilities: a saved choice always wins over
 * one, and the simulator is only used when the catalogue lists it, so a
 * deployment cannot name a simulator this service does not have. Deployment
 * actions remain gated by the pinned handshake, never by this block.
 */
export interface EmbeddedDefaults {
  /** Simulator a framed page starts on, when the catalogue offers it. */
  simulator?: string;
  /** Whether the deployment-artifact controls start switched on. */
  deploymentEnabled?: boolean;
  /** Deployment target to use until the reader saves one of their own. */
  deploymentTarget?: string;
}

export interface AppConfig {
  defaultModel: string;
  defaultSystem: string;
  defaultOpenModel: string;
  defaultFrontierModel: string;
  defaultBackend: string;
  embeddedDefaults: EmbeddedDefaults;
  approvedModels: string[];
  huggingFaceModels: string[];
  suggestedModelNames: string[];
  modelRequestUrl: string;
  workloadPresets: WorkloadPreset[];
  concurrencyPresets: ConcurrencyPreset[];
}

/**
 * Read the embedded profile, keeping only well-formed entries.
 *
 * Unknown keys are ignored rather than rejected: a deployment may be newer
 * than the build it serves, and a default it does not understand is not a
 * reason to lose the ones it does.
 */
function parseEmbeddedDefaults(value: unknown): EmbeddedDefaults {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const text = (entry: unknown) => (typeof entry === 'string' && entry.trim() !== '' ? entry : undefined);
  return {
    simulator: text(record.simulator),
    deploymentEnabled: typeof record.deploymentEnabled === 'boolean' ? record.deploymentEnabled : undefined,
    deploymentTarget: text(record.deploymentTarget),
  };
}

// Hardcoded fallback — used if /config.json fails to load
const FALLBACK: AppConfig = {
  defaultModel: 'Qwen/Qwen3-32B',
  defaultSystem: 'h200_sxm',
  defaultOpenModel: 'Qwen/Qwen3-32B',
  defaultFrontierModel: 'claude-fable-5',
  defaultBackend: 'vllm',
  embeddedDefaults: {},
  approvedModels: [],
  huggingFaceModels: [],
  suggestedModelNames: [],
  modelRequestUrl: '',
  workloadPresets: [],
  concurrencyPresets: [],
};

let cached: AppConfig | null = null;

export async function loadAppConfig(): Promise<AppConfig> {
  if (cached) return cached;
  try {
    const res = await fetch('/config.json');
    if (!res.ok) throw new Error(`config.json fetch failed (${res.status})`);
    const data = await res.json() as Partial<AppConfig>;
    cached = {
      defaultModel: data.defaultModel ?? FALLBACK.defaultModel,
      defaultSystem: data.defaultSystem ?? FALLBACK.defaultSystem,
      defaultOpenModel: data.defaultOpenModel ?? FALLBACK.defaultOpenModel,
      defaultFrontierModel: data.defaultFrontierModel ?? FALLBACK.defaultFrontierModel,
      defaultBackend: data.defaultBackend ?? FALLBACK.defaultBackend,
      embeddedDefaults: parseEmbeddedDefaults(data.embeddedDefaults),
      approvedModels: Array.isArray(data.approvedModels)
        ? data.approvedModels.filter((model): model is string => typeof model === 'string')
        : FALLBACK.approvedModels,
      huggingFaceModels: data.huggingFaceModels ?? FALLBACK.huggingFaceModels,
      suggestedModelNames: data.suggestedModelNames ?? FALLBACK.suggestedModelNames,
      modelRequestUrl: data.modelRequestUrl ?? FALLBACK.modelRequestUrl,
      workloadPresets: data.workloadPresets ?? FALLBACK.workloadPresets,
      concurrencyPresets: data.concurrencyPresets ?? FALLBACK.concurrencyPresets,
    };
  } catch {
    cached = FALLBACK;
  }
  return cached;
}

// Synchronous read after loadAppConfig() has been awaited — returns fallback until then
export function getAppConfig(): AppConfig {
  return cached ?? FALLBACK;
}
