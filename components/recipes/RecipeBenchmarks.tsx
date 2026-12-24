'use client';

import * as React from 'react';
import { Button } from '@patternfly/react-core';

import {
  benchmarkLabel, graphable, platformLabel, playbooksUrl, runHardware, runQualifiers, sortedSweep, testedElsewhere,
} from '@/lib/recipes/format';
import type { Recipe } from '@/shared/embed-protocol/recipes';

import { SweepChart, type SweepMetric } from './SweepChart';
import styles from './Recipes.module.css';

const METRICS: readonly (readonly [SweepMetric, string])[] = [
  ['throughput', 'Output tokens/s'],
  ['ttft', 'Time to first token · p50 (ms)'],
  ['itl', 'Inter-token latency · p50 (ms)'],
];
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const format = (value: number | null | undefined) => (value == null ? '—' : number.format(value));

/** A link to a Playbooks file, or nothing when the catalog's revision or path cannot be trusted. */
export function PlaybooksLink({ sha, path, children }: React.PropsWithChildren<{
  sha: string | null | undefined; path: string | null | undefined;
}>) {
  const href = playbooksUrl(sha, path);
  if (!href) return null;
  return <a href={href} target="_blank" rel="noopener noreferrer">{children} ↗</a>;
}

/**
 * The runs Playbooks published for a recipe, one at a time.
 *
 * Every number sits beside what qualifies it: the platform it was measured on
 * when that is not this cluster's, how complete the sweep was, and whether the
 * configuration was proven to be the recipe's. Those are shown whether or not a
 * run has a sweep, because a figure from an unproven configuration must never
 * appear without saying so.
 */
export function RecipeBenchmarks({ recipe }: { recipe: Pick<Recipe, 'benchmarks' | 'platform' | 'sourceSha'> }) {
  const [index, setIndex] = React.useState(0);
  const run = recipe.benchmarks[index];
  if (!run) return <p className={styles.meta}>No benchmark results published for this recipe.</p>;

  const points = sortedSweep(run);
  const elsewhere = testedElsewhere(run, recipe.platform);
  const facts = [
    runHardware(run.hardware),
    elsewhere && `Tested on ${platformLabel(elsewhere)}`,
    run.concurrency != null && `Reference concurrency: ${run.concurrency}`,
  ].filter(Boolean).join(' · ');

  return (
    <section aria-label="Playbooks benchmarks" className={styles.bench}>
      <div className={styles.benchHead}>
        <strong>Playbooks benchmarks</strong>
        {recipe.benchmarks.map((candidate, position) => (
          <Button
            key={candidate.run}
            size="sm"
            variant={position === index ? 'primary' : 'secondary'}
            aria-pressed={position === index}
            title={candidate.run}
            onClick={() => setIndex(position)}
          >
            {benchmarkLabel(candidate)}
          </Button>
        ))}
        <PlaybooksLink sha={recipe.sourceSha} path={run.path}>Run results</PlaybooksLink>
      </div>
      <p className={styles.meta}>{facts}</p>
      <div className={styles.tiles}>
        {METRICS.map(([metric, label]) => (
          <div key={metric} className={styles.tile}>
            <div className={styles.tileLabel}>{label}</div>
            <strong className={styles.tileValue}>{format(run[metric])}</strong>
            {graphable(run) && <SweepChart points={points} metric={metric} label={label} />}
          </div>
        ))}
      </div>
      <p className={styles.qualifiers}>{runQualifiers(run, elsewhere !== null).join(' · ')}</p>
      {points.length > 0 && (
        <details>
          <summary>Measurements by concurrency ({points.length})</summary>
          <div className={styles.tableScroll}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Concurrency</th>
                  {METRICS.map(([key, label]) => <th key={key}>{label}</th>)}
                  <th>Failed requests</th>
                </tr>
              </thead>
              <tbody>
                {points.map(point => (
                  <tr key={point.concurrency}>
                    <th scope="row">{point.concurrency}</th>
                    {METRICS.map(([key]) => <td key={key}>{format(point[key])}</td>)}
                    <td>{format(point.failed)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>
  );
}
