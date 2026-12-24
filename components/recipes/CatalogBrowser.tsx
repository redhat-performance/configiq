'use client';

import * as React from 'react';
import {
  Alert, Button, Card, CardBody, MenuToggle, Select, SelectList, SelectOption, Spinner,
} from '@patternfly/react-core';

import { ComboBox, type ComboBoxItem } from '@/components/ModelComboBox/ModelComboBox';
import { FieldHelp } from '@/components/ui/FieldHelp';
import { GpuSystemInput } from '@/components/ui/GpuSystemInput';
import { useCatalog, type GpuOption } from '@/lib/hooks/useCatalog';
import { CatalogError, fetchCatalog, type CatalogBrowse } from '@/lib/recipes/catalog';
import { platformLabel } from '@/lib/recipes/format';
import { sizingHref } from '@/lib/recipes/sizing-link';
import { findCatalogGpu } from '@/lib/validation/gpu-catalog';

import { CatalogRecipeCard } from './CatalogRecipeCard';
import { ModelGallery, ModelHeading, type ModelCard } from './ModelGallery';
import styles from './Recipes.module.css';

const message = (error: unknown) => (error instanceof Error ? error.message : 'The request failed.');

const NO_ACCELERATORS: readonly string[] = [];

/**
 * The published recipes, for a reader with no cluster to match them to.
 *
 * Narrowing by the accelerator and the platform release is all a page can honestly
 * offer here: it has no approved hardware, no project and no verdict. So there is
 * no match, no deployment and no sentence about what would run; a recipe is shown
 * as published, and its manifest is something to download.
 */
export function CatalogBrowser({ model, gpu, platform, onModelChange, onGpuChange, onPlatformChange }: {
  /** The model card the recipes are for, or '' for the whole catalog. */
  model: string;
  /** The accelerator model, as the catalog records it, or '' for any. */
  gpu: string;
  /** The platform release, as the catalog records it, or '' for any. */
  platform: string;
  onModelChange: (model: string) => void;
  onGpuChange: (gpu: string) => void;
  onPlatformChange: (platform: string) => void;
}) {
  // What was last read, and the exact question it answers. Recipes are shown
  // only when every filter matches: stale rows from another GPU system or
  // platform release are never left on screen while the next answer loads, or
  // after it fails.
  const [answered, setAnswered] = React.useState<{ for: string; data: CatalogBrowse } | null>(null);
  const question = JSON.stringify([model, gpu, platform]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<unknown>(null);
  const [attempt, setAttempt] = React.useState(0);
  const results = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetchCatalog({ model: model || undefined, gpu: gpu || undefined, platform: platform || undefined }, controller.signal)
      .then(answer => { setAnswered({ for: question, data: answer }); setLoading(false); })
      .catch(caught => { if (!controller.signal.aborted) { setError(caught); setLoading(false); } });
    return () => controller.abort();
  }, [model, gpu, platform, attempt, question]);

  const data = answered?.data ?? null;
  const recipes = answered && answered.for === question && model ? answered.data.recipes : null;
  const cards = data?.cards ?? [];
  const accelerators = data?.gpus ?? NO_ACCELERATORS;
  const gpuInputOptions = useGpuOptions(accelerators);
  const selected = cards.find(card => card.id === model);

  function choose(id: string) {
    onModelChange(id);
    requestAnimationFrame(() => results.current?.focus());
  }

  if (error && !data) {
    return (
      <Alert isInline variant="danger" title="Could not load recipes">
        {message(error)}{' '}
        <Button variant="link" isInline onClick={() => setAttempt(count => count + 1)}>Try again</Button>
        {/* A model the catalog refuses is the reader's only way out of this
            alert: the filters are not on screen to change, and trying again
            would ask the same question. */}
        {model && <>
          {' '}<Button variant="link" isInline onClick={() => onModelChange('')}>Clear model</Button>
        </>}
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
          <div className={styles.controls}>
            <ComboBox
              id="recipe-model"
              label="Model"
              labelHelp={(
                <FieldHelp
                  label="Model"
                  body="Models with published recipes in the catalog. Choose one to see its recipes; with none chosen, every model the catalog has a recipe for is listed below."
                />
              )}
              placeholder="Search by model name or tag"
              allLabel="All models"
              value={model}
              items={modelItems(cards)}
              onChange={value => { if (value) choose(value); else onModelChange(''); }}
            />
            <GpuSystemInput
              id="recipe-gpu"
              value={gpu}
              onChange={onGpuChange}
              gpuOptions={gpuInputOptions}
              allLabel="Any"
              emptyLabel="No accelerator in the catalog"
              labelHelp={(
                <FieldHelp
                  label="GPU system"
                  body="The accelerator a recipe was written for. While one is chosen, recipes for other accelerators are hidden. The list is every accelerator in the catalog."
                />
              )}
            />
            <PlatformSelect
              id="recipe-platform"
              value={platform}
              options={data.platforms}
              onChange={onPlatformChange}
              labelHelp={(
                <FieldHelp
                  label="Platform release"
                  body="The platform and release a recipe targets. A recipe is tested on one release and may not work on another. RHOAI is Red Hat OpenShift AI; vLLM is an open-source model serving engine. The list is every release in the catalog."
                />
              )}
            />
          </div>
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
          <h2 id="models-heading" className={styles.sectionTitle} aria-live="polite">Models ({cards.length})</h2>
          {cards.length > 0 ? (
            <ModelGallery cards={cards} disabled={false} onSelect={choose} />
          ) : (
            <p>No recipes match these filters. Choose Any to see more.</p>
          )}
        </section>
      )}

      {model && (
        <div ref={results} tabIndex={-1} className={styles.recipe}>
          <div>
            <Button variant="link" isInline onClick={() => onModelChange('')}>← All models</Button>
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

/** The catalog's model cards as combobox rows, grouped by family. */
function modelItems(cards: readonly ModelCard[]): ComboBoxItem[] {
  return cards.map(card => ({
    value: card.id,
    label: card.name,
    group: card.family || card.name,
  }));
}

/**
 * The catalog's accelerator models as GPU system options, described by the
 * systems catalog where it knows them. The option's value stays the catalog's
 * own accelerator string — the value the catalog request accepts — while its
 * label, memory and grouping come from the matched system.
 */
function useGpuOptions(accelerators: readonly string[]): GpuOption[] {
  const { gpuOptions: systems } = useCatalog();
  return React.useMemo(() => accelerators.map(name => {
    const known = findCatalogGpu(name, systems);
    return known
      ? { ...known, systemId: name }
      : {
        systemId: name,
        label: name,
        vendor: null,
        architecture: null,
        vramGb: null,
        bandwidthTbps: null,
        tflopsBf16: null,
        tdpWatts: null,
        gpusPerNode: null,
      };
  }), [accelerators, systems]);
}

/** The platform release filter: a release the catalog recorded, shown by its name. */
function PlatformSelect({ id, value, options, onChange, labelHelp }: {
  id: string;
  value: string;
  options: readonly string[];
  onChange: (platform: string) => void;
  labelHelp: React.ReactNode;
}) {
  const [open, setOpen] = React.useState(false);
  return (
    <div className={styles.field}>
      <span className={styles.labelGroup}>
        <label className={styles.fieldLabel} htmlFor={id}>Platform release</label>
        {labelHelp}
      </span>
      <Select
        id={id}
        isOpen={open}
        selected={value}
        onSelect={(_event, next) => {
          if (typeof next !== 'string') return;
          onChange(next);
          setOpen(false);
        }}
        onOpenChange={setOpen}
        toggle={ref => (
          <MenuToggle
            ref={ref}
            id={id}
            isFullWidth
            isExpanded={open}
            onClick={() => setOpen(!open)}
          >
            {value ? platformLabel(value) : 'Any'}
          </MenuToggle>
        )}
        popperProps={{ width: 'trigger', maxWidth: 'trigger' }}
      >
        <SelectList className={styles.selectList}>
          <SelectOption value="" isSelected={value === ''}>Any</SelectOption>
          {options.map(name => (
            <SelectOption key={name} value={name} isSelected={name === value}>
              {platformLabel(name)}
            </SelectOption>
          ))}
        </SelectList>
      </Select>
    </div>
  );
}
