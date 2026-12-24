'use client';

import * as React from 'react';
import Link from 'next/link';
import {
  Accordion, AccordionContent, AccordionItem, AccordionToggle, Alert, Button, Card, CardBody, CardTitle, Label, Spinner,
} from '@patternfly/react-core';
import DownloadIcon from '@patternfly/react-icons/dist/esm/icons/download-icon';

import { platformLabel } from '@/lib/recipes/format';
import { fetchManifest, manifestHref, type CatalogRecipe } from '@/lib/recipes/catalog';

import { PlaybooksLink, RecipeBenchmarks } from './RecipeBenchmarks';
import styles from './Recipes.module.css';

function Detail({ title, children }: { title: string; children: string }) {
  const id = React.useId();
  const [open, setOpen] = React.useState(false);
  return (
    <AccordionItem isExpanded={open}>
      <AccordionToggle id={id} onClick={() => setOpen(!open)}>{title}</AccordionToggle>
      <AccordionContent aria-labelledby={id}>
        <pre className={styles.pre}>{children}</pre>
      </AccordionContent>
    </AccordionItem>
  );
}

/** The manifest as published, read when the reader opens it and not before. */
function SourceManifest({ entryId }: { entryId: string }) {
  const id = React.useId();
  const [open, setOpen] = React.useState(false);
  const [state, setState] = React.useState<{ text: string } | { error: string } | null>(null);

  // A successful read is kept; a failed one is tried again when the reader
  // reopens, because a temporary failure should not make the preview dead until
  // the whole card remounts. The download link beside it always works.
  React.useEffect(() => {
    if (!open) return
    if (state && 'text' in state) return
    const controller = new AbortController()
    setState(null)
    fetchManifest(entryId, controller.signal).then(
      text => { if (!controller.signal.aborted) setState({ text }) },
      error => { if (!controller.signal.aborted) setState({ error: error instanceof Error ? error.message : 'The manifest could not be loaded.' }) },
    )
    return () => controller.abort()
  }, [open, entryId])

  return (
    <AccordionItem isExpanded={open}>
      <AccordionToggle id={id} onClick={() => setOpen(!open)}>Source manifest · as published</AccordionToggle>
      <AccordionContent aria-labelledby={id}>
        {!state && <div role="status"><Spinner size="md" aria-label="Loading the manifest" /> Loading the manifest…</div>}
        {state && 'error' in state && (
          <Button variant="link" isInline onClick={() => { setState(null); setOpen(false); requestAnimationFrame(() => setOpen(true)); }}>Try again</Button>
        )}
        {state && 'text' in state && <pre className={styles.pre}>{state.text}</pre>}
        {state && 'error' in state && <Alert isInline variant="danger" title={state.error} />}
      </AccordionContent>
    </AccordionItem>
  );
}

/**
 * One recipe as published.
 *
 * This card makes no claim about any hardware, because there is none to make it
 * about: no compatibility, no suggestion, nothing to deploy. What it offers is
 * what a reader can use anywhere, a verified manifest to **Download**, the evidence
 * behind the recipe, and a way into sizing. A recipe whose manifest is withheld
 * says why instead of showing a control that cannot work.
 */
export function CatalogRecipeCard({ recipe, customizeHref }: { recipe: CatalogRecipe; customizeHref?: string }) {
  const details = [
    ['Configuration', recipe.configuration],
    ['Serving arguments', recipe.servingArgs],
    ['Notes', recipe.notes],
  ].filter(([, body]) => body);
  const label = `Download manifest for ${recipe.recipe}`;
  return (
    <Card isCompact>
      <CardTitle>
        <span className={styles.recipeTitle}>
          {recipe.recipe} {recipe.gpu && <Label color="blue" isCompact>{recipe.gpu}</Label>}
        </span>
      </CardTitle>
      <CardBody className={styles.recipe}>
        <div className={styles.meta}>
          {[recipe.checkpoint, platformLabel(recipe.platform), recipe.maturity, recipe.scope, recipe.precision]
            .filter(Boolean).join(' · ')}
        </div>
        <div className={styles.recipeActions}>
          {recipe.manifest.available ? (
            <a href={manifestHref(recipe.entryId)} download aria-label={label} title={label}>
              <DownloadIcon /> Download manifest
            </a>
          ) : (
            <span className={styles.meta}>{recipe.manifest.reason ?? 'No manifest is available for this recipe.'}</span>
          )}
          {customizeHref && <Link href={customizeHref}>Customize sizing</Link>}
          <PlaybooksLink sha={recipe.sourceSha} path={recipe.path}>Recipe source</PlaybooksLink>
        </div>
        <RecipeBenchmarks recipe={recipe} />
        {(details.length > 0 || recipe.manifest.available) && (
          <Accordion asDefinitionList={false} isBordered>
            {details.map(([title, body]) => <Detail key={title} title={title}>{body}</Detail>)}
            {recipe.manifest.available && <SourceManifest entryId={recipe.entryId} />}
          </Accordion>
        )}
      </CardBody>
    </Card>
  );
}
