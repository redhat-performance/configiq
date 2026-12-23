import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import SweepChart from './SweepChart';

const points = [1, 4, 16].map(concurrency => ({ concurrency, throughput: concurrency * 100, ttft: null, itl: 2 }));
it('graphs measured concurrency and exposes units to assistive technology', () => {
  const html = renderToStaticMarkup(<SweepChart points={points} metric="throughput" label="Output tokens/s" />);
  expect(html).toContain('<svg');
  expect(html).toContain('Output tokens/s');
  expect(html).toContain('16');
  expect(html).not.toMatch(/NaN|Infinity/);
});
it('does not graph absent measurements', () => {
  expect(renderToStaticMarkup(<SweepChart points={points} metric="ttft" label="TTFT" />)).not.toContain('<svg');
});
it('leaves a gap rather than connecting across a missing measurement', () => {
  const gap = [points[0], { ...points[1], throughput: null }, points[2]];
  const html = renderToStaticMarkup(<SweepChart points={gap} metric="throughput" label="Output tokens/s" />);
  expect(html.match(/<circle /g)).toHaveLength(2);
  expect(html).not.toMatch(/<path d="[^"]*L/);
});
