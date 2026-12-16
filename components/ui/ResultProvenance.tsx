'use client'

import { SimulatorBadge } from './SimulatorBadge'

interface ResultProvenanceProps {
  /** The simulator that produced the result, as reported by the API. */
  simulator: string
  /** What the result is, e.g. "Sizing recommendation" or "Performance prediction". */
  label: string
}

/**
 * Which simulator answered, and what kind of result it answered.
 *
 * Both result pages put this in the validation box header, so the simulator and
 * the result family always appear together in the same place.
 */
export function ResultProvenance({ simulator, label }: ResultProvenanceProps) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginLeft: 'auto' }}>
      <SimulatorBadge simulator={simulator} />
      <span style={{ fontSize: 13, color: '#3c3f42' }}>{label}</span>
    </div>
  )
}
