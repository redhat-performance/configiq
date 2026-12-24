'use client';

import * as React from 'react';
import Link from 'next/link';
import {
  Accordion, AccordionContent, AccordionItem, AccordionToggle, Alert, Button, Card, CardBody, CardTitle, Label,
} from '@patternfly/react-core';
import DownloadIcon from '@patternfly/react-icons/dist/esm/icons/download-icon';

import { DECISIONS, manifestFileName, platformLabel } from '@/lib/recipes/format';
import type { Recipe } from '@/shared/embed-protocol/recipes';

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

/**
 * One recipe for the model and hardware the reader chose.
 *
 * What is offered follows what is true. **Deploy** is offered only when the
 * service says this recipe can be deployed here, and the caller says it can run
 * the deployment. A recipe for a newer release is never deployable, so it gets no
 * button at all; it says why and offers the manifest as published, which the
 * service has already verified. Nothing disabled stands in for what is missing.
 */
export function RecipeCard({ recipe, onDeploy, customizeHref, busy = false }: {
  recipe: Recipe;
  /** Present only when the caller can deploy; absent means no Deploy control. */
  onDeploy?: () => void;
  customizeHref?: string;
  busy?: boolean;
}) {
  const decision = DECISIONS[recipe.decision];
  const canDeploy = onDeploy !== undefined && !recipe.newer && recipe.suggested && recipe.deployable;
  const details = [
    ['Configuration', recipe.configuration],
    ['Serving arguments', recipe.servingArgs],
    ['Source manifest · before adaptation', recipe.sourceManifest ?? ''],
    ['Notes', recipe.notes],
  ].filter(([, body]) => body);
  return (
    <Card isCompact>
      <CardTitle>
        <span className={styles.recipeTitle}>
          {recipe.recipe} <Label color={decision.color} isCompact>{decision.text}</Label>
        </span>
      </CardTitle>
      <CardBody className={styles.recipe}>
        <div className={styles.meta}>
          {[recipe.checkpoint, platformLabel(recipe.platform), recipe.maturity, recipe.scope, recipe.precision]
            .filter(Boolean).join(' · ')}
        </div>
        {recipe.newer && (
          <Alert isInline variant="warning" title="Unsupported on this release">
            This recipe is for a newer release than the cluster runs. Its manifest has not been adapted to this
            cluster, so it cannot be deployed from here.
          </Alert>
        )}
        {recipe.reasons.map((reason, position) => (
          <div key={`${reason.code}-${position}`} className={styles.reason}>
            {reason.role !== 'all' && <strong>{reason.role}: </strong>}{reason.message}
          </div>
        ))}
        <div className={styles.recipeActions}>
          {canDeploy && <Button variant="primary" isDisabled={busy} onClick={onDeploy}>Deploy</Button>}
          {recipe.sourceManifest ? (
            <a
              download={manifestFileName(recipe)}
              href={`data:application/yaml;charset=utf-8,${encodeURIComponent(recipe.sourceManifest)}`}
            >
              <DownloadIcon /> Download source manifest
            </a>
          ) : (
            recipe.newer && <span className={styles.meta}>No verified source manifest is available.</span>
          )}
          {customizeHref && <Link href={customizeHref}>Customize sizing</Link>}
          <PlaybooksLink sha={recipe.sourceSha} path={recipe.path}>Recipe source</PlaybooksLink>
        </div>
        <RecipeBenchmarks recipe={recipe} />
        {details.length > 0 && (
          <Accordion asDefinitionList={false} isBordered>
            {details.map(([title, body]) => <Detail key={title} title={title}>{body}</Detail>)}
          </Accordion>
        )}
      </CardBody>
    </Card>
  );
}
