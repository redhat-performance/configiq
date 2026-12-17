// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tooltips = vi.hoisted(
  () => [] as Array<{ content: string; position: string | undefined }>,
);

vi.mock('@/contexts/ThemeContext', () => ({
  useTheme: () => ({ scheme: 'system', setScheme: () => {}, canControlTheme: true }),
}));

// The tooltip's own placement is PatternFly's; what this control decides is
// which side to ask for, so the mock records the request.
vi.mock('@patternfly/react-core', () => ({
  ToggleGroup: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  ToggleGroupItem: ({ icon }: { icon?: React.ReactNode }) => (
    <button type="button">{icon}</button>
  ),
  Tooltip: ({
    content,
    position,
    children,
  }: {
    content: string;
    position?: string;
    children: React.ReactNode;
  }) => {
    tooltips.push({ content, position });
    return <>{children}</>;
  },
}));

import { ThemeToggle } from './ThemeToggle';

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  tooltips.length = 0;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

/**
 * The segmented control sits in the masthead, so a right-hand tooltip covers
 * its neighbour. Every label opens below the icon instead.
 */
describe('theme toggle tooltips', () => {
  it('asks for each label below the icon, not beside it', async () => {
    await act(async () => root.render(<ThemeToggle />));

    expect(tooltips).toEqual([
      { content: 'System', position: 'bottom' },
      { content: 'Light', position: 'bottom' },
      { content: 'Dark', position: 'bottom' },
    ]);
  });
});
