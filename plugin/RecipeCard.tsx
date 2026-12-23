import * as React from 'react';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionToggle,
  Alert,
  Button,
  Card,
  CardBody,
  CardTitle,
  Label,
} from '@patternfly/react-core';
import type { RecipeResult } from './src/recipe-types';
import RecipeBenchmarks, { PlaybooksLink } from './RecipeBenchmarks';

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
  const canDeploy = !recipe.newer && recipe.suggested && recipe.deployable && (recipe.decision === 'compatible' || recipe.decision === 'compatible_with_warnings');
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
          {[recipe.checkpoint, recipe.platform.replace(/^rhoai /i, 'RHOAI '), recipe.maturity, recipe.scope, recipe.precision].filter(Boolean).join(' · ')}
        </div>
        {recipe.newer && <Alert isInline variant="warning" title="Unsupported on this RHOAI version">
          This recipe requires a newer version of RHOAI. The source YAML has not been adapted to this cluster.
        </Alert>}
        {recipe.reasons.map((r, i) => (
          <div key={`${r.code}-${i}`} style={{ marginTop: 8, padding: 8, background: 'var(--pf-t--global--background--color--secondary--default)' }}>
            {r.role !== 'all' && <strong>{r.role}: </strong>}{r.message}
          </div>
        ))}
        <div style={{ display: 'flex', gap: 16, marginTop: 12, alignItems: 'center', flexWrap: 'wrap' }}>
          {canDeploy ? <Button variant="primary" onClick={onReview} isDisabled={!!busy}>Quick deploy</Button> : null}
          {recipe.newer && <Button variant="primary" isDisabled>Quick deploy</Button>}
          {recipe.newer && recipe.sourceManifest && (
            <a download={`${recipe.recipe.replace(/[^\w.-]/g, '-')}.yaml`}
              href={`data:application/yaml;charset=utf-8,${encodeURIComponent(recipe.sourceManifest)}`}>
              Download YAML
            </a>
          )}
          {recipe.newer && !recipe.sourceManifest && <span>No verified source manifest available.</span>}
          {customize ? <Button variant="link" component="a" href={customize} isInline>Customize</Button> : null}
          <PlaybooksLink sha={recipe.sourceSha} path={recipe.path}>Recipe source</PlaybooksLink>
        </div>
        <RecipeBenchmarks recipe={recipe} />
        <Accordion asDefinitionList={false} isBordered style={{ marginTop: 12 }}>
          {recipe.configuration && <Detail title="Configuration">{recipe.configuration}</Detail>}
          {recipe.servingArgs && <Detail title="Serving arguments">{recipe.servingArgs}</Detail>}
          {recipe.sourceManifest && <Detail title="Source manifest · before adaptation">{recipe.sourceManifest}</Detail>}
          {recipe.notes && <Detail title="Notes">{recipe.notes}</Detail>}
        </Accordion>
      </CardBody>
    </Card>
  );
}
