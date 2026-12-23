import React from 'react';
import { Button, Card, CardBody, Label, Title } from '@patternfly/react-core';
import type { Options } from './src/recipes';

type Model = Omit<Options['cards'][number], 'recipes' | 'runs'> & {
  recipes: number | null; runs: number | null;
};
const accents: Record<string, string> = {
  DeepSeek: '#004d99', GLM: '#4b2e83', Kimi: '#006b60', Nemotron: '#386b00',
  Qwen3: '#6138a7', 'Gemma 4': '#005f85',
};

export function ModelHeading({ model }: { model: Model }) {
  const hub = model.hub && /^[\w-]+\/[\w-][\w.-]*$/.test(model.hub) ? model.hub : undefined;
  return (
    <div style={{ display: 'flex', gap: 12, alignItems: 'center', overflowWrap: 'anywhere' }}>
      <span aria-hidden style={{ background: accents[model.family] ?? '#354a5f', color: 'white',
        borderRadius: 10, font: '600 22px "Red Hat Display", sans-serif', textAlign: 'center',
        width: 44, lineHeight: '44px', flexShrink: 0 }}>{model.family[0]}</span>
      <div>
        <Title headingLevel="h3" size="md">{model.name}</Title>
        {hub && <a target="_blank" rel="noopener noreferrer" href={`https://huggingface.co/${hub}`}>
          {hub.split('/')[0]} · Model card ↗
        </a>}
      </div>
    </div>
  );
}

export default function ModelGallery({ cards, disabled, select }: {
  cards: Model[]; disabled: boolean; select: (id: string) => void;
}) {
  return (
    <div style={{ display: 'grid', gap: 16, gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 290px), 1fr))' }}>
      {cards.map(model => (
        <Card key={model.id} isCompact>
          <CardBody style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <ModelHeading model={model} />
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {model.hardware.map(gpu => <Label key={gpu} color="blue">{gpu}</Label>)}
              {model.precision.map(mode => <Label key={mode}>{mode}</Label>)}
            </div>
            {model.recipes !== null && <div style={{ marginTop: 'auto', fontVariantNumeric: 'tabular-nums' }}>
              {model.recipes} {model.recipes === 1 ? 'recipe' : 'recipes'} · {model.runs
                ? `${model.runs} benchmark ${model.runs === 1 ? 'run' : 'runs'}` : 'No benchmarks yet'}
            </div>}
            <div><Button variant="link" isInline isDisabled={disabled}
              aria-label={`View recipes for ${model.name}`} onClick={() => select(model.id)}>View recipes →</Button></div>
          </CardBody>
        </Card>
      ))}
    </div>
  );
}
