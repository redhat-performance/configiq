/**
 * Turn an API error code and the backend's diagnostic message into copy a
 * person can act on.
 *
 * The service owns the exact diagnostic; it is kept verbatim as the technical
 * detail. This module only chooses a headline, a plain-language summary built
 * from the request the user submitted, and an optional next step. It never
 * parses or rewrites the diagnostic text, so SDK wording can change without
 * changing the UI.
 */

export type ApiErrorVariant = 'warning' | 'danger'

export interface ApiErrorSubject {
  /** The model the failed request asked for. */
  model?: string | null
  /** Human-readable GPU system label, not the catalog system id. */
  system?: string | null
  /** Human-readable serving backend label, not the backend id. */
  backend?: string | null
}

export interface ApiErrorPresentationOptions {
  /** Headline used when the code has no more specific title. */
  failureTitle: string
  subject?: ApiErrorSubject
}

export interface ApiErrorPresentation {
  title: string
  /** Plain-language explanation shown before any technical detail. */
  summary: string
  /** The backend message, kept verbatim. Null when it adds nothing. */
  technicalDetail: string | null
  /** Optional next step that does not contradict the summary. */
  hint: string | null
  variant: ApiErrorVariant
}

const TITLES: Record<string, string> = {
  OOM: 'Not enough GPU memory',
  OOM_MODEL: 'Not enough GPU memory',
  OOM_KV_CACHE: 'Not enough KV cache',
  AUTH_REQUIRED: 'Authentication required',
  MODEL_NOT_FOUND: 'Model not found',
  SIMULATOR_MISMATCH: 'Simulator mismatch',
  AISIM_NO_CONFIGURATION: 'No valid configuration found',
  NO_FIT: 'No valid configuration found',
  AISIM_UNSUPPORTED: 'Request not supported',
  AISIM_BUSY: 'Sizing service busy',
  AISIM_TIMEOUT: 'Request timed out',
  AISIM_UNAVAILABLE: 'Sizing service unavailable',
  AISIM_NOT_CONFIGURED: 'Service not configured',
  AISIM_INVALID_RESPONSE: 'Unexpected response',
  INVALID_REQUEST: 'Invalid input',
  NETWORK_ERROR: 'Connection error',
  MOE_PARAMS_REQUIRED: 'MoE parameters required',
  INVALID_PP_SIZE: 'Invalid pipeline parallel size',
}

const FALLBACK_MESSAGES: Record<string, string> = {
  OOM: 'The model does not fit in the available GPU memory.',
  OOM_MODEL: 'The model does not fit in the available GPU memory.',
  OOM_KV_CACHE: 'The requested batch does not fit in the available KV cache.',
  AUTH_REQUIRED: 'This model requires a Hugging Face token.',
  MODEL_NOT_FOUND: 'This model was not found in the model catalog.',
  SIMULATOR_MISMATCH: 'The API did not confirm the selected simulator.',
  AISIM_NO_CONFIGURATION: 'No valid GPU configuration was found for this workload.',
  NO_FIT: 'No valid GPU configuration was found for this workload.',
  AISIM_UNSUPPORTED: 'The selected simulator cannot model this request.',
  AISIM_BUSY: 'Another sizing request is already running.',
  AISIM_TIMEOUT: 'The sizing service took too long to respond.',
  AISIM_UNAVAILABLE: 'The sizing service could not complete this request.',
  AISIM_NOT_CONFIGURED: 'The AISimulators service URL is not configured.',
  AISIM_INVALID_RESPONSE: 'The sizing engine returned an unexpected response.',
  INVALID_REQUEST: 'Some input values are missing or invalid.',
  NETWORK_ERROR: 'The sizing service could not be reached.',
}

const HINTS: Record<string, string> = {
  AISIM_TIMEOUT: 'Try again, or use a smaller model or simpler configuration.',
  AISIM_NO_CONFIGURATION: 'Try a different GPU system or adjust the workload.',
  NO_FIT: 'Try a different GPU system or adjust the workload.',
  AISIM_UNSUPPORTED: 'Adjust the input named in the technical details, or choose a different model, GPU system, or backend.',
  AISIM_BUSY: 'Wait a few seconds and try again.',
  SIMULATOR_MISMATCH: 'The server did not confirm the requested simulator. No fallback was accepted.',
  INVALID_REQUEST: 'Check the input values named in the technical details.',
  NETWORK_ERROR: 'Check the connection and try again.',
}

/** Conditions the user can usually fix by changing an input. */
const ACTIONABLE_CODES = new Set([
  'OOM',
  'OOM_MODEL',
  'OOM_KV_CACHE',
  'AUTH_REQUIRED',
  'MODEL_NOT_FOUND',
  'SIMULATOR_MISMATCH',
  'AISIM_NO_CONFIGURATION',
  'NO_FIT',
  'AISIM_UNSUPPORTED',
  'AISIM_BUSY',
  'INVALID_REQUEST',
  'MOE_PARAMS_REQUIRED',
  'INVALID_PP_SIZE',
])

function cleaned(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

/**
 * "model on system with backend", omitting anything the caller did not send
 * rather than printing placeholders.
 */
function describeRequest(subject: ApiErrorSubject): string | null {
  const model = cleaned(subject.model)
  const location = [
    cleaned(subject.system) ? `on ${cleaned(subject.system)}` : null,
    cleaned(subject.backend) ? `with ${cleaned(subject.backend)}` : null,
  ].filter((part): part is string => part != null).join(' ')

  if (model && location) return `${model} ${location}`
  if (model) return model
  if (location) return location
  return null
}

function summarize(code: string | null, subject: ApiErrorSubject, failureTitle: string): string | null {
  const request = describeRequest(subject)
  if (request == null) return null

  const model = cleaned(subject.model)
  const system = cleaned(subject.system)
  const backend = cleaned(subject.backend)

  switch (code) {
    case 'OOM':
    case 'OOM_MODEL':
      return `${model ?? 'This model'} does not fit in ${system ? `${system} memory` : 'the available GPU memory'}${backend ? ` with ${backend}` : ''}.`
    case 'OOM_KV_CACHE':
      return `The requested batch and context do not fit in ${system ? `${system} KV cache` : 'the available KV cache'}${backend ? ` with ${backend}` : ''}.`
    case 'AUTH_REQUIRED':
      return `${model ?? 'This model'} requires a Hugging Face token.`
    case 'MODEL_NOT_FOUND':
      return `${model ?? 'This model'} was not found in the model catalog.`
    case 'AISIM_UNSUPPORTED':
      return `The simulator cannot model ${request}.`
    case 'AISIM_NO_CONFIGURATION':
    case 'NO_FIT': {
      const scope = [system ? `on ${system}` : null, backend ? `with ${backend}` : null]
        .filter((part): part is string => part != null)
        .join(' ')
      return `No configuration${scope ? ` ${scope}` : ''} meets this workload${model ? ` for ${model}` : ''}.`
    }
    case 'AISIM_UNAVAILABLE':
      return `The sizing service failed while sizing ${request}.`
    case 'AISIM_TIMEOUT':
      return `The sizing request for ${request} timed out.`
    case 'AISIM_BUSY':
      return `The sizing service is busy, so ${request} was not evaluated.`
    case 'INVALID_REQUEST':
      return `Some inputs for ${request} are invalid.`
    case 'NETWORK_ERROR':
      return `The sizing service could not be reached while sizing ${request}.`
    case 'SIMULATOR_MISMATCH':
      return 'The API did not confirm the requested simulator. No fallback was used.'
    default:
      return `${failureTitle} for ${request}.`
  }
}

export function presentApiError(
  code: string | null | undefined,
  rawMessage: string | null | undefined,
  options: ApiErrorPresentationOptions,
): ApiErrorPresentation {
  const normalizedCode = cleaned(code)
  const raw = cleaned(rawMessage)
  const subject = options.subject ?? {}
  const title = (normalizedCode != null ? TITLES[normalizedCode] : undefined) ?? options.failureTitle
  const summary = summarize(normalizedCode, subject, options.failureTitle)
    ?? raw
    ?? (normalizedCode != null ? FALLBACK_MESSAGES[normalizedCode] : undefined)
    ?? 'The request could not be completed.'

  return {
    title,
    summary,
    technicalDetail: raw != null && raw !== summary ? raw : null,
    hint: (normalizedCode != null ? HINTS[normalizedCode] : undefined) ?? null,
    variant: normalizedCode != null && ACTIONABLE_CODES.has(normalizedCode) ? 'warning' : 'danger',
  }
}
