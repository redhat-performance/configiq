'use client';

import * as React from 'react';
import {
  Alert, Button, Card, CardBody, Form, FormGroup, FormSelect, FormSelectOption, SearchInput, Spinner,
} from '@patternfly/react-core';

import { FieldHelp } from '@/components/ui/FieldHelp';
import { CatalogError, fetchCatalog, type CatalogBrowse } from '@/lib/recipes/catalog';
import { searchModels, searchTarget } from '@/lib/recipes/format';
import { sizingHref } from '@/lib/recipes/sizing-link';

import { CatalogRecipeCard } from './CatalogRecipeCard';
import { ModelGallery, ModelHeading } from './ModelGallery';
import styles from './Recipes.module.css';

const message = (error: unknown) => (error instanceof Error ? error.message : 'The request failed.');

/**
 * The published recipes, for a reader with no cluster to match them to.
 *
 * Narrowing by the accelerator and the platform release is all a page can honestly
 * offer here: it has no approved hardware, no project and no verdict. So there is
 * no match, no deployment and no sentence about what would run; a recipe is shown
 * as published, and its manifest is something to download.
 */
export function CatalogBrowser() {
  const [gpu, setGpu] = React.useState('');
  const [platform, setPlatform] = React.useState('');
  const [query, setQuery] = React.useState('');
  const [model, setModel] = React.useState('');
  // What was last read, and the model it was read for: recipes are never shown
  // under another model while the next answer is awaited.
  const [answered, setAnswered] = React.useState<{ for: string; data: CatalogBrowse } | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<unknown>(null);
  const [attempt, setAttempt] = React.useState(0);
  const results = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetchCatalog({ model: model || undefined, gpu: gpu || undefined, platform: platform || undefined }, controller.signal)
      .then(answer => { setAnswered({ for: model, data: answer }); setLoading(false); })
      .catch(caught => { if (!controller.signal.aborted) { setError(caught); setLoading(false); } });
    return () => controller.abort();
  }, [model, gpu, platform, attempt]);

  const data = answered?.data ?? null;
  const recipes = answered && answered.for === model && model ? answered.data.recipes : null;
  const cards = data?.cards ?? [];
  const matches = searchModels(cards, query);
  const selected = cards.find(card => card.id === model);
  const target = selected ?? searchTarget(cards, query);

  function choose(id: string) {
    setQuery(cards.find(card => card.id === id)?.name ?? id);
    setModel(id);
    requestAnimationFrame(() => results.current?.focus());
  }

  function leave() {
    setQuery('');
    setModel('');
  }

  if (error && !data) {
    return (
      <Alert isInline variant="danger" title="Could not load recipes">
        {message(error)}{' '}
        <Button variant="link" isInline onClick={() => setAttempt(count => count + 1)}>Try again</Button>
      </Alert>
    );
  }
  if (!data) {
    return <div className={styles.status} role="status"><Spinner size="md" aria-label="Loading recipes" /> Loading recipes…</div>;
  }

  return (
    <>
      <Card isCompact>
        <CardBody>
          <Form onSubmit={event => { event.preventDefault(); if (target) choose(target.id); }}>
            <div className={styles.controls}>
              <FormGroup label="Model" fieldId="recipe-model-search">
                <SearchInput
                  id="recipe-model-search"
                  aria-label="Search models"
                  placeholder="Search by model name or tag"
                  resetButtonLabel="Clear model search"
                  value={query}
                  onChange={(_, value) => { setQuery(value); setModel(''); }}
                  onClear={leave}
                  onSearch={() => { if (target) choose(target.id); }}
                />
              </FormGroup>
              <FormGroup
                label="GPU model"
                fieldId="recipe-gpu"
                labelHelp={(
                  <FieldHelp
                    label="GPU model"
                    body="The accelerator a recipe was written for. While one is chosen, recipes for other accelerators are hidden. The list is every accelerator in the catalog."
                  />
                )}
              >
                <FormSelect id="recipe-gpu" value={gpu} onChange={(_, value) => setGpu(value)}>
                  <FormSelectOption value="" label="Any" />
                  {data.gpus.map(name => <FormSelectOption key={name} value={name} label={name} />)}
                </FormSelect>
              </FormGroup>
              <FormGroup
                label="Platform release"
                fieldId="recipe-platform"
                labelHelp={(
                  <FieldHelp
                    label="Platform release"
                    body="The platform and release a recipe targets. A recipe is tested on one release and may not work on another. The list is every release in the catalog."
                  />
                )}
              >
                <FormSelect id="recipe-platform" value={platform} onChange={(_, value) => setPlatform(value)}>
                  <FormSelectOption value="" label="Any" />
                  {data.platforms.map(name => <FormSelectOption key={name} value={name} label={name} />)}
                </FormSelect>
              </FormGroup>
            </div>
          </Form>
        </CardBody>
      </Card>

      {loading && <div className={styles.status} role="status"><Spinner size="md" aria-label="Updating" /> Updating…</div>}
      {error !== null && (
        <Alert
          isInline
          variant="danger"
          title={error instanceof CatalogError && error.code === 'invalid_request'
            ? 'That model is not in the catalog.'
            : message(error)}
          actionLinks={<Button variant="link" isInline onClick={() => setAttempt(count => count + 1)}>Try again</Button>}
        />
      )}

      {!model && (
        <section aria-labelledby="models-heading">
          <h2 id="models-heading" className={styles.sectionTitle} aria-live="polite">Models ({matches.length})</h2>
          {matches.length > 0 ? (
            <ModelGallery cards={matches} disabled={false} onSelect={choose} />
          ) : (
            <p>{query.trim()
              ? `No models match “${query.trim()}”.`
              : 'No recipes match these filters. Choose Any to see more.'}
            </p>
          )}
        </section>
      )}

      {model && (
        <div ref={results} tabIndex={-1} className={styles.recipe}>
          <div>
            <Button variant="link" isInline onClick={leave}>← All models</Button>
          </div>
          {selected && <ModelHeading model={selected} />}
          {recipes ? (
            <>
              <h2 className={styles.sectionTitle}>Recipes ({recipes.length})</h2>
              {recipes.length === 0 && (
                <Alert isInline variant="info" title="No recipe for this model matches these filters. Choose Any to see more." />
              )}
              {recipes.map(recipe => (
                <CatalogRecipeCard key={recipe.entryId} recipe={recipe} customizeHref={sizingHref(recipe.checkpoint)} />
              ))}
            </>
          ) : (
            !loading && !error && <p>No recipes were returned for this model.</p>
          )}
        </div>
      )}
    </>
  );
}
