// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FieldHelp } from './FieldHelp';

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function render() {
  await act(async () => {
    root.render(<FieldHelp label="Demand (req/s)" body="The default is 10 req/s." />);
  });
}

describe('FieldHelp', () => {
  it('renders an accessible help trigger beside a field label', async () => {
    await render();

    const trigger = container.querySelector('button');
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('aria-label')).toBe('Help for Demand (req/s)');
  });

  it('names the popover with the field label by default', async () => {
    await render();

    await act(async () => {
      container.querySelector('button')?.click();
    });

    expect(document.body.textContent).toContain('Demand (req/s)');
    expect(document.body.textContent).toContain('The default is 10 req/s.');
  });
});
