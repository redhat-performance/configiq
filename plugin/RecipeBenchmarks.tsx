import React from 'react';
import { Button } from '@patternfly/react-core';
import type { RecipeResult } from './src/recipe-types';
import SweepChart from './SweepChart';

export function PlaybooksLink({ sha, path, children }: React.PropsWithChildren<{
  sha?: string | null; path?: string | null;
}>) {
  if (!sha || !/^[a-f0-9]{40}$/.test(sha) || !path || !/^models\/[\w./+-]+$/.test(path)
    || path.split('/').some(part => !part || part === '.' || part === '..')) return null;
  return <a href={`https://github.com/openshift-psap/inference-playbooks/blob/${sha}/${path}`}
    target="_blank" rel="noopener noreferrer">{children} ↗</a>;
}

const metrics = [
  ['throughput', 'Output tokens/s'],
  ['ttft', 'Time to first token · p50 (ms)'],
  ['itl', 'Inter-token latency · p50 (ms)'],
] as const;
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const format = (value?: number | null) => value == null ? '—' : number.format(value);
const row: React.CSSProperties = { display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center' };

function benchmarkLabel({ harness, profile, run }: RecipeResult['benchmarks'][number]) {
  if (harness === 'guidellm') return profile === 'IP-8k/1k' ? 'GuideLLM 8k/1k' : 'GuideLLM';
  if (harness === 'aiperf') {
    const context = profile?.match(/^aiperf-agentx-(\d+)([km])$/);
    if (!context) return 'AIPerf';
    return `AIPerf Agentx - ${context[1]}${context[2] === 'm' ? 'M' : 'k'} Context`;
  }
  return harness ?? run;
}

export default function RecipeBenchmarks({ recipe }: { recipe: RecipeResult }) {
  const [index, setIndex] = React.useState(0);
  const run = recipe.benchmarks[index];
  if (!run) return <p style={{ marginTop: 16 }}>No benchmark results published for this recipe.</p>;
  const points = [...(run.sweep ?? [])].sort((a, b) => a.concurrency - b.concurrency);
  const tested = run.tested?.trim().replace(/^rhoai /i, 'RHOAI ');
  const differentPlatform = tested && tested.toLowerCase() !== recipe.platform.trim().toLowerCase();
  return (
    <section aria-label="Playbooks benchmarks" style={{ marginTop: 20, fontVariantNumeric: 'tabular-nums' }}>
      <div style={row}>
        <strong>Playbooks benchmarks</strong>
        {recipe.benchmarks.map((b, i) => (
          <Button key={b.run} size="sm" variant={i === index ? 'primary' : 'secondary'}
            aria-pressed={i === index} onClick={() => setIndex(i)} title={b.run}>
            {benchmarkLabel(b)}
          </Button>
        ))}
        <PlaybooksLink sha={recipe.sourceSha} path={run.path}>Run results</PlaybooksLink>
      </div>
      <p style={{ margin: '10px 0' }}>
        {[run.hardware.replace(/^nvidia-(.+)-x(\d+)$/, '$2 × $1').toUpperCase(),
          differentPlatform && `Tested on ${tested}`,
          run.concurrency != null && `Reference concurrency: ${run.concurrency}`,
        ].filter(Boolean).join(' · ')}
      </p>
      <div style={{ display: 'grid', gap: 12, marginBlock: 12,
        gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 270px), 1fr))' }}>
        {metrics.map(([metric, label]) => (
          <div key={metric} style={{ background: 'var(--pf-t--global--background--color--secondary--default)',
            padding: 14, borderRadius: 10 }}>
            <div>{label}</div>
            <strong style={{ font: '700 26px "Red Hat Display", sans-serif' }}>{format(run[metric])}</strong>
            {run.completeness !== 'smoke' && points.length > 2 &&
              <SweepChart points={points} metric={metric} label={label} />}
          </div>
        ))}
      </div>
      {!!points.length && <details>
        <summary style={{ cursor: 'pointer' }}>Measurements by concurrency ({points.length})</summary>
        <p>{[
          run.completeness === 'full-sweep' ? 'Full sweep' : run.completeness,
          !differentPlatform && run.attribution.startsWith('other-platform') ? 'Tested on a different platform' : '',
          run.attribution.endsWith('configuration: unproven') ? 'Exact configuration unverified' : run.attribution,
        ].filter(Boolean).join(' · ')}</p>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', textAlign: 'right', borderSpacing: 8 }}>
            <thead><tr><th>Concurrency</th>{metrics.map(([key, label]) => <th key={key}>{label}</th>)}<th>Failed requests</th></tr></thead>
            <tbody>{points.map((p, i) => <tr key={i}><th scope="row">{p.concurrency}</th>
              {metrics.map(([key]) => <td key={key}>{format(p[key])}</td>)}<td>{format(p.failed)}</td>
            </tr>)}</tbody>
          </table>
        </div>
      </details>}
    </section>
  );
}
