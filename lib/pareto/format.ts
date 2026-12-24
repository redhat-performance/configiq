import type { Candidate } from '../types/pareto'
import { RECOMMENDED_CANDIDATE_ID } from './recommendation'

/**
 * Render a ledger-numbered candidate identifier with a three-digit sequence.
 *
 * Sweeps now name rows by what they measured, so this only affects a snapshot
 * saved before that: the SDK used to number candidates with six digits
 * (`candidate-000001`), and the display form drops the surplus zero padding.
 * Shape-named identifiers pass through unchanged, as do numbers above 999.
 */
const CANDIDATE_ID_PATTERN = /^candidate-0*(\d+)$/

export function formatCandidateId(id: string): string {
  const match = CANDIDATE_ID_PATTERN.exec(id)
  if (!match) return id
  return `candidate-${String(Number(match[1])).padStart(3, '0')}`
}

const WIDTH_SEGMENTS: Record<string, string> = {
  pp: 'pipeline stages',
  dp: 'attention data-parallel width',
  mtp: 'expert tensor shards',
  mep: 'expert parallel width',
}

/**
 * Plain-language reading of a shape-named candidate id.
 *
 * `agg-tp2-r8-sstep-c268` becomes "aggregate, 2-way tensor parallel, 8
 * replicas, step strategy, run at 268 concurrent requests"; a prefill/decode
 * id names each pool's shards and replicas. Returns null for anything the
 * sweep grammar did not produce, so callers fall back rather than guess.
 */
export function describeCandidateId(id: string): string | null {
  const parts = id.split('-')
  if (parts[0] === 'agg') {
    const reads: string[] = ['Aggregate deployment']
    for (const part of parts.slice(1)) {
      const width = /^(tp|pp|dp|mtp|mep)(\d+)$/.exec(part)
      if (width) {
        const label = width[1] === 'tp' ? 'tensor-parallel shards' : WIDTH_SEGMENTS[width[1]]
        reads.push(`${width[2]}-way ${label}`)
        continue
      }
      const replicas = /^r(\d+)$/.exec(part)
      if (replicas) {
        reads.push(`${replicas[1]} replica${replicas[1] === '1' ? '' : 's'}`)
        continue
      }
      const strategy = /^s(.+)$/.exec(part)
      if (strategy) {
        reads.push(`${strategy[1]} strategy`)
        continue
      }
      const concurrency = /^c(\d+)$/.exec(part)
      if (concurrency) {
        reads.push(`run at ${concurrency[1]} concurrent request${concurrency[1] === '1' ? '' : 's'}`)
        continue
      }
      const duplicate = /^(\d+)$/.exec(part)
      if (duplicate) {
        reads.push(`duplicate shape, copy ${duplicate[1]}`)
        continue
      }
      return null
    }
    return reads.join(', ')
  }
  if (parts[0] === 'pd') {
    const reads: string[] = ['Prefill/decode deployment']
    let sawLoad = false
    let pool: 'prefill' | 'decode' | null = null
    for (const part of parts.slice(1)) {
      const pools = /^([pd])(\d+)x(\d+)$/.exec(part)
      if (pools) {
        pool = pools[1] === 'p' ? 'prefill' : 'decode'
        reads.push(`${pool}: ${pools[2]}-way tensor parallel × ${pools[3]} replica${pools[3] === '1' ? '' : 's'}`)
        continue
      }
      // A pool's non-default widths follow its own segment.
      const width = /^(pp|dp|mtp|mep)(\d+)$/.exec(part)
      if (width && pool != null) {
        const label = width[1] === 'pp' ? 'pipeline stages'
          : width[1] === 'dp' ? 'attention data-parallel width'
          : width[1] === 'mtp' ? 'expert tensor shards' : 'expert parallel width'
        reads.push(`${pool} ${width[2]}-way ${label}`)
        continue
      }
      const concurrency = /^c(\d+)$/.exec(part)
      if (concurrency) {
        sawLoad = true
        reads.push(`run at ${concurrency[1]} concurrent request${concurrency[1] === '1' ? '' : 's'}`)
        continue
      }
      const duplicate = /^(\d+)$/.exec(part)
      if (duplicate) {
        reads.push(`duplicate shape, copy ${duplicate[1]}`)
        continue
      }
      return null
    }
    if (!sawLoad) reads.push('no recorded load')
    return reads.join(', ')
  }
  return null
}

/**
 * The name a row is shown and announced by.
 *
 * A projected row has no sweep identifier, so it is named after where it came
 * from. The table and the page-level actions read this one function, so a
 * control never names a configuration differently from the row it acts on.
 */
export function displayCandidateName(candidate: Candidate): string {
  return candidate.candidate_id === RECOMMENDED_CANDIDATE_ID
    ? 'Sizing recommendation'
    : formatCandidateId(candidate.candidate_id)
}
