import React, { useEffect, useRef, useState } from 'react';
import {
  Alert, Button, Card, CardBody, Form, FormGroup, FormSelect, FormSelectOption,
  Modal, ModalBody, ModalFooter, ModalHeader, SearchInput, Spinner, Stack, StackItem,
  TextArea, TextInput, Title,
} from '@patternfly/react-core';
import RecipeCard from './RecipeCard';
import DeploymentSettings, { type Draft } from './DeploymentSettings';
import ModelGallery, { ModelHeading } from './ModelGallery';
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
        <div>
          <Title headingLevel="h1">Recipes</Title>
          <p>Choose a model to see benchmark results and matching recipes from Inference Playbooks.</p>
        </div>
        {failure ? <Alert isInline variant="warning" title={failure} /> :
          client ? <Browser client={client} /> : <Spinner aria-label="Loading recipes" />}
      </Stack>
    </main>
  );
}

function Browser({ client }: { client: RecipeClient }) {
  const { options } = client;
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<Selection>({
    model: '', nodeType: options.classes.length === 1 ? options.classes[0].name : '',
    project: options.project ?? '', placement: '', revision: options.revision,
  });
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [rows, setRows] = useState<RecipeResult[]>();
  const [review, setReview] = useState<Review>();
  const [draft, setDraft] = useState<Draft>();
  const projects = options.projects.length ? options.projects : options.project ? [options.project] : [];
  const [created, setCreated] = useState<{ namespace: string; name: string }>();
  const locked = useRef(false);
  const results = useRef<HTMLDivElement>(null);
  function update(change: Partial<Selection>) {
    setSelection(value => ({ ...value, ...change }));
    setRows(undefined);
    setError('');
    setCreated(undefined);
    setReview(undefined);
    setDraft(undefined);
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
  const models = options.models.map(id => options.cards.find(card => card.id === id) ?? {
    id, name: id, family: id, hub: null, recipes: null, runs: null, hardware: [], precision: [],
  });
  const term = query.trim().toLowerCase();
  const matches = models.filter(m => [m.id, m.name, m.hub, m.family]
    .some(tag => tag?.toLowerCase().includes(term)));
  const selected = models.find(m => m.id === selection.model);
  const target = selected ?? (matches.length === 1 ? matches[0] : matches.find(m =>
    [m.id, m.name, m.hub].some(tag => tag?.toLowerCase() === term)));
  function search(value: string) {
    setQuery(value);
    update({ model: '' });
  }
  function find(model: string) {
    if (locked.current) return;
    setQuery(models.find(m => m.id === model)?.name ?? model);
    update({ model });
    if (!selection.nodeType || !model) return;
    void perform('Matching recipes', async () => {
      setRows(await client.match({ ...selection, model }, AbortSignal.timeout(90000)));
      requestAnimationFrame(() => results.current?.focus());
    });
  }
  const recommended = rows?.filter(r => r.suggested) ?? [];
  const other = rows?.filter(r => !r.suggested) ?? [];
  const card = (recipe: RecipeResult) => (
    <RecipeCard key={recipe.entryId} recipe={recipe} busy={disabled || !!created}
      customize={sizingHref(recipe.checkpoint)}
      onReview={() => {
        setError('');
        if (recipe.defaults) setDraft({ entryId: recipe.entryId, project: selection.project, edits: recipe.defaults });
        else setError('Reload Recipes to get deployment settings.');
      }} />
  );
  const cancel = () => {
    if (locked.current) return;
    client.dispose();
    setReview(undefined);
    setDraft(undefined);
    setError('');
  };
  return (
    <>
      <Card isCompact><CardBody>
        <Form onSubmit={event => {
          event.preventDefault();
          if (target && selection.nodeType) find(target.id);
        }}>
          <div style={{ display: 'grid', gap: 16, gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))' }}>
            <FormGroup label="Model" fieldId="recipe-model">
              <SearchInput searchInputId="recipe-model" aria-label="Search models" placeholder="Search by model name or tag"
                resetButtonLabel="Clear model search"
                value={query} isDisabled={disabled} onChange={(_, value) => search(value)}
                onClear={() => search('')} onSearch={() => {
                  if (target && selection.nodeType) find(target.id);
                }} />
            </FormGroup>
            <FormGroup label="Approved hardware" fieldId="recipe-hardware" isRequired>
              <FormSelect id="recipe-hardware" value={selection.nodeType} isDisabled={disabled}
                onChange={(_, nodeType) => update({ nodeType })}>
                <FormSelectOption value="" label="Select a hardware class" isPlaceholder />
                {options.classes.map(c => <FormSelectOption key={c.name} value={c.name}
                  label={`${c.nodes} ${c.nodes === 1 ? 'node' : 'nodes'} × ${c.gpus} ${c.product.replace(/^NVIDIA-/, '')} GPUs${options.classes.length > 1 ? ` · ${c.name}` : ''}`} />)}
              </FormSelect>
            </FormGroup>
            <FormGroup label="Target project" fieldId="recipe-project">
              {projects.length ? <FormSelect id="recipe-project" value={selection.project} isDisabled={disabled}
                onChange={(_, project) => update({ project })}>
                {projects.map(p => <FormSelectOption key={p} value={p} label={p} />)}
              </FormSelect> :
              <TextInput id="recipe-project" value={selection.project} isDisabled={disabled}
                placeholder="Optional for offline matching"
                onChange={(_, project) => update({ project })} />}
            </FormGroup>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'center' }}>
            {target && <Button type="submit" isDisabled={disabled || !selection.nodeType}>Find recipes</Button>}
            <Button variant="link" isInline component="a" href={consolePath('/recommend')}>Size another model</Button>
            <Button variant="link" isInline component="a" href={consolePath('/settings')}>Recipe settings</Button>
            <details style={{ flex: '1 1 260px' }}>
            <summary style={{ cursor: 'pointer' }}>Placement constraints{selection.placement.trim() && ' · Custom'}</summary>
            <p>{selection.nodeType} · RHOAI {options.platform ?? 'unknown'} · Updated {new Date(options.capturedAt).toLocaleString()}</p>
            <p>Captured labels: {options.labels.join(', ')}</p>
            <TextArea aria-label="Placement YAML" rows={6} value={selection.placement} isDisabled={disabled}
              placeholder={'nodeSelector:\n  topology.kubernetes.io/zone: zone-a\n# Also: roleSelectors, requiredAffinity, roleAffinities'}
              onChange={(_, placement) => update({ placement })} />
            </details>
          </div>
          {!options.liveReview && <Alert isInline variant="info" title="Offline matching only. Live deployment review is not configured." />}
          {!options.classes.length && <Alert isInline variant="warning" title="No approved hardware classes in this snapshot." />}
        </Form>
      </CardBody></Card>
      {busy && <div role="status"><Spinner size="md" aria-label={busy} /> {busy}…</div>}
      {error && !draft && <Alert isInline variant="danger" title={error} />}
      {created && (
        <Alert isInline variant="success" title={`Created ${created.namespace}/${created.name}.`}>
          <a href={`/ai-hub/models/deployments/internal/${encodeURIComponent(created.namespace)}`}>
            Check readiness in OpenShift AI
          </a>
        </Alert>
      )}
      {!rows && !busy && (
        <StackItem>
          <Title headingLevel="h2" aria-live="polite" style={{ marginBottom: 16 }}>Models ({matches.length})</Title>
          {matches.length ? <ModelGallery cards={matches} disabled={!selection.nodeType} select={find} />
            : <p>{term ? `No models match “${query.trim()}”.` : options.platform
              ? `No recipes match RHOAI ${options.platform}. Check recipe settings.`
              : 'The hardware snapshot has no verified RHOAI version.'}</p>}
        </StackItem>
      )}
      {rows && (
        <div ref={results} tabIndex={-1}>
          <Stack hasGutter>
            <StackItem><Button variant="link" isInline isDisabled={disabled} onClick={() => search('')}>← All models</Button></StackItem>
            {selected && <ModelHeading model={selected} />}
            <Title headingLevel="h2">Recommended recipes ({recommended.length})</Title>
            {!recommended.length && <Alert isInline variant="info" title="No compatible recipe for this selection. Review the reasons below or customize sizing." />}
            {recommended.map(card)}
            {!!other.length && <Title headingLevel="h2">Other recipes ({other.length})</Title>}
            {other.map(card)}
          </Stack>
        </div>
      )}
      {draft && !review && <DeploymentSettings draft={draft} projects={projects} disabled={disabled}
        error={error} change={setDraft} cancel={cancel}
        review={() => void perform('Checking deployment', async () => {
          setReview(await client.review({ ...selection, project: draft.project }, draft.entryId, draft.edits));
        })} />}
      {review && draft && (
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
                const receipt = await client.submit({ ...selection, project: draft.project }, review);
                setCreated(receipt);
                setDraft(undefined);
              } finally { setReview(undefined); client.dispose(); }
            })}>Deploy to {draft.project}</Button>
            <Button variant="secondary" isDisabled={disabled} onClick={() => {
              client.dispose();
              setReview(undefined);
            }}>Edit settings</Button>
            <Button variant="link" isDisabled={disabled} onClick={cancel}>Cancel</Button>
          </ModalFooter>
        </Modal>
      )}
    </>
  );
}
