import { Alert, Button } from '@patternfly/react-core'
import { FieldHelp } from '@/components/ui/FieldHelp'
import type { RequestMixAnalysis } from '@/lib/hybrid-savings/workload-basis'
import { REQUEST_MIX_ALIGNMENT_TOLERANCE } from '@/lib/hybrid-savings/workload-basis'
import type { ReconcileOption } from '@/lib/hybrid-savings/workload-reconcile'
import styles from './hybrid-savings.module.css'

const count = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })

function amount(option: ReconcileOption, value: number): string {
  return count.format(value)
}

/**
 * Says plainly that the monthly totals and the average request sizes describe
 * different traffic, shows both request counts, and offers each single change
 * that would make them agree. Nothing is changed until the user chooses.
 */
export function WorkloadConsistency({ mix, options, onChoose }: {
  mix: RequestMixAnalysis
  options: ReconcileOption[]
  onChoose: (option: ReconcileOption) => void
}) {
  if (!mix.twoSided || mix.aligned || mix.inputImpliedRequests === null || mix.outputImpliedRequests === null) return null
  const input = mix.inputImpliedRequests
  const output = mix.outputImpliedRequests
  const sizing = mix.sizingRequests!
  const sizedOn = input >= output ? 'input' : 'output'
  const usable = options.filter(option => option.to !== null)
  const refused = options.filter(option => option.to === null)

  return (
    <Alert className={styles.consistency} variant="warning" isInline
      title="Your monthly totals and average request sizes do not match."
      data-testid="workload-consistency">
      <div className={styles.consistencyLine}>
        The input total implies <strong>{count.format(input)}</strong> requests a month
        ({count.format(mix.monthlyInputTokens)} ÷ {count.format(mix.averageInputTokens)}); the output total implies{' '}
        <strong>{count.format(output)}</strong> ({count.format(mix.monthlyOutputTokens)} ÷ {count.format(mix.averageOutputTokens)}).
        <FieldHelp label="How the request counts are worked out" appendTo={() => document.body} body={<>
          <p>Requests a month = monthly tokens ÷ average tokens per request, worked out once from the input side and once from the output side.</p>
          <p>The two agree when they are within {REQUEST_MIX_ALIGNMENT_TOLERANCE * 100}% of each other, so figures that are rounded do not raise this.</p>
        </>} />
      </div>
      <p>
        <strong>Sizing</strong> uses the larger count, {count.format(sizing)} requests a month (from the {sizedOn} side), so the hardware
        is sized for the heavier of the two. <strong>Hosted token charges</strong> use your monthly totals as entered, so they do not change; the request lengths can still change which hosted tariff or per-request fee applies.
      </p>
      {usable.length > 0 && (
        <div role="group" aria-label="Make the totals and request sizes agree" className={styles.consistencyActions}>
          <span className={styles.consistencyLead}>Make them agree by changing one of:</span>
          {usable.map(option => (
            <span key={option.field} className={styles.consistencyOption}>
              <Button type="button" variant="secondary" size="sm" onClick={() => onChoose(option)}
                aria-label={`Change ${option.label.toLowerCase()} from ${amount(option, option.from)} to ${amount(option, option.to!)} ${option.unit}`}>
                {option.label}: {amount(option, option.from)} → {amount(option, option.to!)}
              </Button>
              <FieldHelp label={`What changing ${option.label.toLowerCase()} does`} appendTo={() => document.body} body={option.effect} />
            </span>
          ))}
        </div>
      )}
      {refused.length > 0 && usable.length === 0 && (
        <p>None of the single changes can make them agree: {refused[0].reason} Edit the values directly instead.</p>
      )}
      {refused.length > 0 && usable.length > 0 && (
        <p className={styles.consistencyNote}>
          Not offered: {refused.map(option => `${option.label.toLowerCase()} (${option.reason!.replace(/\.$/, '').toLowerCase()})`).join('; ')}.
        </p>
      )}
    </Alert>
  )
}

/** A change the page made on the user's behalf, with a way back. */
export function WorkloadChangeNotice({ message, onUndo }: { message: string, onUndo: () => void }) {
  return (
    <p role="status" className={styles.workloadChange}>
      <span>{message}</span>
      <Button type="button" variant="link" isInline size="sm" onClick={onUndo}>Undo</Button>
    </p>
  )
}
