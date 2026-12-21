import * as React from 'react';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionToggle,
  Button,
  Card,
  CardBody,
  CardTitle,
  Label,
} from '@patternfly/react-core';
import type { RecipeResult } from './src/recipe-types';

const labels: Record<RecipeResult['decision'], { text: string; color: 'green' | 'orange' | 'grey' | 'red' }> = {
  compatible: { text: 'Compatible', color: 'green' },
  compatible_with_warnings: { text: 'Compatible with warnings', color: 'orange' },
  unsupported: { text: 'Unsupported', color: 'grey' },
  incompatible: { text: 'Incompatible', color: 'red' },
  indeterminate: { text: 'Indeterminate', color: 'grey' },
};

function Detail({ title, children }: React.PropsWithChildren<{ title: string }>) {
  const id = React.useId();
  const [open, setOpen] = React.useState(false);
  return (
    <AccordionItem isExpanded={open}>
      <AccordionToggle id={id} onClick={() => setOpen(!open)}>{title}</AccordionToggle>
      <AccordionContent aria-labelledby={id}>
        {typeof children === 'string'
          ? <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{children}</pre>
          : children}
      </AccordionContent>
    </AccordionItem>
  );
}

export default function RecipeCard({
  recipe,
  customize,
  onReview,
  busy,
}: {
  recipe: RecipeResult;
  customize?: string;
  onReview: () => void;
  busy?: boolean;
}) {
  const decision = labels[recipe.decision];
  const canDeploy = recipe.suggested && recipe.deployable && (recipe.decision === 'compatible' || recipe.decision === 'compatible_with_warnings');
  const subtle = 'var(--pf-t--global--text--color--subtle)';
  return (
    <Card isCompact>
      <CardTitle>
        <span style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          {recipe.recipe} <Label color={decision.color} isCompact>{decision.text}</Label>
        </span>
      </CardTitle>
      <CardBody style={{ overflowWrap: 'anywhere' }}>
        <div style={{ color: subtle }}>
          {recipe.checkpoint} · {recipe.platform} · {recipe.maturity} · {recipe.scope}
        </div>
        {recipe.reasons.map((r, i) => (
          <div key={`${r.code}-${i}`} style={{ marginTop: 8, padding: 8, background: 'var(--pf-t--global--background--color--secondary--default)' }}>
            {r.role !== 'all' && <strong>{r.role}: </strong>}{r.message}
          </div>
        ))}
        <div style={{ display: 'flex', gap: 16, marginTop: 12, alignItems: 'center', flexWrap: 'wrap' }}>
          {customize ? <Button variant="link" component="a" href={customize} isInline>Customize</Button> : null}
          {canDeploy ? <Button variant="primary" onClick={onReview} isDisabled={!!busy}>Quick deploy</Button> : null}
        </div>
        <Accordion asDefinitionList={false} isBordered style={{ marginTop: 12 }}>
          {recipe.benchmarks.length > 0 && (
            <Detail title={`Benchmark evidence (${recipe.benchmarks.length})`}>
                {recipe.benchmarks.map((x) => (
                  <div key={x.run} style={{ padding: 8, border: '1px solid #d2d2d2', borderRadius: 6, marginBottom: 8 }}>
                    <div style={{ fontWeight: 700 }}>{x.run}</div>
                    <div style={{ fontSize: 12, color: subtle }}>{x.hardware} · {x.attribution}</div>
                    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 6, fontSize: 13 }}>
                      {x.throughput !== null && <span>{x.throughput.toLocaleString()} output tokens/s</span>}
                      {x.ttft !== null && <span>TTFT p50 {x.ttft.toLocaleString()} ms</span>}
                      {x.itl !== null && <span>ITL p50 {x.itl.toLocaleString()} ms</span>}
                      {x.concurrency !== null && <span>Concurrency {x.concurrency}</span>}
                    </div>
                  </div>
                ))}
            </Detail>
          )}
          {recipe.configuration && <Detail title="Configuration">{recipe.configuration}</Detail>}
          {recipe.servingArgs && <Detail title="Serving arguments">{recipe.servingArgs}</Detail>}
          {recipe.sourceManifest && <Detail title="Source manifest · before adaptation">{recipe.sourceManifest}</Detail>}
          {recipe.notes && <Detail title="Notes">{recipe.notes}</Detail>}
        </Accordion>
      </CardBody>
    </Card>
  );
}
