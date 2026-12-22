'use client'

import * as React from 'react'
import Link from 'next/link'
import { Alert, Button, Label } from '@patternfly/react-core'
import { FieldHelp } from '@/components/ui/FieldHelp'
import {
  clearHybridSaved, exportHybridSavedJson, importHybridSaved, loadHybridSaved, removeHybridSaved,
  type HybridSavedDocument, type HybridSavedEntry, type HybridSavedOption,
} from '@/lib/hybrid-savings/saved'
import { recommendHandoff } from '@/lib/hybrid-savings/handoff'
import { formatCostPerMillionOutputTokens, formatHybridUsd } from '@/lib/hybrid-savings/token-economics'
import styles from './HybridSavedResults.module.css'

const whole = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 })

function when(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value
    : date.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function deployment(option: HybridSavedOption): string {
  if (option.key === 'hosted') return option.offer ?? 'Hosted API'
  const units = option.wholeUnits === null ? null : `${whole.format(option.wholeUnits)} ${option.key === 'rented' ? 'instance' : 'server'}${option.wholeUnits === 1 ? '' : 's'}`
  const gpus = option.gpus === null ? null : `${whole.format(option.gpus)} ${option.key === 'rented' ? 'billed' : 'installed'} GPU${option.gpus === 1 ? '' : 's'}`
  return [option.systemLabel, units, gpus, option.offer].filter(Boolean).join(' · ')
}

function priceStatus(option: HybridSavedOption): string {
  if (option.key === 'hosted') return '—'
  return [option.priceKind === 'automated' ? 'Automatically collected' : option.priceKind === 'curated' ? 'Curated estimate' : null,
    option.indicative ? 'indicative' : null, option.stale ? 'stale' : null].filter(Boolean).join(' · ') || '—'
}

function Entry({ entry, onRemove }: { entry: HybridSavedEntry, onRemove: (id: string) => void }) {
  const selfManaged = entry.options.filter(option => option.key !== 'hosted' && option.systemId !== null)
    .sort((a, b) => a.monthlyCost - b.monthlyCost)[0]
  const handoff = selfManaged ? recommendHandoff({
    model: entry.model, systemId: selfManaged.systemId, isl: entry.workload.averageInputTokens, osl: entry.workload.averageOutputTokens,
    ttftMs: entry.workload.targetTtftMs, tpotMs: entry.workload.targetTpotMs, prefixTokens: entry.workload.prefixTokens,
    peakRequestsPerSecond: entry.workload.peakRequestsPerSecond, simulator: entry.simulator, backend: entry.backend, backendVersion: entry.backendVersion,
  }) : null
  const ev = entry.evaluation
  return (
    <article className={styles.entry} aria-label={entry.name}>
      <div className={styles.entryHead}>
        <h3>{entry.name}</h3>
        <span className={styles.meta}>Saved {when(entry.savedAt)}</span>
      </div>
      <p className={styles.meta}>
        {compact.format(entry.workload.monthlyInputTokens)} input + {compact.format(entry.workload.monthlyOutputTokens)} output tokens a month ·{' '}
        {whole.format(entry.workload.averageInputTokens)} / {whole.format(entry.workload.averageOutputTokens)} tokens per request ·{' '}
        {entry.basis.costView === 'fully-loaded' ? 'Full TCO' : 'Direct running costs'} over {entry.basis.analysisMonths} months ·{' '}
        rented billing {entry.basis.billingMode.replace(/-/g, ' ')} · {entry.simulator}{entry.backend ? ` · ${entry.backend}` : ''}
      </p>
      <table className={styles.table}>
        <caption>Estimated monthly cost by option{entry.hostedModel && entry.hostedModel !== entry.model ? `. Hosted model ${entry.hostedModel} differs from ${entry.model}, so quality and capability may differ.` : '.'}</caption>
        <thead><tr><th scope="col">Option</th><th scope="col" className={styles.num}>Monthly cost</th><th scope="col" className={styles.num}>Per 1M output tokens</th><th scope="col">Deployment</th><th scope="col">Price status</th></tr></thead>
        <tbody>
          {entry.options.map(option => (
            <tr key={option.key}>
              <th scope="row">{option.label}{entry.lowest === option.key && <> <Label color="green" isCompact>Lowest estimated cost</Label></>}</th>
              <td className={styles.num}>{formatHybridUsd(option.monthlyCost)}</td>
              <td className={styles.num}>{option.costPerMillionOutputTokens === null ? '—' : formatCostPerMillionOutputTokens(option.costPerMillionOutputTokens)}</td>
              <td>{deployment(option)}</td>
              <td>{priceStatus(option)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className={styles.meta}>
        Evaluated {whole.format(ev.evaluated)} GPU system{ev.evaluated === 1 ? '' : 's'}: {whole.format(ev.sizedAndPriced)} sized and priced
        {ev.failed > 0 && `, ${whole.format(ev.failed)} could not be sized`}{ev.notFinished > 0 && `, ${whole.format(ev.notFinished)} did not finish`}.
        {entry.hardware.chosen && ' Hardware was limited to the systems chosen.'}
        <FieldHelp label="What the counts mean" appendTo={() => document.body} body="These count GPU systems (types of hardware), not GPUs. The comparison covers only the systems that were sized and priced." />
      </p>
      {!ev.complete && <p className={styles.warn}>Incomplete evaluation: the cheapest option may not be among those evaluated.</p>}
      {entry.pricesStale && <p className={styles.warn}>Some prices were stale when this was saved.</p>}
      <div className={styles.actions}>
        <Link href={entry.link}>Open this scenario</Link>
        {handoff?.ok && <Link href={handoff.href}>Size and deploy {selfManaged!.systemLabel ?? 'it'} in Recommend sizing</Link>}
        <Button type="button" variant="link" isDanger size="sm" aria-label={`Remove ${entry.name}`} onClick={() => onRemove(entry.id)}>Remove</Button>
      </div>
    </article>
  )
}

/** Saved Hybrid Savings comparisons: cost scenarios kept apart from sized results. */
export function HybridSavedResults() {
  const [state, setState] = React.useState<{ document: HybridSavedDocument | null, problem: string | null, notice: string | null }>(
    { document: null, problem: null, notice: null })
  const fileRef = React.useRef<HTMLInputElement>(null)
  React.useEffect(() => {
    const loaded = loadHybridSaved()
    setState({ document: loaded.document, problem: loaded.problem, notice: null })
  }, [])
  if (state.document === null) return null
  const entries = state.document.entries
  if (entries.length === 0 && state.problem === null && state.notice === null) return null

  const apply = (result: ReturnType<typeof removeHybridSaved>, success: string) => setState(
    result.ok ? { document: result.document, problem: null, notice: success } : { ...state, problem: null, notice: result.problem })

  const exportJson = () => {
    const blob = new Blob([exportHybridSavedJson(state.document!)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `configiq-hybrid-comparisons-${new Date().toISOString().slice(0, 10)}.json`
    document.body.append(anchor); anchor.click(); anchor.remove(); URL.revokeObjectURL(url)
  }

  return (
    <section className={styles.section} aria-labelledby="hybrid-saved-heading">
      <div className={styles.heading}>
        <div>
          <h2 id="hybrid-saved-heading">Hybrid cost comparisons</h2>
          <p className={styles.lead}>Cost scenarios saved from Hybrid savings. They are not sized results, so they are kept apart from the table above. Each records the prices and assumptions it was saved with, which will differ from today&apos;s.</p>
        </div>
        <div className={styles.actions}>
          <Button type="button" variant="secondary" size="sm" onClick={exportJson} isDisabled={entries.length === 0}>Export JSON</Button>
          <Button type="button" variant="secondary" size="sm" onClick={() => fileRef.current?.click()}>Import JSON</Button>
          <Button type="button" variant="link" isDanger size="sm" isDisabled={entries.length === 0}
            onClick={() => apply(clearHybridSaved(), 'Hybrid comparisons cleared.')}>Clear all</Button>
          <input ref={fileRef} type="file" accept="application/json,.json" hidden aria-label="Import Hybrid comparisons"
            onChange={async event => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) apply(importHybridSaved(await file.text()), 'Hybrid comparisons imported.')
            }} />
        </div>
      </div>
      {state.problem && <Alert variant="warning" isInline title="Saved Hybrid comparisons could not be read">{state.problem}</Alert>}
      {state.notice && <p role="status" className={styles.meta}>{state.notice}</p>}
      {entries.map(entry => <Entry key={entry.id} entry={entry} onRemove={id => apply(removeHybridSaved(id), 'Removed.')} />)}
    </section>
  )
}
