'use client';

import * as React from 'react';
import { Button, Card, CardBody, Label } from '@patternfly/react-core';

import { huggingFaceUrl } from '@/lib/recipes/format';
import type { RecipeOptions } from '@/shared/embed-protocol/recipes';

import styles from './Recipes.module.css';

export type ModelCard = RecipeOptions['cards'][number];

/** A model's name, with a link to its model card when the catalog names a Hub repository. */
export function ModelHeading({ model }: { model: ModelCard }) {
  const hub = huggingFaceUrl(model.hub);
  return (
    <div className={styles.modelHeading}>
      <span aria-hidden className={styles.initial}>{(model.family || model.name)[0]}</span>
      <div>
        <h3 className={styles.modelName}>{model.name}</h3>
        {hub && (
          <a target="_blank" rel="noopener noreferrer" href={hub}>
            {model.hub?.split('/')[0]} · Model card ↗
          </a>
        )}
      </div>
    </div>
  );
}

/** The models that have recipes, each with what the catalog knows about it. */
export function ModelGallery({ cards, disabled, onSelect }: {
  cards: readonly ModelCard[];
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <div className={styles.gallery}>
      {cards.map(model => (
        <Card key={model.id} isCompact>
          <CardBody className={styles.modelCard}>
            <ModelHeading model={model} />
            <div className={styles.chips}>
              {model.hardware.map(gpu => <Label key={gpu} color="blue" isCompact>{gpu}</Label>)}
              {model.precision.map(mode => <Label key={mode} isCompact>{mode}</Label>)}
            </div>
            <div className={styles.counts}>
              {model.recipes} {model.recipes === 1 ? 'recipe' : 'recipes'} · {model.runs
                ? `${model.runs} benchmark ${model.runs === 1 ? 'run' : 'runs'}`
                : 'No benchmarks yet'}
            </div>
            <div>
              <Button
                variant="link"
                isInline
                isDisabled={disabled}
                aria-label={`View recipes for ${model.name}`}
                onClick={() => onSelect(model.id)}
              >
                View recipes →
              </Button>
            </div>
          </CardBody>
        </Card>
      ))}
    </div>
  );
}
