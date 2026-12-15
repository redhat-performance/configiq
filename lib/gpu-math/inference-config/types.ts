// Inference Configuration Engine Types
// All TypeScript interfaces for vLLM/llm-d configuration

import type { EngineSection } from '@/lib/api/engine'
import type { ModelInfo } from '@/lib/api/model-info'
import type { HFModelConfig } from '@/lib/huggingface/fetch-config'

export interface InferenceRequest {
  model_name: string
  precision: 'FP16' | 'FP8' | 'INT8' | 'INT4' | 'MXFP4' | 'NVFP4'  // Weight precision
  gpu_type: string
  gpu_count?: number  // Optional - engine recommends if not provided
  concurrent_users: number
  isl: number  // Input sequence length
  osl: number  // Output sequence length
  workload_type: 'chat' | 'web_search' | 'rag' | 'batch' | 'coding'
  sla_priority: 'ttft' | 'tpot' | 'throughput'

  // Optional overrides
  kv_cache_precision?: 'FP16' | 'FP8' | 'NVFP4'  // KV cache dtype (defaults to match weight precision if not specified)
  network_topology?: 'nvlink' | 'infiniband' | 'ethernet'
  enable_llmd?: boolean

  // Optional: provide fetched HuggingFace config directly
  hf_config?: HFModelConfig

  // Manual overrides for Parallelism
  manual_tp_size?: number
  manual_replicas?: number

  // Manual overrides for vLLM config
  manual_max_num_seqs?: number
  manual_max_model_len?: number
  manual_enable_chunked_prefill?: boolean
  manual_enable_prefix_caching?: boolean
  manual_gpu_memory_utilization?: number  // 0.0-1.0 (will be converted from percentage)
}

export interface MemoryAnalysis {
  weight_gb: number
  weight_gb_per_gpu: number
  total_vram_gb: number | null
  usable_hbm_per_gpu: number | null
  tp_size: number
  replicas: number
  kv_cache_budget_gb: number | null
  kv_cache_used_gb?: number   // Actual KV cache consumed by concurrent users
  max_sequences_from_memory: number
  kv_category?: string        // KV-1, KV-2, KV-3a, KV-3b, etc.
  kv_category_label?: string  // Human-readable description
}

export interface VLLMConfig {
  tensor_parallel_size: number
  /**
   * Null when the simulator resolved the window by policy rather than
   * reporting a number; `max_model_len_policy` then names the policy.
   */
  max_model_len: number | null
  max_model_len_policy?: string | null
  max_num_seqs: number
  /**
   * Null when the run did not state the memory fraction. The engine's own
   * default applied, and a client must not present one as the run's choice.
   */
  gpu_memory_utilization: number | null
  /**
   * Null when the run did not state its batch-token ceiling. Do not present a
   * derived cap as if the simulator chose it.
   */
  max_num_batched_tokens: number | null
  enable_chunked_prefill: boolean | null
  /** Null when the run did not state the setting; do not assume a default. */
  enable_prefix_caching: boolean | null
  /** Null when the run did not state the setting; do not assume a default. */
  quantization: string | null
}

export interface BottleneckAnalysis {
  primary: 'TTFT' | 'TPOT' | 'THROUGHPUT' | 'MIXED'
  risk: string
  fix_suggestions: string[]
}

export interface ParallelismStrategy {
  strategy: 'TP_ONLY' | 'TP_ACROSS_NODES' | 'PP_ACROSS_NODES' | 'DISAGGREGATED'
  pp_size: number
  topology_note: string
}

export interface LLMDConfig {
  prefill_instances: {
    count: number
    tp_size: number
    max_num_seqs: number
    enable_chunked_prefill: boolean
    gpu_memory_utilization: number
  }
  decode_instances: {
    count: number
    tp_size: number
    max_num_seqs: number
    gpu_memory_utilization: number
    max_model_len: number
    quantization: string
  }
  kv_transfer: {
    block_size: number
    transfer_size_mb: number
    network_requirement: string
  }
}

/**
 * One disaggregated pool (prefill or decode) as returned by the /predict API.
 * gpusPerWorker = tp·pp; a pool consumes workers × gpusPerWorker GPUs.
 */
export interface EstimatePhase {
  workers: number
  gpusPerWorker: number
  tp_size: number
  pp_size: number
  batch_size: number
  memory_gb: number | null
  /** Resolved FFN/expert widths reported by the API, when present. */
  moe_tp_size: number | null
  moe_ep_size: number | null
}

export interface PerformanceMetrics {
  ttft_ms: number  // Time to first token (prefill latency)
  tpot_ms: number  // Time per output token (decode latency)
  request_latency_ms: number  // Full request latency (ttft + tpot * osl)
  throughput_tokens_per_sec: number
  /** Per-concurrent-user output rate, when the simulator reports it. */
  throughput_tokens_per_sec_per_user?: number | null
  concurrency: number  // Max concurrent users
}

export interface InferenceConfigResult {
  /** Simulator that produced this estimate, as reported by the API. */
  simulator: string
  /**
   * Engine release the simulator actually resolved, when it reports one.
   * `null` means the response did not name it.
   */
  engine_version?: string | null
  memory_available: boolean
  memory_analysis: MemoryAnalysis
  vllm_config: VLLMConfig
  parallelism_strategy: ParallelismStrategy
  bottleneck_analysis: BottleneckAnalysis
  performance?: PerformanceMetrics
  llmd_config?: LLMDConfig
  /** Serving mode. Defaults to 'agg' when absent. */
  mode?: 'agg' | 'disagg'
  /** Resolved FFN/expert widths reported by the API (aggregated only). */
  moe_tp_size?: number | null
  moe_ep_size?: number | null
  /** Per-pool detail (disagg only). */
  disagg?: {
    prefill: EstimatePhase
    decode: EstimatePhase
  }
  /**
   * The exact engine limits the prediction evaluated, when the API reported
   * them. Null means the run stated none; a deployment cannot be rendered from
   * a reconstructed default.
   */
  engine?: EngineSection | null
  /** Architecture facts the run resolved, when the API returned them. */
  modelInfo?: ModelInfo | null
  diagnostics: {
    nvidia_smi_watch: string
    dcgm_metrics: string[]
    vllm_metrics: string[]
  }
  warnings: string[]  // Validation warnings and recommendations
}
