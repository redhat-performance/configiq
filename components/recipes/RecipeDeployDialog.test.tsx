// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RecipesRequestError } from '@/lib/embed/bridge';

const fixture = <T = Record<string, unknown>>(name: string): T => JSON.parse(
  readFileSync(join(process.cwd(), 'services/aimanifests/tests/fixtures/responses', `${name}.json`), 'utf8'),
) as T;

const embed = vi.hoisted(() => ({ request: vi.fn(), requestRecipes: vi.fn() }));
vi.mock('@/contexts/EmbedContext', () => ({ useEmbed: () => embed }));

import type { Recipe, RecipeReview } from '@/shared/embed-protocol/recipes';

import { RecipeDeployDialog } from './RecipeDeployDialog';

const recipe = fixture<Recipe[]>('match').find(row => row.deployable)!;
const review = fixture<RecipeReview>('review');
const selection = {
  model: 'chat', project: 'team', nodeType: 'h200-8', placement: '',
  revision: fixture<{ revision: string }>('options').revision,
};
const reviewId = '11111111-1111-4111-8111-111111111111';
const receipt = { name: 'chat', namespace: 'team', uid: 'uid-1' };

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let onClose: () => void;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  embed.request.mockReset().mockImplementation(async (op: { action: string }) => {
    if (op.action === 'review') return { reviewId, warnings: ['The dashboard accepted a copy of this object.'] };
    if (op.action === 'submit') return receipt;
    if (op.action === 'status') return { conditions: [], url: null };
    throw new Error(`unexpected ${op.action}`);
  });
  embed.requestRecipes.mockReset().mockResolvedValue(review);
  onClose = vi.fn() as unknown as () => void;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const render = async (projects = ['team', 'other']) => {
  await act(async () => {
    root.render(<RecipeDeployDialog recipe={recipe} selection={selection} projects={projects} onClose={onClose} />);
  });
};
const text = () => document.body.textContent ?? '';
const button = (label: string) => [...document.querySelectorAll('button')].find(node => node.textContent === label) as HTMLButtonElement | undefined;
const click = async (label: string) => { await act(async () => button(label)!.click()); };
const input = (id: string) => document.getElementById(id) as HTMLInputElement;
const type = async (id: string, value: string) => {
  await act(async () => {
    const node = input(id);
    const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const recipesCalls = () => embed.requestRecipes.mock.calls.map(([op]) => op as Record<string, unknown>);
const deploymentCalls = (action: string) => embed.request.mock.calls.map(([op]) => op as { action: string }).filter(op => op.action === action);
const reviewed = async () => { await click('Review deployment'); };

describe('the form', () => {
  it('starts from what the recipe says, in the project the reader chose', async () => {
    await render();

    expect(text()).toContain('Deploy chat-h200-tp8');
    expect(input('recipe-name').value).toBe(recipe.defaults!.name);
    expect(input('recipe-uri').value).toBe(recipe.defaults!.uri);
    expect((document.getElementById('recipe-project') as HTMLSelectElement).value).toBe('team');
  });

  it('asks for nothing it cannot review: a name, a location and a project', async () => {
    await render();
    expect(button('Review deployment')!.disabled).toBe(false);

    await type('recipe-name', '  ');
    expect(button('Review deployment')!.disabled).toBe(true);
    await type('recipe-name', 'chat');
    await type('recipe-uri', '');
    expect(button('Review deployment')!.disabled).toBe(true);
  });
});

describe('reviewing', () => {
  it('asks the service for the review with the reviewer\'s edits, then has the dashboard dry-run that object', async () => {
    await render();
    await type('recipe-name', 'chat-prod');
    await type('recipe-uri', 'pvc://weights/chat');
    await reviewed();

    expect(recipesCalls()).toEqual([{
      action: 'review', selection, entryId: recipe.entryId,
      edits: { ...recipe.defaults, name: 'chat-prod', uri: 'pvc://weights/chat' },
    }]);
    expect(deploymentCalls('review')).toEqual([{ action: 'review', manifest: review.manifest }]);
    expect(deploymentCalls('submit')).toHaveLength(0);
  });

  it('shows what must be checked first, what was verified, what changed and the YAML', async () => {
    await render();
    await reviewed();

    expect(text()).toContain('What to check before you deploy');
    for (const fact of review.facts) expect(text()).toContain(fact.label);
    // The things that need the reader's attention come before the ones that do not.
    const order = review.facts.map(fact => fact.severity);
    expect(order).toContain('attention');
    const dts = [...document.querySelectorAll('dt')].map(node => node.textContent);
    const first = review.facts.find(fact => fact.severity === 'attention')!.label;
    expect(dts[0]).toBe(first);
    for (const check of review.checks) expect(text()).toContain(check.id);
    expect(text()).toContain('Changes from the recipe');
    expect(document.body.querySelector('pre')?.textContent).toBe(review.changes);
    expect(text()).toContain(review.yaml.split('\n')[0]);
    // The service's warnings and the dashboard's dry-run result are both said.
    expect(text()).toContain('The dashboard accepted a copy of this object.');
  });

  it('does not create until the reviewer has said they reviewed it', async () => {
    await render();
    await reviewed();

    expect(button('Create deployment')!.disabled).toBe(true);
    await act(async () => document.getElementById('recipe-confirm')!.click());
    expect(button('Create deployment')!.disabled).toBe(false);
  });

  it('shows nothing to create when the service refuses, and says why', async () => {
    embed.requestRecipes.mockRejectedValue(new RecipesRequestError({
      code: 'blocked', message: 'The approved network binding changed.', reasons: ['The approved network binding changed.'],
    }));
    await render();
    await reviewed();

    expect(text()).toContain('The approved network binding changed.');
    expect(button('Create deployment')).toBeUndefined();
    expect(deploymentCalls('review')).toHaveLength(0);
  });

  it('shows nothing to create when the dashboard\'s dry run refuses', async () => {
    embed.request.mockRejectedValue(new Error('Deployment permission denied.'));
    await render();
    await reviewed();

    expect(text()).toContain('Deployment permission denied.');
    expect(button('Create deployment')).toBeUndefined();
  });

  it('discards a review when anything is edited after it', async () => {
    await render();
    await reviewed();
    expect(button('Create deployment')).toBeDefined();

    await type('recipe-display', 'Something else');
    expect(button('Create deployment')).toBeUndefined();
    expect(text()).not.toContain('What to check before you deploy');
  });
});

describe('creating', () => {
  const confirm = async () => {
    await reviewed();
    await act(async () => document.getElementById('recipe-confirm')!.click());
  };

  it('reviews again with the digest the reviewer saw, and creates only from the review the dashboard holds', async () => {
    await render();
    await confirm();
    await click('Create deployment');

    expect(recipesCalls()).toHaveLength(2);
    expect(recipesCalls()[1]).toMatchObject({ action: 'review', expectedReviewDigest: review.reviewDigest });
    expect(deploymentCalls('submit')).toEqual([{ action: 'submit', reviewId }]);
    expect(text()).toContain('Created team/chat. Readiness is not yet confirmed.');
  });

  it('stops when the service says what the reviewer saw has changed, even if nothing here changed', async () => {
    await render();
    await confirm();
    embed.requestRecipes.mockRejectedValueOnce(new RecipesRequestError({
      code: 'review_changed', message: 'What the review shows changed. Review again.',
    }));
    await click('Create deployment');

    expect(deploymentCalls('submit')).toHaveLength(0);
    expect(text()).toContain('What the review shows changed. Review again.');
    // The review is gone, so the reviewer has to look again before anything is created.
    expect(button('Create deployment')).toBeUndefined();
  });

  it('stops when the hardware or recipes changed under it', async () => {
    await render();
    await confirm();
    embed.requestRecipes.mockRejectedValueOnce(new RecipesRequestError({
      code: 'snapshot_changed', message: 'Hardware or recipe data changed.',
    }));
    await click('Create deployment');

    expect(deploymentCalls('submit')).toHaveLength(0);
    expect(button('Create deployment')).toBeUndefined();
  });

  it('stops when the manifest itself is not the one that was reviewed', async () => {
    await render();
    await confirm();
    embed.requestRecipes.mockResolvedValueOnce({ ...review, digest: `sha256:${'f'.repeat(64)}` });
    await click('Create deployment');

    expect(deploymentCalls('submit')).toHaveLength(0);
    expect(text()).toContain('The manifest changed since you reviewed it.');
  });

  it('says to look before trying again if the create may have happened', async () => {
    await render();
    await confirm();
    embed.request.mockImplementation(async (op: { action: string }) => {
      if (op.action === 'review') return { reviewId, warnings: [] };
      throw new Error('The connection was lost.');
    });
    await click('Create deployment');

    expect(text()).toContain('The connection was lost.');
    expect(text()).toContain('Submission attempted. Check team/');
    // Nothing offers a second create.
    expect(button('Create deployment')).toBeUndefined();
    expect(button('Review deployment')).toBeUndefined();
    expect(deploymentCalls('submit')).toHaveLength(1);
  });

  it('reads the status of what it created', async () => {
    await render();
    await confirm();
    await click('Create deployment');
    await click('Refresh deployment status');

    expect(deploymentCalls('status')).toEqual([{ action: 'status', ...receipt }]);
  });
});
