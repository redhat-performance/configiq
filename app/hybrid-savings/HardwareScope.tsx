import * as React from 'react'
import { Alert, AlertActionLink, Button, Checkbox, ExpandableSection, ToggleGroup, ToggleGroupItem } from '@patternfly/react-core'
import { FieldHelp } from '@/components/ui/FieldHelp'
import type { GpuOption } from '@/lib/hooks/useCatalog'
import { gpuSystemDisplayLabel } from '@/lib/tested-models/display'
import {
  FAILURE_CATEGORY_LABELS,
  failureCategory,
  type EvaluationCounts,
  type FailureCategory,
  type SizingFailure,
} from '@/lib/hybrid-savings/sizing-failures'
import styles from './hybrid-savings.module.css'

const plural = (count: number, one: string, many: string) => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`

/**
 * Which hardware a calculation will evaluate, said before it starts.
 *
 * Automatic evaluates every system the selected simulator and backend support.
 * A chosen set evaluates only those systems and never substitutes another one.
 */
export function HardwareScope({ eligible, selected, onChange, modelLabel, backendLabel, simulatorLabel }: {
  eligible: GpuOption[]
  /** null is automatic selection. */
  selected: string[] | null
  onChange: (systems: string[] | null) => void
  modelLabel: string
  backendLabel: string
  simulatorLabel: string
}) {
  const chosen = selected ?? []
  const labelOf = (systemId: string) => gpuSystemDisplayLabel(systemId, eligible)
  const toggle = (systemId: string, checked: boolean) =>
    onChange(checked ? [...chosen, systemId] : chosen.filter(id => id !== systemId))
  const unavailable = chosen.filter(id => !eligible.some(gpu => gpu.systemId === id))

  return (
    <div className={styles.hardwareScope} data-testid="hardware-scope">
      <div className={styles.hardwareScopeHeading}>
        <span className={styles.workloadLabel} id="hybrid-hardware-label">Hardware</span>
        <ToggleGroup aria-labelledby="hybrid-hardware-label" isCompact>
          <ToggleGroupItem text="Automatic" buttonId="hybrid-hardware-auto" isSelected={selected === null}
            onChange={(_event, on) => { if (on) onChange(null) }} />
          <ToggleGroupItem text="Choose systems" buttonId="hybrid-hardware-choose" isSelected={selected !== null}
            onChange={(_event, on) => { if (on) onChange([]) }} />
        </ToggleGroup>
        <FieldHelp label="Hardware selection" appendTo={() => document.body} body={<>
          <p><strong>Automatic</strong> evaluates every GPU system the selected simulator and backend support for this model, sizes the deployment each one needs, and compares the lowest-cost priced configuration on each path.</p>
          <p><strong>Choose systems</strong> evaluates only the systems you tick, and nothing else. If none of them can be sized the page says so and does not substitute another.</p>
          <p>Calculate sizes <em>new capacity</em>: it works out how many GPUs the workload needs. To see what a fixed deployment you already have would cost and carry, use the Hardware usage chart on the results.</p>
          <p>The simulator and backend are set in Settings, and prices come from Cost sources. A system with no complete price is still sized but is left out of the cost comparison.</p>
        </>} />
      </div>
      {selected !== null && (
        <div role="group" aria-label="Systems to evaluate" className={styles.hardwareChoices}>
          {eligible.map(gpu => (
            <Checkbox key={gpu.systemId} id={`hybrid-hardware-${gpu.systemId}`} label={labelOf(gpu.systemId)}
              isChecked={chosen.includes(gpu.systemId)} onChange={(_event, checked) => toggle(gpu.systemId, checked)} />
          ))}
        </div>
      )}
      <p className={styles.hardwareStatement} role="status">
        {selected === null
          ? `ConfigIQ will evaluate ${plural(eligible.length, 'eligible GPU system', 'eligible GPU systems')} for ${modelLabel || 'the selected model'} on ${backendLabel} (${simulatorLabel}) and compare the lowest-cost priced configuration on each path.`
          : chosen.length === 0
            ? 'Choose at least one system to evaluate, or switch back to Automatic.'
            : `ConfigIQ will evaluate only the ${plural(chosen.length, 'system', 'systems')} you chose: ${chosen.map(labelOf).join(', ')}. No other system is substituted.`}
        {unavailable.length > 0 && ` ${unavailable.map(labelOf).join(', ')} ${unavailable.length === 1 ? 'is' : 'are'} not supported by the selected simulator and backend.`}
      </p>
    </div>
  )
}

/**
 * Lead with what the comparison can use. Counts keep four different things
 * apart (attempted, sized, sized and priced, failed), and everything excluded
 * sits in a secondary list with the reason, grouped by what the reason means.
 */
export function EvaluationSummary({ counts, failures, unpricedSystemIds, unfinishedSystemIds, gpuOptions, scoped, onRetry }: {
  counts: EvaluationCounts
  failures: SizingFailure[]
  unpricedSystemIds: string[]
  unfinishedSystemIds: string[]
  gpuOptions: GpuOption[]
  scoped: boolean
  onRetry?: () => void
}) {
  const [open, setOpen] = React.useState(false)
  const groups = (Object.keys(FAILURE_CATEGORY_LABELS) as FailureCategory[]).map(category => ({
    category, systems: failures.filter(failure => failureCategory(failure) === category),
  })).filter(group => group.systems.length > 0)
  const excluded = counts.failed + counts.sizedUnpriced + counts.notFinished
  const label = (systemId: string) => gpuSystemDisplayLabel(systemId, gpuOptions)

  return (
    <div className={styles.evaluation} data-testid="evaluation-summary">
      <p role="status" className={styles.evaluationLine}>
        <strong>Comparison available.</strong>{' '}
        {counts.sizedAndPriced.toLocaleString('en-US')} of {plural(counts.evaluated, 'GPU system', 'GPU systems')} were sized and priced{scoped ? ' (your selection)' : ''}.
        {counts.failed > 0 && ` ${counts.failed.toLocaleString('en-US')} could not be sized.`}
        {counts.sizedUnpriced > 0 && ` ${counts.sizedUnpriced.toLocaleString('en-US')} ${counts.sizedUnpriced === 1 ? 'was' : 'were'} sized but ${counts.sizedUnpriced === 1 ? 'has' : 'have'} no complete price.`}
        {counts.notFinished > 0 && ` ${counts.notFinished.toLocaleString('en-US')} did not finish.`}
        <FieldHelp label="What these counts mean" appendTo={() => document.body} body={<>
          <p>These count GPU <em>systems</em> (types of hardware), not GPUs. How many GPUs, instances or servers a deployment needs is shown on each result.</p>
          <p><strong>Sized</strong> means the simulator returned a configuration that meets your targets. <strong>Priced</strong> means it also has a complete rented or purchase price. The cost comparison uses systems that are both.</p>
        </>} />
      </p>
      {onRetry && (counts.failed > 0 || counts.notFinished > 0) && (
        <div><Button type="button" variant="secondary" size="sm" onClick={onRetry}>Size the systems without a result</Button></div>
      )}
      {excluded > 0 && (
        <ExpandableSection toggleText={`Excluded systems (${excluded})`} isExpanded={open} onToggle={(_event, expanded) => setOpen(expanded)}>
          <div className={styles.excludedGroups}>
            {groups.map(({ category, systems }) => (
              <section key={category} aria-label={FAILURE_CATEGORY_LABELS[category].title}>
                <h4>{FAILURE_CATEGORY_LABELS[category].title} ({systems.length})</h4>
                <p>{FAILURE_CATEGORY_LABELS[category].detail}</p>
                <ul>{systems.map(failure => <li key={failure.systemId}>{label(failure.systemId)}{failure.code ? ` · ${failure.code}` : ''}</li>)}</ul>
              </section>
            ))}
            {unpricedSystemIds.length > 0 && (
              <section aria-label="Sized, not priced">
                <h4>Sized, not priced ({unpricedSystemIds.length})</h4>
                <p>These were sized, but no complete rented or purchase price exists for the configuration, so they are not in the cost comparison. Check Cost sources.</p>
                <ul>{unpricedSystemIds.map(id => <li key={id}>{label(id)}</li>)}</ul>
              </section>
            )}
            {unfinishedSystemIds.length > 0 && (
              <section aria-label="Did not finish">
                <h4>Did not finish ({unfinishedSystemIds.length})</h4>
                <p>The run was cancelled before these were sized.</p>
                <ul>{unfinishedSystemIds.map(id => <li key={id}>{label(id)}</li>)}</ul>
              </section>
            )}
          </div>
        </ExpandableSection>
      )}
    </div>
  )
}

/** The explicit "nothing usable" state for a hardware choice the user made. */
export function ScopeUnsizedNotice({ onClear }: { onClear: () => void }) {
  return (
    <Alert variant="info" isInline title="No system you chose could be sized" className={styles.scopeNotice}
      actionLinks={<AlertActionLink onClick={onClear}>Switch to Automatic</AlertActionLink>}>
      ConfigIQ kept your hardware choice and did not substitute another configuration. Change the selection or the workload targets, or switch to Automatic and calculate again to evaluate every eligible system.
    </Alert>
  )
}
