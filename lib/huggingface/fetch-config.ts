/**
 * Model config lookup, through this deployment's own route.
 *
 * The request goes to `/api/hf-config`, which resolves the configured model
 * source server-side. The browser must not call a public model hub directly:
 * an install whose hub is a mirror, or which has none, would otherwise be
 * decided by the visitor's network rather than by the operator's configuration,
 * and a page that needs a config would hang before reporting anything.
 *
 * The route is the only place that knows a hub URL. This module keeps the
 * result shape its callers already handle.
 */

export interface HFModelConfig {
  // Common fields across models
  model_type?: string
  architectures?: string[]
  hidden_size?: number
  num_hidden_layers?: number
  num_attention_heads?: number
  num_key_value_heads?: number
  intermediate_size?: number
  vocab_size?: number
  max_position_embeddings?: number

  // MLA-specific (DeepSeek)
  kv_lora_rank?: number
  qk_rope_head_dim?: number
  qk_nope_head_dim?: number
  v_head_dim?: number

  // CLA-specific (Hunyuan)
  use_cla?: boolean
  cla_share_factor?: number

  // Sliding window (Mistral, Qwen)
  sliding_window?: number | null
  use_sliding_window?: boolean

  // MoE-specific
  num_local_experts?: number
  num_experts_per_tok?: number

  // SSM-specific (Mamba, Jamba)
  state_size?: number
  conv_kernel?: number
  expand?: number

  // Other common fields
  rope_theta?: number
  rms_norm_eps?: number
  tie_word_embeddings?: boolean
  torch_dtype?: string

  // Catch-all for unknown fields
  [key: string]: any
}

export interface FetchResult {
  success: boolean
  config?: HFModelConfig
  error?: string
  source: 'cache' | 'huggingface' | 'catalog'
}

/** The route answers a rejected lookup with `{ error, message }`. */
interface ConfigErrorPayload {
  error?: 'gated' | 'not_found' | 'network_error' | 'invalid_model_id' | 'unconfigured'
  message?: string
}

const REQUEST_TIMEOUT_MS = 15_000

// In-memory cache to avoid repeated fetches
const configCache = new Map<string, HFModelConfig>()

/** A repository of pre-quantised weights has no `config.json` to read. */
function looksQuantized(modelId: string): boolean {
  const lowered = modelId.toLowerCase()
  return lowered.includes('gguf') || lowered.includes('-ggml')
}

function failureMessage(payload: ConfigErrorPayload | null, modelId: string, status: number): string {
  if (payload?.error === 'not_found' && looksQuantized(modelId)) {
    return `This appears to be a GGUF/quantized model repository. GGUF repos don't have config.json. `
      + `Please use the original base model instead (e.g. "google/gemma-2-12b-it" instead of `
      + `"unsloth/gemma-4-12b-it-GGUF").`
  }
  if (payload?.message) return payload.message
  if (payload?.error === 'gated') return 'Model is gated or private. Add an access token above for accurate results.'
  if (status === 404) return 'Model not found on the configured model hub. Check the model name spelling.'
  return `Model configuration unavailable (HTTP ${status}). Using estimated config.`
}

/**
 * Fetch a model's `config.json` through the deployment's model-config route.
 *
 * @param modelId - Model id in `owner/name` form
 * @param hfToken - Optional access token, forwarded for gated models
 */
export async function fetchModelConfig(
  modelId: string,
  hfToken?: string
): Promise<FetchResult> {
  if (configCache.has(modelId)) {
    return {
      success: true,
      config: configCache.get(modelId)!,
      source: 'cache'
    }
  }

  const headers: HeadersInit = { Accept: 'application/json' }
  if (hfToken?.trim()) headers['x-hf-token'] = hfToken.trim()

  try {
    const response = await fetch(`/api/hf-config?model=${encodeURIComponent(modelId)}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })

    const payload = await response.json().catch(() => null) as
      | ({ config?: HFModelConfig } & ConfigErrorPayload)
      | null

    if (!response.ok || !payload?.config) {
      return {
        success: false,
        error: failureMessage(payload, modelId, response.status),
        source: 'huggingface'
      }
    }

    const config = payload.config

    // Validate that it's actually a model config. Accept if it has the standard
    // architecture fields, or the SSM-specific ones that stand in for them.
    const hasStandardFields = config.model_type || config.architectures
    const hasSsmFields = config.ssm_cfg != null || config.d_model != null

    if (!hasStandardFields && !hasSsmFields) {
      return {
        success: false,
        error: 'Invalid config.json - missing model_type or architectures field',
        source: 'huggingface'
      }
    }

    configCache.set(modelId, config)

    return {
      success: true,
      config,
      source: 'huggingface'
    }
  } catch (error) {
    if (error instanceof Error) {
      if (error.name === 'AbortError' || error.name === 'TimeoutError') {
        return {
          success: false,
          error: 'Request timeout - the model hub took too long to respond. Try again.',
          source: 'huggingface'
        }
      }
      return {
        success: false,
        error: `Network error: ${error.message}`,
        source: 'huggingface'
      }
    }
    return {
      success: false,
      error: 'Unknown error occurred while fetching config',
      source: 'huggingface'
    }
  }
}

/**
 * Extract parameter count from config
 * Estimates based on architecture if not explicitly provided
 */
export function extractParamCount(config: HFModelConfig): number {
  // Some configs have explicit parameter count
  if (config.num_parameters) {
    return config.num_parameters
  }

  // Estimate from architecture
  const {
    hidden_size = 4096,
    num_hidden_layers = 32,
    intermediate_size = 11008,
    vocab_size = 32000,
    num_attention_heads = 32
  } = config

  // Rough estimation formula:
  // Params ≈ vocab_size × hidden_size (embeddings)
  //        + num_layers × (4 × hidden_size² + 2 × hidden_size × intermediate_size)
  //        + vocab_size × hidden_size (output)

  const embedding_params = vocab_size * hidden_size
  const attention_params = 4 * hidden_size * hidden_size
  const ffn_params = 2 * hidden_size * intermediate_size
  const layer_params = attention_params + ffn_params
  const total_params = embedding_params * 2 + (num_hidden_layers * layer_params)

  return total_params
}

/**
 * Clear the config cache (useful for testing)
 */
export function clearConfigCache() {
  configCache.clear()
}
