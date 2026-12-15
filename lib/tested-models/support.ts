/**
 * Measured-support assessment for a tested-model classifier verdict.
 *
 * The classifier probability band answers how confident the model is that a
 * configuration sits inside the validated envelope. Support answers a different
 * question: how far the request is from the measurements the pair actually
 * covers, and on which dimension. They travel separately so a confident
 * extrapolation is never read as measured coverage.
 *
 * A dimension with no recorded coverage is omitted, never guessed. Bundles
 * built before a dimension was recorded therefore assess fewer dimensions.
 */

import type { CanonicalClassifierInput } from './types'
import { normalizeBackendVersion } from './feature-vector'
import type { RegistryCoverage } from './registry-types'

export type SupportLevel = 'measured' | 'near_extrapolation' | 'far_extrapolation' | 'unknown'

export type NumericSupportDimension = 'concurrency' | 'sequence_length' | 'tensor_parallel'
export type SupportDimension = NumericSupportDimension | 'backend_version'

export interface SupportRange {
  min: number
  max: number
}

export interface SupportDriver {
  dimension: SupportDimension
  /** Requested value; a normalised version family for backend version. */
  requested: number | string
  /** Numeric bounds, null when the dimension is categorical. */
  measuredMin: number | null
  measuredMax: number | null
  /** Relative overshoot for a range dimension; null when it cannot be quantified. */
  ratio: number | null
  /** Measured values for a set-based dimension such as tensor parallel. */
  measuredValues?: Array<string | number>
}

export interface MeasuredSupport {
  level: SupportLevel
  /**
   * Largest relative overshoot above a measured maximum (0.5 = 50% above).
   * 0 when inside, null when there is no above-maximum overshoot to quantify.
   * A below-minimum gap is reported on the driver, not folded in here.
   */
  distance: number | null
  drivers: SupportDriver[]
  /** Ranges actually recorded in coverage, never synthesized. */
  ranges: Partial<Record<NumericSupportDimension, SupportRange>>
  /** Whether the exact isl/osl shape was measured; null when the bundle omitted workloads. */
  exact_workload_measured: boolean | null
}

/** An overshoot above this ratio is far extrapolation, not a boundary case. */
export const FAR_EXTRAPOLATION_RATIO = 1.5

/** Support for a pair that has no measured coverage to assess against. */
export function unknownSupport(): MeasuredSupport {
  return {
    level: 'unknown',
    distance: null,
    drivers: [],
    ranges: {},
    exact_workload_measured: null,
  }
}

function finiteRange(values: Array<number | null | undefined>): SupportRange | null {
  const finite = values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  if (finite.length === 0) return null
  return { min: Math.min(...finite), max: Math.max(...finite) }
}

/**
 * Compare one numeric dimension with its measured range.
 *
 * A set-based dimension (tensor parallel) is also a driver when the request
 * falls between two measured values, because that width was never run. A
 * below-minimum request is always a boundary case, however large the ratio:
 * the request is asking for less work, not extrapolating past a measured load.
 */
function rangeDriver(
  dimension: NumericSupportDimension,
  requested: number,
  range: SupportRange,
  measuredValues?: number[],
): SupportDriver | null {
  if (!Number.isFinite(requested)) return null
  const measured = measuredValues?.filter(value => Number.isFinite(value)) ?? []
  const inSet = measured.length > 0 ? measured.includes(requested) : null
  const insideRange = requested >= range.min && requested <= range.max
  if (inSet === true) return null
  // A range dimension is satisfied by any value inside its bounds. A
  // set-based dimension is only satisfied by a value that was measured.
  if (inSet === null && insideRange) return null

  // A relative overshoot needs a positive request. Zero cannot be a multiple
  // of the measured minimum, and dividing by it would make the distance
  // non-finite (which JSON then serializes as null, hiding the bug). Keep the
  // driver but leave its distance unquantified. A set value inside the range
  // is unmeasured, not a larger load, so its ratio is a neutral 1.
  const ratio = insideRange
    ? 1
    : requested > range.max
      ? requested / range.max
      : requested > 0
        ? range.min / requested
        : null
  const driver: SupportDriver = {
    dimension,
    requested,
    measuredMin: range.min,
    measuredMax: range.max,
    ratio,
  }
  if (measured.length > 0) driver.measuredValues = measured
  return driver
}

function backendVersionDriver(
  coverage: RegistryCoverage,
  backend: string | null | undefined,
  version: string | null | undefined,
): SupportDriver | null {
  const requested = normalizeBackendVersion(backend, version)
  if (requested === 'unknown') return null
  const measured = [...new Set(
    coverage.backendVersions
      .map(label => normalizeBackendVersion(backend, label))
      .filter(label => label !== 'unknown'),
  )].sort()
  if (measured.length === 0 || measured.includes(requested)) return null
  return {
    dimension: 'backend_version',
    requested,
    measuredMin: null,
    measuredMax: null,
    // A version family has no ordering, so its distance cannot be quantified.
    ratio: null,
    measuredValues: measured,
  }
}

/**
 * Assess how far a request is from a pair's measured coverage.
 *
 * `unknown` means the pair has no coverage to assess, not that the request is
 * measured. Callers must treat it as "no statement", never as a passing range.
 */
export function assessSupport(
  input: Pick<CanonicalClassifierInput, 'effective'> | null | undefined,
  coverage: RegistryCoverage | null | undefined,
): MeasuredSupport {
  if (!input?.effective || !coverage) return unknownSupport()
  const effective = input.effective
  const ranges: MeasuredSupport['ranges'] = {}
  const drivers: SupportDriver[] = []

  const concurrencyRange = finiteRange(coverage.concurrencyLevels)
  if (concurrencyRange) {
    ranges.concurrency = concurrencyRange
    const driver = rangeDriver('concurrency', effective.concurrency, concurrencyRange)
    if (driver) drivers.push(driver)
  }

  const sequenceRange = finiteRange(
    (coverage.workloads ?? []).map(workload => workload.isl + workload.osl),
  )
  if (sequenceRange) {
    ranges.sequence_length = sequenceRange
    const driver = rangeDriver('sequence_length', (effective.isl || 0) + (effective.osl || 0), sequenceRange)
    if (driver) drivers.push(driver)
  }

  const tensorRange = finiteRange(coverage.tensorParallelSizes ?? [])
  if (tensorRange) {
    ranges.tensor_parallel = tensorRange
    const driver = rangeDriver(
      'tensor_parallel',
      effective.tp_size || 1,
      tensorRange,
      coverage.tensorParallelSizes,
    )
    if (driver) drivers.push(driver)
  }

  const versionDriver = backendVersionDriver(coverage, effective.backend, effective.backend_version)
  if (versionDriver) drivers.push(versionDriver)

  // The classify request carries no turn count, so an exact match is an exact
  // input/output shape. Turn counts stay provenance on the pair page.
  const exactWorkload = coverage.workloads && coverage.workloads.length > 0
    ? coverage.workloads.some(
      workload => workload.isl === effective.isl && workload.osl === effective.osl,
    )
    : null

  if (drivers.length === 0) {
    return {
      level: 'measured',
      distance: 0,
      drivers,
      ranges,
      exact_workload_measured: exactWorkload,
    }
  }

  const numeric = drivers.filter(
    (driver): driver is SupportDriver & { ratio: number } => driver.ratio !== null,
  )
  const aboveMaximum = numeric.filter(driver =>
    typeof driver.requested === 'number'
    && driver.measuredMax !== null
    && driver.requested > driver.measuredMax,
  )
  const far = aboveMaximum.some(driver => driver.ratio > FAR_EXTRAPOLATION_RATIO)
  // Distance is the relative overshoot above a measured maximum. A
  // below-minimum gap is not an overshoot, and its ratio grows without bound
  // as the request shrinks, so it stays on the driver and out of this field.
  const distance = aboveMaximum.length > 0
    ? Math.max(...aboveMaximum.map(driver => Math.max(driver.ratio - 1, 0)))
    : null

  return {
    level: far ? 'far_extrapolation' : 'near_extrapolation',
    distance,
    drivers,
    ranges,
    exact_workload_measured: exactWorkload,
  }
}

const DIMENSION_LABELS: Record<NumericSupportDimension, string> = {
  concurrency: 'concurrency',
  sequence_length: 'sequence length',
  tensor_parallel: 'tensor parallel',
}

function formatInteger(value: number): string {
  return Math.round(value).toLocaleString('en-US')
}

function formatTokens(value: number): string {
  if (value < 1000) return formatInteger(value)
  const thousands = value / 1000
  return `${Number(thousands.toFixed(thousands >= 10 ? 0 : 1))}k`
}

function formatRatio(value: number): string {
  return `${value.toFixed(1).replace(/\.0$/, '')}×`
}

/** Format a range value the same way in the banner and the pair page. */
export function formatSupportValue(dimension: NumericSupportDimension, value: number): string {
  return dimension === 'sequence_length' ? formatTokens(value) : formatInteger(value)
}

function describeRanges(ranges: MeasuredSupport['ranges']): string {
  const parts: string[] = []
  for (const dimension of ['concurrency', 'sequence_length', 'tensor_parallel'] as const) {
    const range = ranges[dimension]
    if (!range) continue
    parts.push(
      `${DIMENSION_LABELS[dimension]} ${formatSupportValue(dimension, range.min)}–${formatSupportValue(dimension, range.max)}`,
    )
  }
  return parts.join(', ')
}

function describeDriver(driver: SupportDriver): string {
  if (driver.dimension === 'backend_version') {
    const measured = driver.measuredValues?.length
      ? driver.measuredValues.join(', ')
      : 'none recorded'
    return `Backend version family ${String(driver.requested)} was not measured (measured: ${measured}).`
  }

  const requested = formatSupportValue(driver.dimension, Number(driver.requested))
  const label = driver.dimension === 'sequence_length'
    ? 'Your sequence length'
    : driver.dimension === 'tensor_parallel'
      ? 'Tensor parallel'
      : 'Your concurrency'

  if (
    typeof driver.requested === 'number'
    && driver.measuredMax !== null
    && driver.requested > driver.measuredMax
  ) {
    const maximum = formatSupportValue(driver.dimension, driver.measuredMax)
    const ratio = driver.ratio ?? driver.requested / driver.measuredMax
    return `${label} (${requested}) is ${formatRatio(ratio)} the measured maximum (${maximum}).`
  }
  if (
    typeof driver.requested === 'number'
    && driver.measuredMin !== null
    && driver.requested < driver.measuredMin
  ) {
    const minimum = formatSupportValue(driver.dimension, driver.measuredMin)
    return `${label} (${requested}) is below the measured minimum (${minimum}).`
  }
  if (driver.dimension === 'tensor_parallel' && driver.measuredValues?.length) {
    return `Tensor parallel ${requested} was not measured (measured: ${driver.measuredValues.join(', ')}).`
  }
  return `${label} ${requested} is outside the measured range.`
}

/**
 * Categorize a driver for ordering the sentence.
 *
 * An overshoot above a measured maximum is the strongest explanation, because
 * it is the only case that can make `far_extrapolation`. A below-minimum
 * request can have a large ratio but asks for less load, so it must not outrank
 * a real overshoot however large that ratio looks.
 */
function driverCategory(driver: SupportDriver): number {
  if (typeof driver.requested === 'number' && driver.measuredMax !== null) {
    if (driver.requested > driver.measuredMax) return 3
    if (driver.measuredMin !== null && driver.requested < driver.measuredMin) return 1
  }
  if (driver.dimension === 'backend_version') return 2
  return 0
}

/**
 * Order drivers by category first, then by ratio within a category.
 *
 * Comparing the ratio across categories is what let a below-minimum request
 * with a huge multiple hide the overshoot that made the verdict `far`.
 */
function compareDrivers(left: SupportDriver, right: SupportDriver): number {
  const byCategory = driverCategory(right) - driverCategory(left)
  if (byCategory !== 0) return byCategory
  return (right.ratio ?? 0) - (left.ratio ?? 0)
}

/**
 * One sentence a verdict banner can show beside the classifier band.
 *
 * Returns null when there is nothing measured to describe, so a caller never
 * has to distinguish "unknown" from "no copy". The sentence reports only the
 * ranges present in the registry.
 */
export function supportNote(support: MeasuredSupport | null | undefined): string | null {
  if (!support || support.level === 'unknown') return null
  const ranges = describeRanges(support.ranges)

  if (support.level === 'measured') {
    if (!ranges) return null
    const inside = Object.keys(support.ranges).length > 1
      ? 'inside every recorded range'
      : 'inside the recorded range'
    const exact = support.exact_workload_measured === true
      ? ' This exact input/output shape was measured.'
      : support.exact_workload_measured === false
        ? ' This exact input/output shape was not measured, only its sequence length.'
        : ''
    return `Measured ${ranges}. This request is ${inside}.${exact}`
  }

  const driver = [...support.drivers].sort(compareDrivers)[0]
  if (!driver) {
    return ranges ? `Measured ${ranges}. This request extends beyond the measured coverage.` : null
  }
  const others = support.drivers.length - 1
  const suffix = others > 0
    ? ` ${others} other ${others === 1 ? 'dimension is' : 'dimensions are'} also outside measured coverage.`
    : ''
  const detail = describeDriver(driver)
  return ranges ? `Measured ${ranges}. ${detail}${suffix}` : `${detail}${suffix}`
}
