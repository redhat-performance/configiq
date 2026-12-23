import React from 'react';
import { Alert, Switch, Title } from '@patternfly/react-core';
import { enabled, savePreference, type VersionPreference } from './src/recipe-preferences';

export default function RecipeSettings() {
  const [values, setValues] = React.useState(() => ({ older: enabled('older'), newer: enabled('newer') }));
  const [failed, setFailed] = React.useState(false);
  function update(version: VersionPreference, checked: boolean) {
    try {
      savePreference(version, checked);
      setValues(previous => ({ ...previous, [version]: checked }));
      setFailed(false);
    } catch { setFailed(true); }
  }
  return (
    <section aria-label="Recipe settings" style={{ padding: 24, display: 'grid', gap: 12 }}>
      <Title headingLevel="h2">Recipes</Title>
      <Switch id="recipes-older" label="Show recipes for older RHOAI versions"
        isChecked={values.older} onChange={(_, checked) => update('older', checked)} />
      <Switch id="recipes-newer" label="Show recipes for newer RHOAI versions"
        isChecked={values.newer} onChange={(_, checked) => update('newer', checked)} />
      {values.newer && <Alert isInline variant="warning" title="Newer recipes are unsupported on this RHOAI version">
        You can inspect and download the source YAML. Quick deploy is disabled.
      </Alert>}
      {failed && <Alert isInline variant="danger" title="This browser could not save the recipe settings." />}
    </section>
  );
}
