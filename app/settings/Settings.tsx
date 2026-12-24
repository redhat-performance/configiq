'use client';

import * as React from 'react';
import { Button, Label, MenuToggle, Select, SelectList, SelectOption, Switch } from '@patternfly/react-core';
import { EyeIcon, EyeSlashIcon, CheckCircleIcon } from '@patternfly/react-icons';
import { simulatorSupportsBackend, useSettings, type InferenceBackend, type Simulator } from '@/contexts/SettingsContext';
import { getAppConfig } from '@/lib/app-config';
import { backendDisplayLabel } from '@/lib/backend-labels';
import { savedTargetUnavailable } from '@/lib/api/deploy';
import { useCatalog } from '@/lib/hooks/useCatalog';
import { useCapabilities } from '@/lib/hooks/useCapabilities';
import { useDeployTargets } from '@/lib/hooks/useDeployTargets';
import { useTestedModels } from '@/lib/hooks/useTestedModels';
import { FieldHelp } from '@/components/ui/FieldHelp';
import { useEmbed } from '@/contexts/EmbedContext';
import styles from './Settings.module.css';

export function Settings() {
  const {
    setDefaultModel, hfToken, setHfToken,
    inferenceBackend, setInferenceBackend, backendVersion, setBackendVersion,
    simulator, setSimulator,
    costingsEnabled, setCostingsEnabled,
    deploymentTarget, setDeploymentTarget, defaultDeploymentTarget,
    recipesIncludeOlder, setRecipesIncludeOlder, recipesIncludeNewer, setRecipesIncludeNewer,
  } = useSettings();
  // Only a console that offered recipes has a page these apply to, so a reader
  // anywhere else sees no section instead of a setting that changes nothing.
  const { recipes: recipesOffer } = useEmbed();
  const { backendOptions, simulatorSupport, simulators, isLoading: catalogLoading } = useCatalog();
  const capabilities = useCapabilities();
  // Until the capability probe answers, `deploy` is unknown, which this module
  // treats as available (see `lib/api/capabilities.ts`). The target request may
  // therefore start beside the probe. That keeps the list from waiting a round
  // trip on every visit, and costs one refused request when no renderer exists.
  // Once the deployment is known to be unable, the request stops being made.
  const {
    targets: deployTargets,
    isLoading: deployTargetsLoading,
    error: deployTargetsError,
  } = useDeployTargets(capabilities.deploy.available);
  // The service owns its default. Only a target it marks as the default may be
  // called one; catalog order is never presented as a service choice.
  const serviceDefaultDeployTargetName = React.useMemo(
    () => deployTargets?.find(target => target.isDefault && target.available)?.name ?? null,
    [deployTargets],
  );
  // A deployment may start framed pages on a target of its own. Say that only
  // when the catalog offers it here, because the select would then show it as
  // the value of the empty option.
  const configuredDeployTargetName = React.useMemo(
    () => (defaultDeploymentTarget == null
      ? null
      : deployTargets?.find(target => target.id === defaultDeploymentTarget && target.available)?.name ?? null),
    [deployTargets, defaultDeploymentTarget],
  );
  const deployTargetCatalogEmpty = deployTargets != null && deployTargets.length === 0;
  const unavailableSavedTarget = React.useMemo(
    () => (deployTargets == null ? null : savedTargetUnavailable(deployTargets, deploymentTarget)),
    [deployTargets, deploymentTarget],
  );
  // A target the service stopped listing is different from one it lists as
  // unavailable: neither should switch silently, so both are named.
  const savedTargetMissing = React.useMemo(
    () => deploymentTarget != null && deployTargets != null
      && !deployTargets.some(target => target.id === deploymentTarget),
    [deployTargets, deploymentTarget],
  );
  const unavailableDeployTargets = React.useMemo(
    () => (deployTargets ?? []).filter(target => !target.available),
    [deployTargets],
  );
  // Only promise a replacement when the catalog has one: an empty catalog, or
  // one where every target is unavailable, cannot stand in for the saved one.
  const replacementDeployTarget = React.useMemo(() => {
    if (configuredDeployTargetName != null) {
      return `The deployment default (${configuredDeployTargetName}) is used instead until you pick another target.`;
    }
    if (serviceDefaultDeployTargetName != null) {
      return `The service default (${serviceDefaultDeployTargetName}) is used instead until you pick another target.`;
    }
    if (deployTargets?.some(target => target.available) === true) {
      return 'An available target is used instead until you pick another target.';
    }
    return 'No replacement target is available here.';
  }, [configuredDeployTargetName, serviceDefaultDeployTargetName, deployTargets]);
  const support = simulatorSupport[simulator];
  // The selectable backends are the union the service reports, so a simulator
  // that supports a backend the default one does not can still be used.
  const backendChoices = React.useMemo(() => {
    const byId = new Map(backendOptions.map(backend => [backend.id, backend]));
    for (const entry of Object.values(simulatorSupport)) {
      for (const backend of entry.backends) {
        if (!byId.has(backend.id)) byId.set(backend.id, backend);
      }
    }
    return [...byId.values()];
  }, [backendOptions, simulatorSupport]);
  const selectedBackend = support
    ? support.backends.find(b => b.id === inferenceBackend) ?? support.backends[0]
    : backendChoices.find(b => b.id === inferenceBackend);
  // Some simulators scope releases per system rather than reporting one shared
  // list. Offer the union so an explicit pin is still possible.
  const selectedVersions = React.useMemo(() => {
    const versions = new Set(selectedBackend?.versions ?? []);
    for (const scoped of Object.values(selectedBackend?.systems ?? {})) {
      for (const version of scoped) versions.add(version);
    }
    return [...versions];
  }, [selectedBackend]);
  const defaultBackendVersion = selectedBackend?.defaultVersion ?? null;
  // Name the reported default in the entry only when the version list does not
  // already show it. The blank entry and a concrete pin are different choices —
  // blank follows the newest measured release, a pin fixes one — so the version
  // stays selectable and only its repeated label goes away.
  const unlistedDefaultVersion = defaultBackendVersion != null
    && selectedVersions.includes(defaultBackendVersion)
    ? null
    : defaultBackendVersion;
  const defaultVersionLabel = unlistedDefaultVersion
    ? `Simulator default (${unlistedDefaultVersion})`
    : 'Simulator default';
  const versionHelpBody = React.useMemo(() => {
    if (selectedVersions.length === 0) return 'The selected backend reports no versions.'
    const namedDefault = unlistedDefaultVersion ? ` (${unlistedDefaultVersion})` : ''
    if (!support) {
      return `Supported versions: ${selectedVersions.join(', ')}. Leave on Simulator default to use each system's default and compare against the newest measured release; a concrete version pins that release.`
    }
    return `Supported versions: ${selectedVersions.join(', ')}. Leave on Simulator default to use the simulator's default${namedDefault} and compare against the newest measured release; a concrete version pins that release. The simulator reports the engine build it models; a deployment target's pinned build can differ.`
  }, [selectedVersions, support, unlistedDefaultVersion]);
  const { validatedModelIds, isAvailable: testedModelsAvailable } = useTestedModels();

  const [hfReveal, setHfReveal] = React.useState(false);
  const [modelSaved, setModelSaved] = React.useState(false);
  const [tokenSaved, setTokenSaved] = React.useState(false);
  const [backendSaved, setBackendSaved] = React.useState(false);
  const [simulatorSaved, setSimulatorSaved] = React.useState(false);
  const [versionOpen, setVersionOpen] = React.useState(false);
  const [costingsSaved, setCostingsSaved] = React.useState(false);
  const [costingsOpen, setCostingsOpen] = React.useState(false);
  const [deploymentSaved, setDeploymentSaved] = React.useState(false);
  const [deploymentOpen, setDeploymentOpen] = React.useState(false);
  const [recipesSaved, setRecipesSaved] = React.useState(false);
  const [recipesOpen, setRecipesOpen] = React.useState(false);
  const [validatedOpen, setValidatedOpen] = React.useState(false);

  const saveModelAsDefault = (modelId: string) => {
    setDefaultModel(modelId);
    setModelSaved(true);
    setTimeout(() => setModelSaved(false), 2000);
  };

  const handleTokenChange = (v: string) => {
    setHfToken(v);
    if (v.startsWith('hf_')) {
      setTokenSaved(true);
      setTimeout(() => setTokenSaved(false), 2000);
    }
  };

  const handleBackendChange = (v: InferenceBackend) => {
    setInferenceBackend(v); // also clears backendVersion
    setBackendSaved(true);
    setTimeout(() => setBackendSaved(false), 3000);
  };

  const handleSimulatorChange = (v: Simulator) => {
    setSimulator(v);
    setSimulatorSaved(true);
    setTimeout(() => setSimulatorSaved(false), 3000);
  };

  const handleVersionChange = (v: string) => {
    setBackendVersion(v);
    setBackendSaved(true);
    setTimeout(() => setBackendSaved(false), 3000);
  };

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <h1 className="gc-page-title">Settings</h1>
        <p className={styles.subtitle}>
          Configure once — defaults apply across all tools automatically. Your model and GPU choices follow you between tools.
        </p>
      </div>

      <div className={styles.sections}>
        {/* ── Tested models ── */}
        <div className={styles.section}>
          <button
            type="button"
            className={`${styles.sectionHead} ${styles.sectionToggle}`}
            onClick={() => setValidatedOpen(o => !o)}
            aria-expanded={validatedOpen}
            aria-controls="validated-models-panel"
          >
            <div className={styles.sectionText}>
              <div className={styles.sectionTitle}>
                Validated models
                <span style={{ fontSize: '11px', fontWeight: 400, marginLeft: '8px', color: 'var(--gc-text-3)' }}>
                  {validatedOpen ? '▲' : '▼'}
                </span>
              </div>
              <div className={styles.sectionDesc}>
                Models with a validated performance envelope in the tested-model registry. Select one to use it as your default model.
              </div>
            </div>
            {modelSaved
              ? <Label color="green" icon={<CheckCircleIcon />}>Saved as default</Label>
              : <Label color="blue" isCompact>{testedModelsAvailable ? `${validatedModelIds.length} models` : 'Unavailable'}</Label>}
          </button>
          {validatedOpen && (
            <div className={styles.fieldWrap} id="validated-models-panel">
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 8px' }}>
                 {validatedModelIds.map(m => (
                  <Label
                    key={m}
                    color="blue"
                    isCompact
                    style={{ cursor: 'pointer' }}
                    onClick={() => saveModelAsDefault(m)}
                  >
                    {m.split('/').pop()}
                  </Label>
                ))}
              </div>
              {getAppConfig().modelRequestUrl && (
                <div style={{ marginTop: '12px', fontSize: '13px' }}>
                  Don&apos;t see your model?{' '}
                  <a href={getAppConfig().modelRequestUrl} target="_blank" rel="noopener" style={{ color: 'var(--gc-link)' }}>
                    Request testing →
                  </a>
                </div>
              )}
            </div>
          )}
        </div>

        {/* ── HF token ── */}
        <div className={styles.section}>
          <div className={styles.sectionHead}>
            <div className={styles.sectionText}>
              <div className={styles.sectionTitle}>Hugging Face token</div>
              <div className={styles.sectionDesc}>
                Required for gated or private models. Stored in this browser only — never sent to our servers.
              </div>
            </div>
            {tokenSaved && (
              <Label color="green" icon={<CheckCircleIcon />}>Saved</Label>
            )}
          </div>
          <div className={styles.fieldWrap}>
            <label className={styles.fieldLabel} htmlFor="settings-hf-token">API token</label>
            <div className={styles.tokenRow}>
              <input
                id="settings-hf-token"
                type="text"
                value={hfToken}
                onChange={e => handleTokenChange(e.target.value)}
                placeholder="hf_xxxxxxxxxxxxxxxxxxxx"
                className={styles.textInput}
                aria-label="Hugging Face API token"
                autoComplete="off"
                style={{ WebkitTextSecurity: hfReveal ? 'none' : 'disc' } as React.CSSProperties}
              />
              <Button
                variant="control"
                aria-label={hfReveal ? 'Hide token' : 'Show token'}
                onClick={() => setHfReveal(r => !r)}
                icon={hfReveal ? <EyeSlashIcon /> : <EyeIcon />}
              />
            </div>
            <div className={styles.helperText}>
              <a
                href="https://huggingface.co/settings/tokens"
                target="_blank"
                rel="noopener noreferrer"
                className={styles.link}
              >
                Get a token at huggingface.co →
              </a>
            </div>
          </div>
        </div>

        {/* ── Simulator backend ── */}
        <div className={styles.section}>
          <div className={styles.sectionHead}>
            <div className={styles.sectionText}>
              <div className={styles.sectionTitle}>Simulator backend</div>
              <div className={styles.sectionDesc}>
                Simulator used by Predict performance, Recommend sizing, KV cache and Hybrid savings.
              </div>
            </div>
            {simulatorSaved && <Label color="green" icon={<CheckCircleIcon />}>Saved</Label>}
          </div>
          <div className={styles.fieldWrap}>
            <div className={`${styles.backendField} ${styles.simulatorField}`}>
              <label className={styles.fieldLabel} htmlFor="settings-simulator">Simulator</label>
              <select
                id="settings-simulator"
                value={simulator}
                onChange={e => handleSimulatorChange(e.target.value as Simulator)}
                className={styles.selectInput}
              >
                {simulators.map(entry => (
                  <option
                    key={entry.id}
                    value={entry.id}
                    disabled={!simulatorSupportsBackend(entry.id, inferenceBackend, simulatorSupport[entry.id])}
                  >
                    {entry.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        {/* ── Inference backend ── */}
        <div className={styles.section} id="inference-backend">
          <div className={styles.sectionHead}>
            <div className={styles.sectionText}>
              <div className={styles.sectionTitle}>Inference backend</div>
              <div className={styles.sectionDesc}>
                Serving framework targeted when generating configuration recommendations.
              </div>
            </div>
            {backendSaved && (
              <Label color="green" icon={<CheckCircleIcon />}>Saved</Label>
            )}
          </div>
          <div className={styles.fieldWrap}>
            <div className={styles.backendRow}>
              <div className={styles.backendField}>
                <label className={styles.fieldLabel} htmlFor="settings-backend">Backend</label>
                <select
                  id="settings-backend"
                  value={inferenceBackend}
                  onChange={e => handleBackendChange(e.target.value as InferenceBackend)}
                  className={styles.selectInput}
                >
                  {backendChoices.map(b => (
                    <option
                      key={b.id}
                      value={b.id}
                      disabled={!simulatorSupportsBackend(simulator, b.id as InferenceBackend, support)}
                    >
                      {backendDisplayLabel(b.id)}
                    </option>
                  ))}
                </select>
              </div>
              <div className={styles.versionField}>
                <div className={styles.fieldLabel}>
                  Version
                  <FieldHelp
                    label="Version"
                    body={versionHelpBody}
                  />
                </div>
                <Select
                  id="settings-backend-version"
                  isOpen={versionOpen}
                  selected={backendVersion}
                  onSelect={(_event, value) => {
                    if (value == null) return;
                    handleVersionChange(String(value));
                    setVersionOpen(false);
                  }}
                  onOpenChange={setVersionOpen}
                  toggle={toggleRef => (
                    <MenuToggle
                      ref={toggleRef}
                      id="settings-backend-version-toggle"
                      aria-label="Backend version"
                      onClick={() => setVersionOpen(open => !open)}
                      isExpanded={versionOpen}
                      isFullWidth
                      className={styles.versionToggle}
                    >
                      {backendVersion || 'Simulator default'}
                    </MenuToggle>
                  )}
                  popperProps={{ width: 'trigger', maxWidth: 'trigger' }}
                >
                  <SelectList className={styles.versionList}>
                    <SelectOption value="" isSelected={!backendVersion}>
                      {defaultVersionLabel}
                    </SelectOption>
                    {selectedVersions.map(version => (
                      <SelectOption key={version} value={version} isSelected={version === backendVersion}>
                        {version}
                      </SelectOption>
                    ))}
                  </SelectList>
                </Select>
              </div>
            </div>
            {selectedBackend && selectedVersions.length === 0 ? (
              <div className={styles.helperText}>No versions reported by the server</div>
            ) : !selectedBackend && support && !catalogLoading ? (
              <div className={styles.helperText}>
                The server did not report backend support for this simulator. Predictions will be rejected.
              </div>
            ) : null}
          </div>
        </div>
        {/* ── Costings features ── */}
        <div className={styles.section}>
          <button
            type="button"
            className={`${styles.sectionHead} ${styles.sectionToggle}`}
            onClick={() => setCostingsOpen(o => !o)}
            aria-expanded={costingsOpen}
            aria-controls="costings-settings-panel"
          >
            <div className={styles.sectionText}>
              <div className={styles.sectionTitle}>
                Costings features
                <span style={{ fontSize: '11px', fontWeight: 400, marginLeft: '8px', color: 'var(--gc-text-3)' }}>
                  {costingsOpen ? '▲' : '▼'}
                </span>
              </div>
              <div className={styles.sectionDesc}>
                Experimental. Adds two prototype pages, Cluster cost and Routing economics. They are incomplete and may change.
              </div>
            </div>
            {costingsSaved && <Label color="green" icon={<CheckCircleIcon />}>Saved</Label>}
          </button>
          {costingsOpen && (
            <div className={styles.fieldWrap} id="costings-settings-panel">
              <div className={styles.toggle}>
                <Switch
                  id="settings-costings-enabled"
                  label={costingsEnabled ? 'Enabled' : 'Disabled'}
                  isChecked={costingsEnabled}
                  isDisabled={!capabilities.costings.available}
                  onChange={(_e, checked) => {
                    setCostingsEnabled(checked);
                    setCostingsSaved(true);
                    setTimeout(() => setCostingsSaved(false), 2000);
                  }}
                />
              </div>
              {!capabilities.costings.available && (
                <div className={styles.helperText}>
                  {capabilities.costings.reason ?? 'This deployment has no pricing service configured.'}
                </div>
              )}
            </div>
          )}
        </div>
        {/* ── Deployment target ── */}
        <div className={styles.section}>
          <button
            type="button"
            className={`${styles.sectionHead} ${styles.sectionToggle}`}
            onClick={() => setDeploymentOpen(o => !o)}
            aria-expanded={deploymentOpen}
            aria-controls="deployment-settings-panel"
          >
            <div className={styles.sectionText}>
              <div className={styles.sectionTitle}>
                Deployment target
                <span style={{ fontSize: '11px', fontWeight: 400, marginLeft: '8px', color: 'var(--gc-text-3)' }}>
                  {deploymentOpen ? '▲' : '▼'}
                </span>
              </div>
              <div className={styles.sectionDesc}>
                Which target the Download and Deploy dialogs start on. The service renders a pinned, verified bundle from the evaluated limits.
              </div>
            </div>
            {deploymentSaved && <Label color="green" icon={<CheckCircleIcon />}>Saved</Label>}
          </button>
          {deploymentOpen && (
            <div className={styles.fieldWrap} id="deployment-settings-panel">
              {capabilities.deploy.available && (
                <div className={styles.backendField}>
                  <label className={styles.fieldLabel} htmlFor="settings-deployment-target">
                    Deployment target
                  </label>
                  <select
                    id="settings-deployment-target"
                    value={deploymentTarget ?? ''}
                    onChange={e => {
                      const value = e.target.value;
                      setDeploymentTarget(value === '' ? null : value);
                      setDeploymentSaved(true);
                      setTimeout(() => setDeploymentSaved(false), 2000);
                    }}
                    className={styles.selectInput}
                    disabled={deployTargetsLoading || deployTargets == null || deployTargetCatalogEmpty}
                  >
                    <option value="">
                      {configuredDeployTargetName
                        ? `Default (${configuredDeployTargetName})`
                        : serviceDefaultDeployTargetName
                          ? `Service default (${serviceDefaultDeployTargetName})`
                          : deployTargetCatalogEmpty
                            ? 'No targets available'
                            : 'First available target'}
                    </option>
                    {(deployTargets ?? []).map(target => (
                      <option key={target.id} value={target.id} disabled={!target.available}>
                        {target.name}{target.available ? '' : ' — unavailable'}
                      </option>
                    ))}
                  </select>
                  {deployTargetsLoading && (
                    <div className={styles.helperText}>Loading deployment targets…</div>
                  )}
                  {deployTargetsError != null && (
                    <div className={styles.noteText}>
                      Deployment targets could not be read: {deployTargetsError}
                    </div>
                  )}
                  {deployTargetsError == null && !deployTargetsLoading && deployTargetCatalogEmpty && (
                    <div className={styles.noteText}>
                      This service reports no deployment targets, so deployment artifacts
                      cannot be rendered.
                    </div>
                  )}
                  {unavailableSavedTarget != null && (
                    <div className={styles.noteText}>
                      <strong>{unavailableSavedTarget.name}</strong> is unavailable here
                      {unavailableSavedTarget.unavailableReason
                        ? `: ${unavailableSavedTarget.unavailableReason}`
                        : '.'}{' '}
                      {replacementDeployTarget}
                    </div>
                  )}
                  {savedTargetMissing && (
                    <div className={styles.noteText}>
                      The saved deployment target <strong>{deploymentTarget}</strong> is not
                      offered by this service anymore.{' '}
                      {replacementDeployTarget}
                    </div>
                  )}
                  {deployTargetsError == null && unavailableDeployTargets.length > 0 && (
                    <div className={styles.noteText}>
                      Unavailable here:{' '}
                      {unavailableDeployTargets
                        .map(target => `${target.name} (${target.unavailableReason ?? 'not reported'})`)
                        .join('; ')}
                    </div>
                  )}
                </div>
              )}
              {!capabilities.deploy.available && (
                <div className={styles.helperText}>
                  {capabilities.deploy.reason
                    ?? 'This deployment has no service that renders deployment artifacts.'}
                </div>
              )}
            </div>
          )}
        </div>
        {/* ── Recipes ── */}
        {recipesOffer && (
          <div className={styles.section}>
            <button
              type="button"
              className={`${styles.sectionHead} ${styles.sectionToggle}`}
              onClick={() => setRecipesOpen(o => !o)}
              aria-expanded={recipesOpen}
              aria-controls="recipes-settings-panel"
            >
              <div className={styles.sectionText}>
                <div className={styles.sectionTitle}>
                  Recipes
                  <span style={{ fontSize: '11.5px', fontWeight: 400, marginLeft: '8px', color: 'var(--gc-text-3)' }}>
                    {recipesOpen ? '▲' : '▼'}
                  </span>
                </div>
                <div className={styles.sectionDesc}>
                  Which releases the Recipes page lists beyond the one this cluster runs.
                </div>
              </div>
              {recipesSaved && <Label color="green" icon={<CheckCircleIcon />}>Saved</Label>}
            </button>
            {recipesOpen && (
              <div className={styles.fieldWrap} id="recipes-settings-panel">
                {([
                  ['older', 'Show recipes for older releases', recipesIncludeOlder, setRecipesIncludeOlder,
                    'Recipes written for an earlier release than the cluster runs. They are shown with the adapter\'s warnings and cannot be deployed from this page.'],
                  ['newer', 'Show recipes for newer releases', recipesIncludeNewer, setRecipesIncludeNewer,
                    'Recipes written for a later release than the cluster runs. You can read them and download the manifest as published, but it has not been adapted to this cluster and cannot be deployed from this page.'],
                ] as const).map(([id, label, checked, set, help]) => (
                  <div key={id} className={styles.toggle}>
                    <Switch
                      id={`settings-recipes-${id}`}
                      label={label}
                      isChecked={checked}
                      onChange={(_e, value) => {
                        set(value);
                        setRecipesSaved(true);
                        setTimeout(() => setRecipesSaved(false), 2000);
                      }}
                    />
                    <FieldHelp label={label} body={help} />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
