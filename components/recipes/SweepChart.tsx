'use client';

import * as React from 'react';

import type { Recipe } from '@/shared/embed-protocol/recipes';

import styles from './Recipes.module.css';

type Point = Recipe['benchmarks'][number]['sweep'][number];
export type SweepMetric = 'throughput' | 'ttft' | 'itl';

// Series colours the other charts already use, so a metric keeps one colour.
const COLORS: Record<SweepMetric, string> = {
  throughput: 'var(--gc-link-fill, #0066cc)',
  ttft: '#009596',
  itl: '#5e40be',
};
const tick = new Intl.NumberFormat(undefined, { notation: 'compact', maximumSignificantDigits: 3 });

/**
 * One measured metric against concurrency.
 *
 * A missing measurement keeps its place on the axis and leaves a gap in the
 * line, rather than being joined across or drawn as zero. Each point carries its
 * value in a title, and the whole chart has an accessible name; the same numbers
 * are in the table beneath it.
 */
export function SweepChart({ points, metric, label }: {
  points: readonly Point[];
  metric: SweepMetric;
  label: string;
}) {
  const data = [...points].sort((a, b) => a.concurrency - b.concurrency);
  const values = data.map(point => point[metric]).filter((value): value is number => value !== null);
  if (values.length < 2) return null;
  const max = Math.max(...values) || 1;
  const x = (index: number) => 48 + (232 * index) / (data.length - 1);
  const y = (value: number) => 96 - (80 * value) / max;
  const path = data.map((point, index) => {
    const value = point[metric];
    if (value === null) return '';
    return `${data[index - 1]?.[metric] == null ? 'M' : 'L'}${x(index)} ${y(value)}`;
  }).join(' ');
  const every = Math.ceil(data.length / 7);
  return (
    <svg viewBox="0 0 300 140" role="img" aria-label={`${label} by concurrency`} className={styles.chart}>
      {[0, max / 2, max].map(value => (
        <g key={value}>
          <line x1={48} x2={280} y1={y(value)} y2={y(value)} stroke="currentColor" opacity={0.18} />
          <text x={42} y={y(value) + 4} textAnchor="end">{tick.format(value)}</text>
        </g>
      ))}
      <path d={path} fill="none" stroke={COLORS[metric]} strokeWidth={2.5} strokeLinejoin="round" />
      {data.map((point, index) => {
        const value = point[metric];
        return (
          <g key={point.concurrency}>
            {(index % every === 0 || index === data.length - 1) && (
              <text x={x(index)} y={114} textAnchor="middle">{point.concurrency}</text>
            )}
            {value !== null && (
              <circle cx={x(index)} cy={y(value)} r={4} fill={COLORS[metric]}>
                <title>{`Concurrency ${point.concurrency} · ${label}: ${value.toLocaleString()}`}</title>
              </circle>
            )}
          </g>
        );
      })}
      <text x={164} y={135} textAnchor="middle">Concurrency</text>
    </svg>
  );
}
