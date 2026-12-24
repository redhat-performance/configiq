// @vitest-environment happy-dom
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { SweepChart } from './SweepChart';

const points = [1, 4, 16].map(concurrency => ({
  concurrency, throughput: concurrency * 100, ttft: null, itl: 2, failed: 0,
}));

describe('the sweep chart', () => {
  it('graphs measured concurrency and exposes units to assistive technology', () => {
    const html = renderToStaticMarkup(<SweepChart points={points} metric="throughput" label="Output tokens/s" />);

    expect(html).toContain('<svg');
    expect(html).toContain('aria-label="Output tokens/s by concurrency"');
    expect(html).toContain('Concurrency 16 · Output tokens/s: 1,600');
    expect(html).not.toMatch(/NaN|Infinity/);
  });

  it('draws nothing for a metric nobody measured', () => {
    expect(renderToStaticMarkup(<SweepChart points={points} metric="ttft" label="TTFT" />)).not.toContain('<svg');
  });

  it('leaves a gap rather than joining across a missing measurement', () => {
    const gap = [points[0], { ...points[1], throughput: null }, points[2]];
    const html = renderToStaticMarkup(<SweepChart points={gap} metric="throughput" label="Output tokens/s" />);

    expect(html.match(/<circle /g)).toHaveLength(2);
    expect(html).not.toMatch(/<path d="[^"]*L/);
  });

  it('orders the points by concurrency whatever order they arrive in', () => {
    const html = renderToStaticMarkup(
      <SweepChart points={[points[2], points[0], points[1]]} metric="throughput" label="x" />,
    );
    expect(html.indexOf('Concurrency 1 ·')).toBeLessThan(html.indexOf('Concurrency 16 ·'));
  });
});
