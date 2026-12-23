import React from 'react';
import type { RecipeResult } from './src/recipe-types';

type Sweep = NonNullable<RecipeResult['benchmarks'][number]['sweep']>;
const colors = { throughput: '#2884d8', ttft: '#009596', itl: '#8875df' };
const tick = new Intl.NumberFormat(undefined, { notation: 'compact', maximumSignificantDigits: 3 });

export default function SweepChart({ points, metric, label }: {
  points: Sweep; metric: keyof typeof colors; label: string;
}) {
  const data = [...points].sort((a, b) => a.concurrency - b.concurrency);
  const values = data.map(p => p[metric]).filter(v => v !== null);
  if (values.length < 2) return null;
  const max = Math.max(...values) || 1;
  const x = (i: number) => 48 + 232 * i / (data.length - 1);
  const y = (v: number) => 96 - 80 * v / max;
  // Keep missing measurements on the axis without drawing across the gap.
  const path = data.map((p, i) => {
    const value = p[metric];
    if (value === null) return '';
    return `${data[i - 1]?.[metric] == null ? 'M' : 'L'}${x(i)} ${y(value)}`;
  }).join(' ');
  return (
    <svg viewBox="0 0 300 140" width="100%" role="img" aria-label={`${label} by concurrency`}
      style={{ display: 'block', fill: 'currentColor', fontSize: 12 }}>
      {[0, max / 2, max].map(v => (
        <g key={v}>
          <line x1={48} x2={280} y1={y(v)} y2={y(v)} stroke="currentColor" opacity={0.18} />
          <text x={42} y={y(v) + 4} textAnchor="end">{tick.format(v)}</text>
        </g>
      ))}
      <path d={path} fill="none" stroke={colors[metric]} strokeWidth={2.5} strokeLinejoin="round" />
      {data.map((p, i) => {
        const value = p[metric];
        return <g key={i}>
          {(i % Math.ceil(data.length / 7) === 0 || i === data.length - 1) &&
            <text x={x(i)} y={114} textAnchor="middle">{p.concurrency}</text>}
          {value !== null && <circle cx={x(i)} cy={y(value)} r={4} fill={colors[metric]}>
            <title>{`Concurrency ${p.concurrency} · ${label}: ${value.toLocaleString()}`}</title>
          </circle>}
        </g>;
      })}
      <text x={164} y={135} textAnchor="middle">Concurrency</text>
    </svg>
  );
}
