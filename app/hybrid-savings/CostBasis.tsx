import Link from 'next/link'
import { Button } from '@patternfly/react-core'
import { FieldHelp } from '@/components/ui/FieldHelp'
import type { CloudBillingMode, CostAssumptions, CostOption } from '@/lib/hybrid-savings/calc'
import { inputValue } from './AppliedCostAssumptions'
import styles from './hybrid-savings.module.css'

const hoursFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })

/**
 * The financial assumptions the displayed costs rest on, where the costs are,
 * with a way to change them. The values are the applied ones; editing happens in
 * Cost sources, so the same assumptions feed every page.
 */
export function CostBasisStrip({ assumptions }: { assumptions: CostAssumptions }) {
  const full = assumptions.costLens === 'fully-loaded'
  return (
    <section className={styles.costBasisStrip} aria-label="Cost basis" data-testid="cost-basis">
      <dl>
        <div>
          <dt>Cost view</dt>
          <dd>
            {full ? 'Full TCO' : 'Direct running costs'}
            <FieldHelp label="Cost view" appendTo={() => document.body} body={<>
              <p><strong>Full TCO</strong> counts every cost in each breakdown: hardware depreciation net of residual value and the cost of capital, installation, maintenance, power and facilities, operations, and setup spread over the analysis period, as well as rental and token charges.</p>
              <p><strong>Direct running costs</strong> counts only what is spent to keep running: rental and token charges, power, maintenance and platform fees. It leaves out acquisition, capital, installation, operations staffing and initial implementation.</p>
              <p>The same rule applies to all three options, so the two views are comparable path by path.</p>
            </>} />
          </dd>
        </div>
        <div><dt>Analysis period</dt><dd>{inputValue('analysisMonths', assumptions.analysisMonths)}</dd></div>
        <div><dt>Planning capacity</dt><dd>{inputValue('planningCapacityUsePct', assumptions.planningCapacityUsePct)}</dd></div>
        <div>
          <dt>Operations</dt>
          <dd>
            {full
              ? `${inputValue('loadedMonthlyCostPerFte', assumptions.loadedMonthlyCostPerFte)} per FTE · hosted ${assumptions.hostedOperationsFte}, rented ${assumptions.rentedOperationsFte}, purchased ${assumptions.ownedOperationsFte} FTE`
              : 'Not counted in direct running costs'}
          </dd>
        </div>
      </dl>
      <Link className={styles.assumptionsLink} href="/sources#cost-assumptions">Edit in Cost sources</Link>
    </section>
  )
}

const POLICY: Record<CloudBillingMode, string> = {
  'scale-to-zero': 'Scale to zero',
  'active-window': 'Active window',
  'always-on': 'Always on',
}

/** What the rented cost bills for, next to the rented cost, with a way to change it. */
export function RentalBillingNote({ option, assumptions, activeHoursPerMonth, onChange }: {
  option: CostOption
  assumptions: CostAssumptions
  activeHoursPerMonth: number
  onChange: () => void
}) {
  const capacityBlock = option.candidate?.cloudRateKind === 'capacity_block'
  const mode: CloudBillingMode = capacityBlock ? 'always-on' : assumptions.cloudBillingMode
  const hours = option.deployment?.billableInstanceHours ?? null
  const window = hoursFormat.format(activeHoursPerMonth)
  const explanation = mode === 'scale-to-zero'
    ? `Assumes the instances stop between workloads and are billed only while serving: your ${window} processing hours scaled by load, plus a ${hoursFormat.format(assumptions.cloudRuntimeBufferPct)}% runtime buffer for start-up.`
    : mode === 'active-window'
      ? `The required instances are billed for all ${window} processing hours a month, busy or not.`
      : `The required instances are billed for the full ${hoursFormat.format(assumptions.hoursPerMonth)}-hour month.${capacityBlock ? ' This offer is a capacity block, which is always billed for the whole period.' : ''}`
  return (
    <div className={styles.rentalBilling} data-testid="rental-billing">
      <p><strong>Billing: {POLICY[mode]}</strong>{hours !== null && <> · {hoursFormat.format(hours)} billable instance-hours a month</>}</p>
      <p>{explanation}</p>
      {!capacityBlock && <Button type="button" variant="link" isInline size="sm" onClick={onChange}>Change billing policy</Button>}
    </div>
  )
}
