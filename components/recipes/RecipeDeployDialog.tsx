'use client';

import * as React from 'react';
import {
  Alert, Button, Checkbox, Form, FormGroup, FormSelect, FormSelectOption, Modal, ModalBody, ModalFooter,
  ModalHeader, TextArea, TextInput,
} from '@patternfly/react-core';
import { z } from 'zod';

import { FieldHelp } from '@/components/ui/FieldHelp';
import { useEmbed } from '@/contexts/EmbedContext';
import { RecipesRequestError } from '@/lib/embed/bridge';
import { REVIEW_TTL_MS } from '@/shared/embed-protocol/protocol';
import {
  recipeReviewSchema, type DeploymentFields, type Recipe, type RecipeReview, type RecipeSelection,
} from '@/shared/embed-protocol/recipes';

import styles from './Recipes.module.css';

const dryRun = z.object({ reviewId: z.string().uuid(), warnings: z.array(z.string()) });
const receiptSchema = z.object({ name: z.string(), namespace: z.string(), uid: z.string() });

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof RecipesRequestError) return error.message;
  return error instanceof Error ? error.message : fallback;
}

/**
 * Whether what the reviewer saw can still be trusted, as a code. These mean the
 * service itself says the review is no longer current, so the review is dropped
 * and made again rather than retried.
 */
const STALE = new Set(['review_changed', 'snapshot_changed', 'blocked', 'live_review_unavailable']);

/**
 * The dashboard forgets a review this long after it made it, and refuses a submit
 * for it with the same words it uses for a review that was already consumed, which
 * may have created the deployment. This dialog cannot tell those apart from the
 * refusal, so it never reaches it for an expiry it can see coming: a review older
 * than this is dropped before submit, when nothing has been sent and reviewing
 * again is safe. The margin covers the round trips between the two clocks, which
 * are the same browser's. A refusal inside the window stays ambiguous.
 */
const EXPIRY_MARGIN_MS = 30_000;

/**
 * Review, then create, one recipe's deployment.
 *
 * The service renders the object for the hardware the cluster approved; this
 * dialog never assembles one. The reviewer may change four fields. Nothing is
 * created until they have seen the facts and checks the service reports, the
 * changes from the recipe, and the YAML, and the dashboard has dry-run the object
 * as them under strict validation. Immediately before creating, the review is made
 * again with the digest the reviewer saw, so a hardware approval or warning that
 * changed in the meantime stops the create even when the YAML did not change.
 */
export function RecipeDeployDialog({ recipe, selection, projects, onClose }: {
  recipe: Recipe;
  /** The selection the recipes were matched for; the project is chosen here. */
  selection: Omit<RecipeSelection, 'project'> & { project: string };
  /** Projects this service is set up for and this user may create in. */
  projects: readonly string[];
  onClose: () => void;
}) {
  const { request, requestRecipes } = useEmbed();
  const [project, setProject] = React.useState(
    projects.includes(selection.project) ? selection.project : (projects[0] ?? ''),
  );
  const [edits, setEdits] = React.useState<DeploymentFields>(
    recipe.defaults ?? { name: '', uri: '', displayName: '', description: '' },
  );
  const [review, setReview] = React.useState<{
    recipes: RecipeReview; reviewId: string; warnings: string[]; reviewedAt: number;
  } | null>(null);
  const [confirmed, setConfirmed] = React.useState(false);
  const [receipt, setReceipt] = React.useState<z.infer<typeof receiptSchema> | null>(null);
  const [status, setStatus] = React.useState<unknown>(null);
  const [submitted, setSubmitted] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');

  const invalidate = () => { setReview(null); setConfirmed(false); };
  const change = (fields: Partial<DeploymentFields>) => { setEdits(current => ({ ...current, ...fields })); invalidate(); };
  const target = { ...selection, project };

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (caught) {
      if (caught instanceof RecipesRequestError && STALE.has(caught.code)) invalidate();
      setError(messageOf(caught, 'The request failed.'));
    } finally { setBusy(false); }
  }

  const reviewDeployment = () => run(async () => {
    invalidate();
    const recipes = recipeReviewSchema.parse(await requestRecipes({
      action: 'review', selection: target, entryId: recipe.entryId, edits,
    }));
    // The dashboard dry-runs the object as the signed-in user under strict
    // validation. That is what proves it is well formed and permitted here.
    const proof = dryRun.parse(await request({ action: 'review', manifest: recipes.manifest }));
    setReview({
      recipes, reviewId: proof.reviewId, warnings: [...recipes.warnings, ...proof.warnings], reviewedAt: Date.now(),
    });
  });

  const createDeployment = () => run(async () => {
    if (!review) return;
    if (Date.now() - review.reviewedAt >= REVIEW_TTL_MS - EXPIRY_MARGIN_MS) {
      invalidate();
      throw new Error('This review has expired, so nothing was created. Review it again.');
    }
    // Ask again with the digest the reviewer saw. The service refuses with
    // `review_changed` if anything shown has changed, whether or not the YAML did.
    const current = recipeReviewSchema.parse(await requestRecipes({
      action: 'review', selection: target, entryId: recipe.entryId, edits,
      expectedReviewDigest: review.recipes.reviewDigest,
    }));
    if (current.digest !== review.recipes.digest) {
      invalidate();
      throw new Error('The manifest changed since you reviewed it. Review it again.');
    }
    setSubmitted(true);
    setReceipt(receiptSchema.parse(await request({ action: 'submit', reviewId: review.reviewId })));
  });

  // The page can stop offering deployment while this dialog is open: the console
  // withdrew it, or this account lost the project. The reader's choice of project
  // is kept, and it has to remain one they may create in.
  const available = projects.includes(project);
  const incomplete = busy || !available || !edits.name.trim() || !edits.uri.trim();
  const attention = review?.recipes.facts.filter(fact => fact.severity === 'attention') ?? [];
  const info = review?.recipes.facts.filter(fact => fact.severity === 'info') ?? [];

  return (
    <Modal isOpen variant="large" onClose={busy ? undefined : onClose} aria-label="Deploy recipe">
      <ModalHeader title={`Deploy ${recipe.recipe}`} />
      <ModalBody>
        <p>{recipe.checkpoint} · {recipe.platform} · {selection.nodeType}</p>
        <p>
          Create this recipe&apos;s serving resource in a project, under your own account. You can change the
          four fields below. The rest of the manifest is what the cluster&apos;s approved hardware produced.
        </p>
        {error && <Alert isInline variant="danger" title={error} />}
        {!available && !submitted && (
          <Alert
            isInline
            variant="warning"
            title={projects.length === 0
              ? 'Deployment is no longer available here. Nothing can be reviewed or created.'
              : `You can no longer create deployments in ${project || 'this project'}. Choose another project, or close this.`}
          />
        )}
        {submitted && !receipt && (
          <Alert
            isInline
            variant="warning"
            title={`Submission attempted. Check ${project}/${edits.name} in the dashboard for a new deployment before creating another one.`}
          />
        )}
        {!submitted && (
          <Form>
            <FormGroup label="Project" fieldId="recipe-project" isRequired>
              <FormSelect
                id="recipe-project"
                value={available ? project : ''}
                isDisabled={busy}
                onChange={(_, value) => { setProject(value); invalidate(); }}
              >
                {!available && <FormSelectOption value="" label="Choose a project" isDisabled />}
                {projects.map(name => <FormSelectOption key={name} value={name} label={name} />)}
              </FormSelect>
            </FormGroup>
            <FormGroup label="Deployment name" fieldId="recipe-name" isRequired>
              <TextInput id="recipe-name" isRequired isDisabled={busy} maxLength={63} value={edits.name}
                onChange={(_, name) => change({ name })} />
            </FormGroup>
            <FormGroup
              label="Model URI"
              fieldId="recipe-uri"
              isRequired
              labelHelp={(
                <FieldHelp
                  label="Model URI"
                  body="Where the deployed service reads the model. Make sure the project can read it. A location other than the recipe's should hold the same checkpoint, and the review will say it differs."
                />
              )}
            >
              <TextInput id="recipe-uri" isRequired isDisabled={busy} maxLength={2048} value={edits.uri}
                onChange={(_, uri) => change({ uri })} />
            </FormGroup>
            <FormGroup label="Display name" fieldId="recipe-display">
              <TextInput id="recipe-display" isDisabled={busy} maxLength={128} value={edits.displayName}
                onChange={(_, displayName) => change({ displayName })} />
            </FormGroup>
            <FormGroup label="Description" fieldId="recipe-description">
              <TextArea id="recipe-description" isDisabled={busy} maxLength={1024} value={edits.description}
                onChange={(_, description) => change({ description })} />
            </FormGroup>
          </Form>
        )}
        {review && (
          <>
            {review.warnings.map(warning => <Alert key={warning} isInline variant="warning" title={warning} />)}
            <h3>What to check before you deploy</h3>
            <dl className={styles.facts}>
              {[...attention, ...info].map(fact => (
                <div key={fact.id} className={styles.fact}>
                  <dt>{fact.label}</dt>
                  <dd>
                    {fact.value}
                    {fact.explanation && <span className={styles.explain}>{fact.explanation}</span>}
                  </dd>
                </div>
              ))}
            </dl>
            <h3>What was verified</h3>
            <ul className={styles.checks}>
              {review.recipes.checks.map(check => (
                <li key={check.id}>{check.id}: {check.status}. {check.detail}</li>
              ))}
            </ul>
            <h3>Changes from the recipe</h3>
            <pre className={styles.pre}>{review.recipes.changes}</pre>
            <h3>Deployment YAML</h3>
            <pre className={styles.pre}>{review.recipes.yaml}</pre>
            {!submitted && (
              <>
                <Checkbox
                  id="recipe-confirm"
                  label="I reviewed this manifest and what it assumes."
                  isChecked={confirmed}
                  isDisabled={busy}
                  onChange={(_, value) => setConfirmed(value)}
                />
                <p>
                  {`A review can be submitted for about ${Math.round(REVIEW_TTL_MS / 60_000)} minutes. `
                    + 'After that, review again so the dashboard validates a fresh copy.'}
                </p>
              </>
            )}
          </>
        )}
        {receipt && (
          <>
            <Alert
              isInline
              variant="success"
              title={`Created ${receipt.namespace}/${receipt.name}. Readiness is not yet confirmed.`}
            />
            <Button
              variant="secondary"
              isDisabled={busy}
              onClick={() => void run(async () => {
                setStatus(await request({ action: 'status', ...receipt }));
              })}
            >
              Refresh deployment status
            </Button>
            {status !== null && <pre className={styles.pre}>{JSON.stringify(status, null, 2)}</pre>}
          </>
        )}
      </ModalBody>
      <ModalFooter>
        {!submitted && (
          <Button isDisabled={incomplete} onClick={() => void reviewDeployment()}>Review deployment</Button>
        )}
        {review && !submitted && (
          <Button variant="danger" isDisabled={busy || !confirmed || !available} onClick={() => void createDeployment()}>
            Create deployment
          </Button>
        )}
        <Button variant="link" isDisabled={busy} onClick={onClose}>Close</Button>
      </ModalFooter>
    </Modal>
  );
}
