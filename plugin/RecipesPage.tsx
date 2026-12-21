import React, { useEffect, useRef, useState } from 'react';
import {
  Alert, Button, Card, CardBody, Form, FormGroup, FormSelect, FormSelectOption,
  Modal, ModalBody, ModalFooter, ModalHeader, Spinner, Stack, StackItem,
  TextArea, TextInput, Title,
} from '@patternfly/react-core';
import RecipeCard from './RecipeCard';
import { connectRecipes, type RecipeClient, type Review, type Selection } from './src/recipes';
import type { RecipeResult } from './src/recipe-types';
import { sizingHref } from './src/sizing-intent';
import { consolePath } from './src/tools';

function message(error: unknown) {
  return error instanceof Error ? error.message : 'Unable to complete this request.';
}

export default function RecipesPage() {
  const [client, setClient] = useState<RecipeClient>();
  const [failure, setFailure] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    let active: RecipeClient | undefined;
    connectRecipes(controller.signal).then(value => {
      if (controller.signal.aborted) return value.dispose();
      active = value;
      setClient(value);
    }, error => { if (!controller.signal.aborted) setFailure(message(error)); });
    return () => { controller.abort(); active?.dispose(); };
  }, []);
  return (
    <main style={{ padding: 'var(--pf-t--global--spacer--lg)', maxWidth: 1280, margin: '0 auto', width: '100%' }}>
      <Stack hasGutter>
        <Title headingLevel="h1">Recipes</Title>
        {failure ? <Alert isInline variant="warning" title={failure} /> :
          client ? <Browser client={client} /> : <Spinner aria-label="Loading recipes" />}
      </Stack>
    </main>
  );
}

function Browser({ client }: { client: RecipeClient }) {
  const { options } = client;
  const [selection, setSelection] = useState<Selection>({
    model: '', nodeType: options.classes.length === 1 ? options.classes[0].name : '',
    project: options.project ?? '', placement: '', revision: options.revision,
  });
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [rows, setRows] = useState<RecipeResult[]>();
  const [review, setReview] = useState<Review>();
  const [created, setCreated] = useState('');
  const locked = useRef(false);
  const results = useRef<HTMLDivElement>(null);
  function update(change: Partial<Selection>) {
    setSelection(value => ({ ...value, ...change }));
    setRows(undefined);
    setError('');
    setCreated('');
    setReview(undefined);
    client.dispose();
  }
  async function perform(label: string, action: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(label);
    setError('');
    try { await action(); }
    catch (e) { setError(message(e)); }
    finally { locked.current = false; setBusy(''); }
  }
  const disabled = !!busy;
  const recommended = rows?.filter(r => r.suggested) ?? [];
  const other = rows?.filter(r => !r.suggested) ?? [];
  const card = (recipe: RecipeResult) => (
    <RecipeCard key={recipe.entryId} recipe={recipe} busy={disabled || !!created}
      customize={sizingHref(recipe.checkpoint)}
      onReview={() => void perform('Checking live hardware and deployment permission', async () => {
        setReview(await client.review(selection, recipe.entryId));
      })} />
  );
  const cancel = () => { if (!locked.current) { client.dispose(); setReview(undefined); } };
  return (
    <>
      <Card><CardBody>
        <Form onSubmit={event => {
          event.preventDefault();
          void perform('Matching recipes', async () => {
            setRows(undefined);
            setCreated('');
            setRows(await client.match(selection, AbortSignal.timeout(90000)));
            requestAnimationFrame(() => results.current?.focus());
          });
        }}>
          <div style={{ display: 'grid', gap: 16, gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))' }}>
            <FormGroup label="Model" fieldId="recipe-model" isRequired>
              <FormSelect id="recipe-model" value={selection.model} isDisabled={disabled}
                onChange={(_, model) => update({ model })}>
                <FormSelectOption value="" label="Select a model" isPlaceholder />
                {options.models.map(model => <FormSelectOption key={model} value={model} label={model} />)}
              </FormSelect>
            </FormGroup>
            <FormGroup label="Approved hardware" fieldId="recipe-hardware" isRequired>
              <FormSelect id="recipe-hardware" value={selection.nodeType} isDisabled={disabled}
                onChange={(_, nodeType) => update({ nodeType })}>
                <FormSelectOption value="" label="Select a hardware class" isPlaceholder />
                {options.classes.map(c => <FormSelectOption key={c.name} value={c.name}
                  label={`${c.name} · ${c.nodes} nodes × ${c.gpus} ${c.product}`} />)}
              </FormSelect>
            </FormGroup>
            <FormGroup label="Target project" fieldId="recipe-project">
              <TextInput id="recipe-project" value={selection.project} isDisabled={disabled || !!options.project}
                placeholder="Optional for offline matching"
                onChange={(_, project) => update({ project })} />
            </FormGroup>
          </div>
          <details>
            <summary>Placement constraints</summary>
            <p>Captured labels: {options.labels.join(', ')}</p>
            <TextArea aria-label="Placement YAML" rows={6} value={selection.placement} isDisabled={disabled}
              placeholder={'nodeSelector:\n  topology.kubernetes.io/zone: zone-a\n# Also: roleSelectors, requiredAffinity, roleAffinities'}
              onChange={(_, placement) => update({ placement })} />
          </details>
          <p>Hardware snapshot: {new Date(options.capturedAt).toLocaleString()} · RHOAI {options.platform ?? 'unknown'} · Capacity, not current availability</p>
          {!options.liveReview && <Alert isInline variant="info" title="Offline matching only. Live deployment review is not configured." />}
          {!options.classes.length && <Alert isInline variant="warning" title="No approved hardware classes in this snapshot." />}
          <StackItem>
            <Button type="submit" isDisabled={disabled || !selection.nodeType || !selection.model}>Find recipes</Button>
            {' '}<Button variant="link" component="a" href={consolePath('/recommend')}>Size another model</Button>
          </StackItem>
        </Form>
      </CardBody></Card>
      {busy && <div role="status"><Spinner size="md" aria-label={busy} /> {busy}…</div>}
      {error && <Alert isInline variant="danger" title={error} />}
      {created && <Alert isInline variant="success" title={`Created ${created}. Check readiness in the OpenShift AI dashboard.`} />}
      {rows && (
        <div ref={results} tabIndex={-1}>
          <Stack hasGutter>
            <Title headingLevel="h2">Recommended recipes ({recommended.length})</Title>
            {!recommended.length && <Alert isInline variant="info" title="No compatible recipe for this selection. Review the reasons below or customize sizing." />}
            {recommended.map(card)}
            {!!other.length && <Title headingLevel="h2">Other recipes ({other.length})</Title>}
            {other.map(card)}
          </Stack>
        </div>
      )}
      {review && (
        <Modal isOpen onClose={cancel} aria-labelledby="recipe-review-title" variant="large">
          <ModalHeader title="Review deployment" labelId="recipe-review-title" />
          <ModalBody>
            <Stack hasGutter>
              {review.warnings.map(w => <Alert key={w} isInline variant="warning" title={w} />)}
              <Title headingLevel="h3">Changes from the recipe</Title>
              <pre style={{ overflow: 'auto' }}>{review.changes}</pre>
              <Title headingLevel="h3">Deployment YAML</Title>
              <pre style={{ overflow: 'auto' }}>{review.yaml}</pre>
            </Stack>
          </ModalBody>
          <ModalFooter>
            <Button isDisabled={disabled} isLoading={disabled} onClick={() => void perform('Submitting deployment', async () => {
              try {
                const receipt = await client.submit(selection, review);
                setCreated(`${receipt.namespace}/${receipt.name}`);
              } finally { setReview(undefined); client.dispose(); }
            })}>Deploy to {selection.project}</Button>
            <Button variant="link" isDisabled={disabled} onClick={cancel}>Cancel</Button>
          </ModalFooter>
        </Modal>
      )}
    </>
  );
}
