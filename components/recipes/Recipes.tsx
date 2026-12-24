'use client';

import * as React from 'react';
import {
  Accordion, AccordionContent, AccordionItem, AccordionToggle,
  Alert, AlertActionLink, Button, Card, CardBody, Form, FormGroup, FormSelect, FormSelectOption, SearchInput,
  Spinner, TextArea,
} from '@patternfly/react-core';
import { z } from 'zod';

import { CopyLinkButton } from '@/components/help/CopyLinkButton';
import { PageActions } from '@/components/layout/PageActions';
import { FieldHelp } from '@/components/ui/FieldHelp';
import { WarningPanel } from '@/components/ui/WarningPanel';
import { useEmbed } from '@/contexts/EmbedContext';
import { useSettings } from '@/contexts/SettingsContext';
import { useCapabilityProbe } from '@/lib/hooks/useCapabilities';
import { recipesLink } from '@/lib/deep-links/pages';
import { defineAccessors } from '@/lib/deep-links/shared-view';
import { useSharedView } from '@/lib/deep-links/useSharedView';
import { RecipesRequestError } from '@/lib/embed/bridge';
import {
  bareCard, classLabel, searchModels, searchTarget,
} from '@/lib/recipes/format';
import type { DeploymentOperation } from '@/shared/embed-protocol/protocol';
import {
  recipeMatchSchema, recipeOptionsSchema, type Recipe, type RecipeOptions, type RecipeSelection,
  type RecipesOperation,
} from '@/shared/embed-protocol/recipes';

import { sizingHref } from '@/lib/recipes/sizing-link';

import { CatalogBrowser } from './CatalogBrowser';
import { ModelGallery, ModelHeading, type ModelCard } from './ModelGallery';
import { RecipeCard } from './RecipeCard';
import { RecipeDeployDialog } from './RecipeDeployDialog';
import styles from './Recipes.module.css';

/** How long to wait for the console to say it has recipes before saying it does not. */
const OFFER_GRACE_MS = 8_000;

const message = (error: unknown) => (error instanceof Error ? error.message : 'The request failed.');

/** Hold the "not available" verdict back until the console has had time to offer. */
function useWaitedLong(started: boolean): boolean {
  const [waited, setWaited] = React.useState(false);
  React.useEffect(() => {
    if (!started) return;
    const timer = setTimeout(() => setWaited(true), OFFER_GRACE_MS);
    return () => clearTimeout(timer);
  }, [started]);
  return waited;
}

export default function Recipes() {
  const { recipes: offer, answered, framed } = useEmbed();
  const { capabilities, settled } = useCapabilityProbe();
  // A framed page gives its console time to offer matching before it settles for
  // the catalog. A page that is not framed has no console to wait for.
  const waited = useWaitedLong(answered && framed && offer === null);
  const decided = answered && settled && (!framed || waited);
  const browsing = !offer && decided && capabilities.recipes.available;
  // A console that stops answering withdraws the offer, and a dialog that has
  // already attempted a submission is the only place that says to look for a
  // deployment before creating another. So the page that holds it stays mounted,
  // out of sight, until the dialog is closed; it cannot start anything new.
  const [dialogOpen, setDialogOpen] = React.useState(false);

  // The catalog view's filters, lifted here so the shared view beside the title
  // and the browser below always describe the same state.
  const [model, setModel] = React.useState('');
  const [gpu, setGpu] = React.useState('');
  const [platform, setPlatform] = React.useState('');
  const shared = useSharedView(recipesLink, {
    fields: defineAccessors(recipesLink, {
      model: { read: () => model || undefined, write: value => setModel(value) },
      gpu: { read: () => gpu || undefined, write: value => setGpu(value) },
      platform: { read: () => platform || undefined, write: value => setPlatform(value) },
    }),
    // The link describes the catalog view; the cluster-matching view sends
    // nothing a link could carry, so it is never ready to apply one.
    ready: browsing,
    // A link states every filter it means to narrow by; one it leaves out is
    // "no filter", the same meaning the builder gives an empty value, so a
    // link copied after clearing a filter round-trips.
    absent: { model: '', gpu: '', platform: '' },
  });

  return (
    <div
      className={styles.pageShell}
      style={{ '--page-actions-inset-x': '32px', '--page-actions-inset-y': '24px' } as React.CSSProperties}
    >
      {browsing && (
        <PageActions>
          <CopyLinkButton getUrl={shared.build} />
        </PageActions>
      )}
      <div className={styles.page}>
        <div>
          <h1 className="gc-page-title">Recipes</h1>
          <p className={styles.subtitle}>
            {browsing
              ? 'Choose a model to see the recipes published for it, with the benchmark results behind them.'
              : "Choose a model to see benchmark results and the recipes that match your cluster's approved hardware."}
          </p>
        </div>
        {browsing && shared.warnings.length > 0 && <WarningPanel warnings={shared.warnings} />}
        {browsing && (
          <CatalogBrowser
            model={model}
            gpu={gpu}
            platform={platform}
            onModelChange={setModel}
            onGpuChange={setGpu}
            onPlatformChange={setPlatform}
          />
        )}
        {!offer && !browsing && (decided ? (
          <Alert isInline variant="info" title="Recipes are not available here">
            {framed
              ? 'This page matches published recipes to the hardware your cluster administrator has approved. It needs the '
                + 'recipes service installed beside the dashboard plugin, and access to it for your account. Ask your '
                + 'administrator, or see the recipes section of the documentation.'
              : capabilities.recipes.reason
                ?? 'This deployment has no recipes service, so there is nothing to browse. See the recipes section of the documentation.'}
          </Alert>
        ) : (
          <div className={styles.status} role="status">
            <Spinner size="md" aria-label="Looking for the recipes service" /> Looking for the recipes service…
          </div>
        ))}
        {(offer || dialogOpen) && (
          <div data-recipes-page style={{ display: offer ? 'contents' : 'none' }}>
            <Browser onDialog={setDialogOpen} />
          </div>
        )}
      </div>
    </div>
  );
}

function Browser({ onDialog }: { onDialog: (open: boolean) => void }) {
  const embed = useEmbed();
  const { recipes: offer, canDeploy } = embed;
  // The console is probed every 15 seconds and each answer replaces the context
  // value. The page must not reload what it shows each time, so it reaches the
  // channel through a function whose identity never changes and which always
  // uses the latest session.
  const latest = React.useRef(embed);
  latest.current = embed;
  const requestRecipes = React.useCallback((operation: RecipesOperation) => latest.current.requestRecipes(operation), []);
  const request = React.useCallback((operation: DeploymentOperation) => latest.current.request(operation), []);
  const { recipesIncludeOlder, recipesIncludeNewer } = useSettings();
  const include = React.useMemo(
    () => [...(recipesIncludeOlder ? ['older' as const] : []), ...(recipesIncludeNewer ? ['newer' as const] : [])],
    [recipesIncludeOlder, recipesIncludeNewer],
  );

  const [options, setOptions] = React.useState<RecipeOptions | null>(null);
  const [loadError, setLoadError] = React.useState('');
  const [permitted, setPermitted] = React.useState<string[]>([]);
  // Not knowing yet and being told there are none are different answers to the reader.
  const [projectsRead, setProjectsRead] = React.useState<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  const [query, setQuery] = React.useState('');
  const [nodeType, setNodeType] = React.useState('');
  const [project, setProject] = React.useState('');
  const [placement, setPlacement] = React.useState('');
  const [placementOpen, setPlacementOpen] = React.useState(false);
  const [model, setModel] = React.useState('');
  const [rows, setRows] = React.useState<Recipe[] | null>(null);
  // The project the rows were matched for. A match without one marks nothing
  // deployable, so rows are only shown for the project the page shows.
  const [rowsFor, setRowsFor] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState('');
  const [error, setError] = React.useState('');
  const [stale, setStale] = React.useState(false);
  const [deploying, setDeploying] = React.useState<Recipe | null>(null);
  React.useEffect(() => {
    onDialog(deploying !== null);
    return () => onDialog(false);
  }, [deploying, onDialog]);
  const results = React.useRef<HTMLDivElement>(null);
  const locked = React.useRef(false);

  const liveReview = offer?.liveReview.available === true;
  const includeKey = include.join(',');

  const loadOptions = React.useCallback(async (signal?: AbortSignal) => {
    setLoadError('');
    try {
      const loaded = recipeOptionsSchema.parse(await requestRecipes({ action: 'options', include }));
      if (signal?.aborted) return;
      setOptions(loaded);
      setStale(false);
      setNodeType(current => (loaded.classes.some(c => c.name === current)
        ? current
        : loaded.classes.length === 1 ? loaded.classes[0].name : ''));
    } catch (caught) {
      if (!signal?.aborted) setLoadError(message(caught));
    }
    // `include` is read through `includeKey`, so the callback changes with its content only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [includeKey]);

  React.useEffect(() => {
    const controller = new AbortController();
    setRows(null);
    void loadOptions(controller.signal);
    return () => controller.abort();
  }, [loadOptions]);

  // The projects this user may create in. Deploying needs both that and a service
  // that reviews against a live inventory; without either there is no control.
  React.useEffect(() => {
    if (!liveReview || !canDeploy) { setPermitted([]); setProjectsRead('idle'); return; }
    let active = true;
    setProjectsRead('loading');
    request({ action: 'projects' }).then(
      result => {
        if (!active) return;
        try {
          setPermitted(z.object({ projects: z.array(z.string()) }).parse(result).projects);
          setProjectsRead('ready');
        } catch { setPermitted([]); setProjectsRead('failed'); }
      },
      () => { if (active) { setPermitted([]); setProjectsRead('failed'); } },
    );
    return () => { active = false; };
  }, [liveReview, canDeploy, request]);

  const deployProjects = React.useMemo(
    () => (options?.projects ?? []).filter(name => permitted.includes(name)),
    [options, permitted],
  );
  React.useEffect(() => {
    setProject(current => (deployProjects.includes(current) ? current : (deployProjects[0] ?? '')));
  }, [deployProjects]);

  const cards: ModelCard[] = React.useMemo(
    () => (options?.models ?? []).map(id => options?.cards.find(card => card.id === id) ?? bareCard(id)),
    [options],
  );
  const matches = searchModels(cards, query);
  const selected = cards.find(card => card.id === model);
  const target = selected ?? searchTarget(cards, query);

  function selectionFor(id: string): RecipeSelection {
    return { model: id, project, nodeType, placement, revision: options!.revision };
  }

  async function perform(label: string, action: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(label);
    setError('');
    try { await action(); }
    catch (caught) {
      if (caught instanceof RecipesRequestError && caught.code === 'snapshot_changed') setStale(true);
      setError(message(caught));
    } finally { locked.current = false; setBusy(''); }
  }

  function reset(change: () => void, keepDialog = false) {
    change();
    setRows(null);
    setRowsFor(null);
    setError('');
    if (!keepDialog) setDeploying(null);
  }

  // The project list can arrive after a match was asked for, or while one is in
  // flight. Rows from a match for another project are never left on screen: ask
  // again for the project the page now shows, so the rows and Deploy agree.
  React.useEffect(() => {
    if (offer && rows && rowsFor !== null && rowsFor !== project && model && !busy && !locked.current) find(model, true);
    // `find` is recreated every render and reads the state this effect lists.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offer, rows, rowsFor, project, model, busy]);

  // `again` is the page asking for the same model for a different project, which
  // is not the reader starting over, so an open dialog is left alone.
  function find(id: string, again = false) {
    if (locked.current || !options || !nodeType) return;
    setQuery(cards.find(card => card.id === id)?.name ?? id);
    reset(() => setModel(id), again);
    void perform('Matching recipes', async () => {
      const selection = selectionFor(id);
      setRows(recipeMatchSchema.parse(await requestRecipes({ action: 'match', selection, include })));
      setRowsFor(selection.project);
      requestAnimationFrame(() => results.current?.focus());
    });
  }

  if (loadError) {
    return (
      <Alert isInline variant="danger" title="Could not load recipes">
        {loadError}{' '}
        <Button variant="link" isInline onClick={() => void loadOptions()}>Try again</Button>
      </Alert>
    );
  }
  if (!options) {
    return <div className={styles.status} role="status"><Spinner size="md" aria-label="Loading recipes" /> Loading recipes…</div>;
  }

  const recommended = rows?.filter(row => row.suggested) ?? [];
  const other = rows?.filter(row => !row.suggested) ?? [];
  const canStartDeploy = liveReview && deployProjects.length > 0;
  const card = (recipe: Recipe) => (
    <RecipeCard
      key={recipe.entryId}
      recipe={recipe}
      busy={!!busy}
      customizeHref={sizingHref(recipe.checkpoint)}
      onDeploy={canStartDeploy ? () => setDeploying(recipe) : undefined}
    />
  );

  return (
    <>
      <Card isCompact>
        <CardBody>
          <Form onSubmit={event => { event.preventDefault(); if (target && nodeType) find(target.id); }}>
            <div className={styles.controls}>
              <FormGroup label="Model" fieldId="recipe-model-search">
                <SearchInput
                  id="recipe-model-search"
                  aria-label="Search models"
                  placeholder="Search by model name or tag"
                  resetButtonLabel="Clear model search"
                  value={query}
                  isDisabled={!!busy}
                  onChange={(_, value) => { setQuery(value); reset(() => setModel('')); }}
                  onClear={() => { setQuery(''); reset(() => setModel('')); }}
                  onSearch={() => { if (target && nodeType) find(target.id); }}
                />
              </FormGroup>
              <FormGroup
                label="Approved hardware"
                fieldId="recipe-hardware"
                isRequired
                labelHelp={(
                  <FieldHelp
                    label="Approved hardware"
                    body="A class of nodes your administrator approved for deployments. Recipes are matched to the class you choose, never to hardware that was not approved."
                  />
                )}
              >
                <FormSelect
                  id="recipe-hardware"
                  value={nodeType}
                  isDisabled={!!busy}
                  onChange={(_, value) => reset(() => setNodeType(value))}
                >
                  <FormSelectOption value="" label="Select a hardware class" isPlaceholder />
                  {options.classes.map(c => (
                    <FormSelectOption key={c.name} value={c.name} label={classLabel(c, options.classes.length > 1)} />
                  ))}
                </FormSelect>
              </FormGroup>
              {canStartDeploy && (
                <FormGroup label="Target project" fieldId="recipe-target-project">
                  <FormSelect
                    id="recipe-target-project"
                    value={project}
                    isDisabled={!!busy}
                    onChange={(_, value) => reset(() => setProject(value))}
                  >
                    {deployProjects.map(name => <FormSelectOption key={name} value={name} label={name} />)}
                  </FormSelect>
                </FormGroup>
              )}
            </div>
            <div className={styles.actions}>
              {target && <Button type="submit" isDisabled={!!busy || !nodeType}>Find recipes</Button>}
              <Link href="/recommend" label="Size another model" />
              <div className={styles.placement}>
                <Accordion>
                  <AccordionItem isExpanded={placementOpen}>
                    <AccordionToggle
                      id="recipe-placement-toggle"
                      onClick={() => setPlacementOpen(!placementOpen)}
                    >
                      Placement constraints{placement.trim() && ' · Custom'}
                    </AccordionToggle>
                    <AccordionContent aria-labelledby="recipe-placement-toggle">
                      <p>{nodeType || 'No hardware class selected'} · platform {options.platform ?? 'unknown'} · hardware
                        captured {new Date(options.capturedAt).toLocaleString()}</p>
                      <p>Labels in the approved hardware export: {options.labels.join(', ') || 'none'}</p>
                      <TextArea
                        aria-label="Placement YAML"
                        rows={6}
                        value={placement}
                        isDisabled={!!busy}
                        placeholder={'nodeSelector:\n  topology.kubernetes.io/zone: zone-a\n# Also: roleSelectors, requiredAffinity, roleAffinities'}
                        onChange={(_, value) => reset(() => setPlacement(value))}
                      />
                    </AccordionContent>
                  </AccordionItem>
                </Accordion>
              </div>
            </div>
          </Form>
        </CardBody>
      </Card>

      {!liveReview && (
        <Alert isInline variant="info" title="You can browse and download here, but not deploy">
          {offer?.liveReview.reason ?? 'Live review of a deployment is not configured.'}
        </Alert>
      )}
      {liveReview && !canDeploy && (
        <Alert isInline variant="info" title="This console does not offer deployment to this page">
          Recipes are listed and their manifests can be downloaded, but deploying is done through the dashboard, and
          it has not offered that here.
        </Alert>
      )}
      {liveReview && canDeploy && projectsRead === 'loading' && (
        <div className={styles.status} role="status">
          <Spinner size="md" aria-label="Checking your projects" /> Checking which projects you can deploy to…
        </div>
      )}
      {liveReview && canDeploy && projectsRead === 'failed' && (
        <Alert isInline variant="warning" title="Could not read which projects you can deploy to">
          Recipes are listed and their manifests can be downloaded, but deploying needs that list. Reload the page to
          try again.
        </Alert>
      )}
      {liveReview && canDeploy && projectsRead === 'ready' && permitted.length === 0 && (
        <Alert isInline variant="info" title="Your account cannot create deployments in any project">
          Recipes are listed and their manifests can be downloaded, but none can be deployed from this account.
        </Alert>
      )}
      {liveReview && canDeploy && projectsRead === 'ready' && permitted.length > 0 && deployProjects.length === 0 && (
        <Alert isInline variant="info" title="No project this service covers lets you create deployments">
          Recipes are listed, and their manifests can be downloaded, but none can be deployed from this account.
        </Alert>
      )}
      {options.classes.length === 0 && (
        <Alert isInline variant="warning" title="No approved hardware classes in this export." />
      )}
      {busy && <div className={styles.status} role="status"><Spinner size="md" aria-label={busy} /> {busy}…</div>}
      {stale && (
        <Alert
          isInline
          variant="warning"
          title="The approved hardware or the recipes changed"
          actionLinks={<AlertActionLink onClick={() => { reset(() => setModel('')); void loadOptions(); }}>Reload</AlertActionLink>}
        >
          What you were looking at is out of date. Reload and choose again.
        </Alert>
      )}
      {error && !stale && !deploying && <Alert isInline variant="danger" title={error} />}

      {!rows && !busy && (
        <section aria-labelledby="models-heading">
          <h2 id="models-heading" className={styles.sectionTitle} aria-live="polite">Models ({matches.length})</h2>
          {matches.length > 0 ? (
            <ModelGallery cards={matches} disabled={!nodeType} onSelect={find} />
          ) : (
            <p>{query.trim()
              ? `No models match “${query.trim()}”.`
              : options.platform
                ? `No recipes match release ${options.platform}. You can include other releases in Settings.`
                : 'The approved hardware export reports no platform release.'}
            </p>
          )}
        </section>
      )}

      {rows && (
        <div ref={results} tabIndex={-1} className={styles.recipe}>
          <div>
            <Button variant="link" isInline isDisabled={!!busy} onClick={() => { setQuery(''); reset(() => setModel('')); }}>
              ← All models
            </Button>
          </div>
          {selected && <ModelHeading model={selected} />}
          <h2 className={styles.sectionTitle}>Recommended recipes ({recommended.length})</h2>
          {recommended.length === 0 && (
            <Alert
              isInline
              variant="info"
              title="No compatible recipe for this selection. Read the reasons below, or customize sizing."
            />
          )}
          {recommended.map(card)}
          {other.length > 0 && <h2 className={styles.sectionTitle}>Other recipes ({other.length})</h2>}
          {other.map(card)}
        </div>
      )}

      {deploying && (
        <RecipeDeployDialog
          recipe={deploying}
          selection={selectionFor(model)}
          projects={deployProjects}
          onClose={() => setDeploying(null)}
        />
      )}
    </>
  );
}

/** A plain link in a row of actions. */
function Link({ href, label }: { href: string; label: string }) {
  return <Button variant="link" isInline component="a" href={href}>{label}</Button>;
}
