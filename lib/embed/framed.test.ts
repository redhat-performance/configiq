import { describe, expect, it } from 'vitest';
import { isFramed } from './framed';

describe('isFramed', () => {
  it('reads the relationship from the window it is given', () => {
    // A top-level document is its own parent; a framed one has another.
    const top: { parent?: unknown } = {};
    top.parent = top;
    const child = { parent: top };

    expect(isFramed(top as Window)).toBe(false);
    expect(isFramed(child as Window)).toBe(true);
  });
});
