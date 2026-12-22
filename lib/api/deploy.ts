/**
 * Client for the deployment artifact service.
 *
 * The renderer turns an `include=engine` section into a pinned, render-checked
 * bundle. Nothing is sized here: the request carries the evaluated limits and
 * the workload they were measured against, and the service either reproduces
 * them or refuses with a reason. The browser never assembles manifests.
 */

import { parseEngineSection, type EngineSection } from './engine'

export class DeployError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'DeployError'
  }
}

/** One API a target needs in the deploy cluster, checked by discovery. */
export interface DeployTargetRequirement {
  group: string
  version: string
  resource: string
  purpose: string
}

/**
 * One model-source scheme a target accepts.
 *
 * `acquisition` is what the runtime does with the uri: `mount` attaches the
 * storage and reads it in place, `copy` copies the object into the pod at
 * startup. `verifiable` means a cluster-side preflight can confirm the source
 * resolves; it never means the contents were checked.
 */
export interface ModelSourceInfo {
  /** The uri scheme, exactly as the service advertises it. */
  id: string
  acquisition: 'mount' | 'copy'
  verifiable: boolean
  description: string
}

/** One target the service can render, with its pins and availability. */
export interface DeployTargetInfo {
  id: string
  name: string
  description: string
  kind: string
  modes: Array<'agg' | 'disagg'>
  backends: string[]
  /** Engine releases the target's pinned image runs. */
  engineVersions: string[]
  /** Release pins the artifact records, verbatim. */
  pins: Record<string, string>
  available: boolean
  unavailableReason: string | null
  artifactSchemaVersion: string
  experimental: boolean
  /** APIs the target needs; an unresolvable one makes it unavailable here. */
  requires: DeployTargetRequirement[]
  /** Model-source schemes the target accepts, with their acquisition class. */
  modelSources: ModelSourceInfo[]
  /** True when the service marks this as the default target. */
  isDefault?: boolean
}

export interface DeployFile {
  /** Path relative to the bundle root. */
  path: string
  contents: string
  /** POSIX mode; scripts are `0o755` so a zip extract keeps them runnable. */
  mode: number
}

export type DeployCheckId =
  | 'kustomize-build'
  | 'resources'
  | 'engine-limits'
  | 'images'
  | 'placeholders'
  | 'install-references'
  | 'router-config'

export interface DeployCheck {
  id: DeployCheckId | string
  status: 'passed' | 'skipped' | 'failed'
  detail: string
}

export interface DeployArtifact {
  target: string
  artifactSchemaVersion: string
  engine: EngineSection
  pins: Record<string, string>
  checks: DeployCheck[]
  warnings: string[]
  files: DeployFile[]
  /**
   * The single Kubernetes object the artifact creates, when the target renders
   * one. Apply this value directly; never parse a file to rebuild it.
   */
  manifest: Record<string, unknown> | null
}

/**
 * One render request.
 *
 * `engine` comes from the result page, together with the workload and system
 * that produced it. The rest are explicit choices the user made in the deploy
 * dialog; an omitted optional field is resolved by the service, never by this
 * client.
 */
export interface DeployRequestInput {
  target: string
  engine: EngineSection
  system: string
  isl: number
  osl: number
  concurrency?: number | null
  namespace?: string | null
  namePrefix?: string | null
  image?: string | null
  allowEngineVersionMismatch?: boolean
  servedModelName?: string | null
  modelConfigData?: Record<string, unknown> | null
  /**
   * Where the deployed service reads the model. Only a target whose catalog
   * entry advertises `modelSources` accepts it; the service refuses it
   * elsewhere rather than ignoring it.
   */
  model?: { uri: string; weightBytes?: number | null } | null
  /**
   * Node labels each model-server pod must match. A deployment assumption, not
   * an estimate: it is how the caller pins the GPU model the run was sized for.
   */
  nodeSelector?: Record<string, string> | null
  /** CPU cores per model-server replica. Omitted means the platform decides. */
  cpuCores?: number | null
  /** Host memory per model-server replica, in GiB. Not GPU memory. */
  memoryGib?: number | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * A validation error list, as FastAPI states it.
 *
 * The service rejects an out-of-range or malformed field with a list of
 * `{loc, msg}` entries rather than one sentence. Joining the first few keeps
 * the field name in the message the dialog shows, instead of collapsing a
 * specific refusal into a generic failure.
 */
function validationMessage(value: unknown): string | null {
  if (!Array.isArray(value)) return null
  const messages = value.filter(isRecord).flatMap((item): string[] => {
    if (typeof item.msg !== 'string' || item.msg.length === 0) return []
    const location = Array.isArray(item.loc)
      ? item.loc.filter((part): part is string => typeof part === 'string').join('.')
      : ''
    return [location ? `${location}: ${item.msg}` : item.msg]
  })
  return messages.length > 0 ? messages.slice(0, 3).join('\n') : null
}

function errorMessage(payload: unknown, fallback: string): { code: string; message: string } {
  if (isRecord(payload)) {
    const error = payload.error
    if (isRecord(error) && typeof error.message === 'string') {
      return {
        code: typeof error.code === 'string' ? error.code : 'DEPLOY_FAILED',
        message: error.message,
      }
    }
    if (typeof payload.detail === 'string' && payload.detail.length > 0) {
      return { code: 'DEPLOY_FAILED', message: payload.detail }
    }
    const validation = validationMessage(payload.detail)
    if (validation) return { code: 'DEPLOY_FAILED', message: validation }
    if (typeof payload.message === 'string' && payload.message.length > 0) {
      return { code: 'DEPLOY_FAILED', message: payload.message }
    }
  }
  return { code: 'DEPLOY_FAILED', message: fallback }
}

async function readError(res: Response, fallback: string): Promise<DeployError> {
  let payload: unknown = null
  try {
    payload = await res.json()
  } catch {
    // A non-JSON error body keeps the HTTP fallback message.
  }
  const { code, message } = errorMessage(payload, fallback)
  return new DeployError(code, message)
}

function parseRequires(value: unknown): DeployTargetRequirement[] {
  if (!Array.isArray(value)) return []
  return value.filter(isRecord).flatMap((item): DeployTargetRequirement[] => {
    if (typeof item.group !== 'string' || typeof item.version !== 'string'
      || typeof item.resource !== 'string') return []
    return [{
      group: item.group,
      version: item.version,
      resource: item.resource,
      purpose: typeof item.purpose === 'string' ? item.purpose : '',
    }]
  })
}

function parseModelSources(value: unknown): ModelSourceInfo[] {
  if (!Array.isArray(value)) return []
  return value.filter(isRecord).flatMap((item): ModelSourceInfo[] => {
    const { id, acquisition } = item
    if (typeof id !== 'string' || id.length === 0) return []
    if (acquisition !== 'mount' && acquisition !== 'copy') return []
    return [{
      id,
      acquisition,
      verifiable: item.verifiable === true,
      description: typeof item.description === 'string' ? item.description : '',
    }]
  })
}

function parseTargets(payload: unknown): DeployTargetInfo[] {
  if (!isRecord(payload) || !Array.isArray(payload.targets)) {
    throw new DeployError('DEPLOY_INVALID_RESPONSE', 'The deployment target catalog was not a list of targets.')
  }
  return payload.targets.filter(isRecord).map(raw => {
    const modes = Array.isArray(raw.modes)
      ? raw.modes.filter((mode): mode is 'agg' | 'disagg' => mode === 'agg' || mode === 'disagg')
      : []
    const strings = (value: unknown): string[] =>
      Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
    const pins = isRecord(raw.pins)
      ? Object.fromEntries(Object.entries(raw.pins).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
      : {}
    return {
      id: typeof raw.id === 'string' ? raw.id : '',
      name: typeof raw.name === 'string' ? raw.name : (typeof raw.id === 'string' ? raw.id : 'Deployment target'),
      description: typeof raw.description === 'string' ? raw.description : '',
      kind: typeof raw.kind === 'string' ? raw.kind : '',
      modes,
      backends: strings(raw.backends),
      engineVersions: strings(raw.engine_versions),
      pins,
      available: raw.available === true,
      unavailableReason: typeof raw.unavailable_reason === 'string' ? raw.unavailable_reason : null,
      artifactSchemaVersion: typeof raw.artifact_schema_version === 'string' ? raw.artifact_schema_version : '',
      experimental: raw.experimental === true,
      requires: parseRequires(raw.requires),
      modelSources: parseModelSources(raw.model_sources),
      isDefault: raw.is_default === true,
    }
  }).filter(target => target.id.length > 0)
}

/**
 * Resolve which target a view should select.
 *
 * Order: a saved target the catalog still offers, then the deployment's own
 * default if it offers one, then the service default, then the first available
 * target. The catalog decides whether any of them exists and is available
 * here, so a default this service does not offer is dropped rather than
 * invented. When no target advertises `is_default` (an older service build)
 * the fallback is service order, still without inventing an id.
 */
export function resolveDeployTargetId(
  targets: readonly DeployTargetInfo[],
  savedId: string | null | undefined,
  defaultId?: string | null,
): string | null {
  const saved = savedId
    ? targets.find(target => target.id === savedId && target.available)
    : undefined
  if (saved) return saved.id
  const configured = defaultId
    ? targets.find(target => target.id === defaultId && target.available)
    : undefined
  if (configured) return configured.id
  const preferred = targets.find(target => target.isDefault && target.available)
  if (preferred) return preferred.id
  return targets.find(target => target.available)?.id ?? null
}

/** The saved target that the catalog still lists, but marks unavailable. */
export function savedTargetUnavailable(
  targets: readonly DeployTargetInfo[],
  savedId: string | null | undefined,
): DeployTargetInfo | null {
  if (!savedId) return null
  const target = targets.find(entry => entry.id === savedId)
  return target != null && !target.available ? target : null
}

function parseChecks(value: unknown): DeployCheck[] {
  if (!Array.isArray(value)) return []
  return value.filter(isRecord).flatMap(raw => {
    const status = raw.status
    if (status !== 'passed' && status !== 'skipped' && status !== 'failed') return []
    return [{
      id: typeof raw.id === 'string' ? raw.id : 'check',
      status,
      detail: typeof raw.detail === 'string' ? raw.detail : '',
    }]
  })
}

function parseArtifact(payload: unknown): DeployArtifact {
  if (!isRecord(payload)) {
    throw new DeployError('DEPLOY_INVALID_RESPONSE', 'The deployment service returned an empty artifact.')
  }
  const engine = parseEngineSection(payload.engine)
  if (engine == null) {
    throw new DeployError('DEPLOY_INVALID_RESPONSE', 'The deployment service returned an artifact without engine limits.')
  }
  const files = Array.isArray(payload.files)
    ? payload.files.filter(isRecord).flatMap(raw => {
        if (typeof raw.path !== 'string' || typeof raw.contents !== 'string') return []
        return [{
          path: raw.path,
          contents: raw.contents,
          mode: typeof raw.mode === 'number' ? raw.mode : 0o644,
        }]
      })
    : []
  if (files.length === 0) {
    throw new DeployError('DEPLOY_INVALID_RESPONSE', 'The deployment service returned no files.')
  }
  const pins = isRecord(payload.pins)
    ? Object.fromEntries(Object.entries(payload.pins).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    : {}
  return {
    target: typeof payload.target === 'string' ? payload.target : '',
    artifactSchemaVersion: typeof payload.artifact_schema_version === 'string' ? payload.artifact_schema_version : '',
    engine,
    pins,
    checks: parseChecks(payload.checks),
    warnings: Array.isArray(payload.warnings)
      ? payload.warnings.filter((warning): warning is string => typeof warning === 'string')
      : [],
    files,
    manifest: isRecord(payload.manifest) ? payload.manifest : null,
  }
}

/** The request body the service expects, with only the chosen values sent. */
export function buildDeployRequestBody(input: DeployRequestInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    target: input.target,
    engine: input.engine,
    system: input.system,
    isl: input.isl,
    osl: input.osl,
  }
  if (input.concurrency != null && Number.isInteger(input.concurrency) && input.concurrency > 0) {
    body.concurrency = input.concurrency
  }
  if (input.namespace != null && input.namespace.trim().length > 0) body.namespace = input.namespace.trim()
  if (input.namePrefix != null && input.namePrefix.trim().length > 0) body.name_prefix = input.namePrefix.trim()
  if (input.image != null && input.image.trim().length > 0) body.image = input.image.trim()
  if (input.allowEngineVersionMismatch) body.allow_engine_version_mismatch = true
  if (input.servedModelName != null && input.servedModelName.trim().length > 0) {
    body.served_model_name = input.servedModelName.trim()
  }
  if (input.modelConfigData != null) body.model_config_data = input.modelConfigData
  if (input.model != null && input.model.uri.trim().length > 0) {
    const model: Record<string, unknown> = { uri: input.model.uri.trim() }
    const weightBytes = input.model.weightBytes
    if (weightBytes != null && Number.isSafeInteger(weightBytes) && weightBytes > 0) {
      model.weight_bytes = weightBytes
    }
    body.model = model
  }
  // An empty selector permits any node, which is the same as stating none, so
  // it is omitted. A label with an empty value is kept: Kubernetes permits it
  // and it matches nodes that carry the label with no value, so dropping it
  // would silently widen the constraint the caller stated.
  const selector = Object.entries(input.nodeSelector ?? {}).map(
    ([key, value]) => [key.trim(), value.trim()],
  )
  if (selector.length > 0) body.node_selector = Object.fromEntries(selector)
  if (input.cpuCores != null && Number.isFinite(input.cpuCores) && input.cpuCores > 0) {
    body.cpu_cores = input.cpuCores
  }
  if (input.memoryGib != null && Number.isSafeInteger(input.memoryGib) && input.memoryGib > 0) {
    body.memory_gib = input.memoryGib
  }
  return body
}

/** List the targets this deployment can render, with their pins. */
export async function fetchDeployTargets(signal?: AbortSignal): Promise<DeployTargetInfo[]> {
  let res: Response
  try {
    res = await fetch('/api/deploy/targets', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    })
  } catch (err: unknown) {
    if (signal?.aborted) throw err
    throw new DeployError('DEPLOY_UNAVAILABLE', 'The deployment service is unreachable.')
  }
  if (!res.ok) {
    throw await readError(res, 'The deployment target catalog could not be read.')
  }
  return parseTargets(await res.json())
}

/**
 * Render an artifact and return its file list plus the render-gate checks.
 *
 * The service verifies the bundle before answering, so a successful response is
 * the proof the artifact installs; a refusal arrives here as a `DeployError`.
 */
export async function renderDeployArtifact(
  input: DeployRequestInput,
  signal?: AbortSignal,
): Promise<DeployArtifact> {
  let res: Response
  try {
    res = await fetch('/api/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(buildDeployRequestBody(input)),
      signal,
    })
  } catch (err: unknown) {
    if (signal?.aborted) throw err
    throw new DeployError('DEPLOY_UNAVAILABLE', 'The deployment service is unreachable.')
  }
  if (!res.ok) {
    throw await readError(res, 'The deployment artifact could not be rendered.')
  }
  return parseArtifact(await res.json())
}

export interface DeployDownload {
  blob: Blob
  fileName: string
}

function fileNameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback
  const match = /filename="?([^";]+)"?/i.exec(header)
  return match?.[1]?.trim() || fallback
}

/**
 * Render the same artifact as a zip archive and hand back its bytes.
 *
 * The JSON form is what the dialog displays; the archive form is what the user
 * downloads, so the service's zip writer preserves the scripts' executable bit
 * instead of this client reconstructing it.
 */
export async function downloadDeployArtifact(
  input: DeployRequestInput,
  signal?: AbortSignal,
): Promise<DeployDownload> {
  let res: Response
  try {
    res = await fetch('/api/deploy?format=zip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/zip' },
      body: JSON.stringify(buildDeployRequestBody(input)),
      signal,
    })
  } catch (err: unknown) {
    if (signal?.aborted) throw err
    throw new DeployError('DEPLOY_UNAVAILABLE', 'The deployment service is unreachable.')
  }
  if (!res.ok) {
    throw await readError(res, 'The deployment archive could not be rendered.')
  }
  const fallback = `configiq-${input.target}-${input.engine.mode}.zip`
  return {
    blob: await res.blob(),
    fileName: fileNameFromDisposition(res.headers.get('content-disposition'), fallback),
  }
}

/** Hand a downloaded bundle to the browser without leaving the page. */
export function saveDeployDownload({ blob, fileName }: DeployDownload): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}
