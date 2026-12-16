'use client';

import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import {
  Alert, Button, Checkbox, Form, FormGroup, FormSelect, FormSelectOption, Modal,
  ModalBody, ModalFooter, ModalHeader, TextArea, TextInput, Tooltip,
} from '@patternfly/react-core';
import CubesIcon from '@patternfly/react-icons/dist/esm/icons/cubes-icon';
import type { EngineSection } from '@/lib/api/engine';
import { useEmbed } from '@/contexts/EmbedContext';
import { useSettings } from '@/contexts/SettingsContext';
import {
  downloadDeployArtifact, renderDeployArtifact, resolveDeployTargetId, saveDeployDownload,
  type DeployArtifact, type DeployRequestInput, type DeployTargetInfo,
} from '@/lib/api/deploy';
import { useDeployTargets } from '@/lib/hooks/useDeployTargets';
import { renderedManifestSchema, REVIEW_TTL_MS } from '@/shared/embed-protocol/protocol';
import { FieldHelp } from '@/components/ui/FieldHelp';

const reviewSchema = z.object({
  reviewId: z.string().uuid(), manifest: z.unknown(), warnings: z.array(z.string()),
});
const receiptSchema = z.object({ namespace: z.string(), name: z.string(), uid: z.string() });
const nodeSelectorSchema = z.record(z.string(), z.string());

/**
 * The node selector as the service accepts it.
 *
 * The field is free text because the labels are the user's cluster's, but an
 * unparsable value should say what is wrong instead of arriving as a service
 * rejection. An empty field means "any node", which is the empty object.
 */
function parseNodeSelector(value: string): Record<string, string> {
  const trimmed = value.trim();
  if (trimmed.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(
      'Node selector must be a JSON object of string labels, for example '
      + '{"nvidia.com/gpu.product":"NVIDIA-H200"}. Leave it empty to accept any node.',
    );
  }
  const result = nodeSelectorSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error('Node selector labels and values must both be strings.');
  }
  if (Object.keys(result.data).some((label) => label.trim().length === 0)) {
    throw new Error('Node selector labels must be non-empty.');
  }
  return result.data;
}

const fields = {
  name: 'Deployment name',
  modelUri: 'Model location',
  image: 'vLLM image (optional)',
  nodeSelector: 'Node selector (JSON)',
  cpu: 'CPU cores per replica',
  memoryGi: 'Memory GiB per replica',
} as const;

const help: Record<keyof typeof fields, string> = {
  name: 'A new Kubernetes name prefix: lowercase letters, numbers and hyphens, up to 40 characters. Leave it empty to derive one from the model and mode. Existing resources are never overwritten.',
  modelUri: 'Where the deployed service reads the model, as scheme://location. The schemes this target accepts, and whether each is mounted or copied, are listed beside the field by the deployment service; this dialog does not decide them.',
  image: 'Leave empty to let the platform serving template choose the image. An image you type must be one you verified runs the evaluated engine release, which is why the opt-in below is required.',
  nodeSelector: 'A JSON object of node labels every model-server pod must match, for example the GPU model the run was sized on. An empty object permits any node; a label with an empty value matches nodes that carry the label with no value.',
  cpu: 'CPU cores requested and limited for each model-server replica. A deployment assumption, not an estimate.',
  memoryGi: 'Host memory requested and limited for each model-server replica, in GiB. This is not GPU memory.',
};

/**
 * A name the service will accept as this deployment's prefix.
 *
 * The service validates the same way and would refuse; checking here says what
 * is wrong instead of returning a generic render failure.
 */
function parseNamePrefix(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (!/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/.test(trimmed) || trimmed.length > 40) {
    throw new Error(
      'Deployment name must be lowercase letters, numbers and hyphens, at most 40 '
      + 'characters, or empty to derive one from the model.',
    );
  }
  return trimmed;
}

/** A positive number the user stated, or null when the field is left empty. */
function parsePositive(value: string, label: string, whole: boolean): number | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  const parsed = Number(trimmed);
  const valid = Number.isFinite(parsed) && parsed > 0 && (!whole || Number.isSafeInteger(parsed));
  if (!valid) {
    throw new Error(
      `${label} must be a positive ${whole ? 'whole number' : 'number'}, or empty to let `
      + 'the platform decide.',
    );
  }
  return parsed;
}

function describeError(error: unknown, fallback = 'Deployment request failed.') {
  return error instanceof z.ZodError
    ? error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('\n')
    : error instanceof Error ? error.message : fallback;
}

/**
 * The deployment action, in both shapes the console uses.
 *
 * This is the merged control: when the dashboard frames the page it creates the
 * serving resource, and standalone visitors get the artifact download from
 * `DeployArtifactButton` instead. The two never render together, so a result
 * page shows one Deploy control whose outcome depends on where it is read.
 */
export function ClusterDeployButton({
  engine, system, isl, osl, concurrency = null, modelConfigData = null, disabledReason,
  iconOnly = false, accessibleName,
}: {
  engine: EngineSection | null;
  /** Catalog system identifier the result used. */
  system: string;
  isl: number;
  osl: number;
  concurrency?: number | null;
  modelConfigData?: Record<string, unknown> | null;
  disabledReason: string | null;
  /** Menu-sized variant for a dense result header. */
  iconOnly?: boolean;
  /** The result this action belongs to, when the column heading is not its label. */
  accessibleName?: string;
}) {
  const { canDeploy } = useEmbed();
  const [open, setOpen] = useState(false);
  if (!canDeploy) return null;
  const unavailable = disabledReason ?? (engine == null
    ? 'This result did not report the engine limits a deployment is rendered from.'
    : null);
  const label = accessibleName == null ? 'Deploy' : `Deploy for ${accessibleName}`;
  // A disabled control says why, and still names its result when the column
  // heading is not its label, so two unavailable rows never share a name.
  const unavailableLabel = accessibleName == null
    ? `Deploy unavailable. ${unavailable}`
    : `Deploy unavailable for ${accessibleName}. ${unavailable}`;
  const button = (
    <Button
      variant={iconOnly ? 'control' : 'link'}
      size={iconOnly ? 'sm' : undefined}
      icon={<CubesIcon />}
      isDisabled={unavailable != null}
      aria-label={unavailable != null
        ? unavailableLabel
        : iconOnly || accessibleName != null ? label : undefined}
      onClick={() => setOpen(true)}
    >
      {iconOnly ? null : 'Deploy'}
    </Button>
  );
  // A disabled button receives neither hover nor focus, so the wrapper carries
  // the reason that made the action unavailable.
  const control = unavailable == null
    ? iconOnly ? <Tooltip content="Deploy">{button}</Tooltip> : button
    : <Tooltip content={unavailable}><span tabIndex={0}>{button}</span></Tooltip>;
  return <>
    {control}
    {open && engine && <DeploymentDialog key={JSON.stringify(engine)} engine={engine}
      system={system} isl={isl} osl={osl} concurrency={concurrency}
      modelConfigData={modelConfigData} disabledReason={disabledReason}
      onClose={() => setOpen(false)} />}
  </>;
}

export function DeploymentDialog({
  engine, system, isl, osl, concurrency, modelConfigData, disabledReason, onClose,
}: {
  engine: EngineSection;
  system: string;
  isl: number;
  osl: number;
  concurrency: number | null;
  modelConfigData: Record<string, unknown> | null;
  disabledReason: string | null;
  onClose: () => void;
}) {
  const { request } = useEmbed();
  const { deploymentTarget, defaultDeploymentTarget } = useSettings();
  const { targets } = useDeployTargets();
  const usable = (targets ?? []).filter(target => target.available);
  const activeTarget = usable.find(entry => entry.id === resolveDeployTargetId(usable, deploymentTarget, defaultDeploymentTarget)) ?? null;
  const acceptedSources = (activeTarget?.modelSources ?? [])
    .map(source => `${source.id} (${source.acquisition})`);
  const modelUriHelp = acceptedSources.length > 0
    ? `${help.modelUri} This target accepts: ${acceptedSources.join(', ')}.`
    : help.modelUri;
  const modelUriPlaceholder = activeTarget
    ? `${activeTarget.modelSources[0]?.id ?? 'scheme'}://…`
    : 'scheme://location';
  const [projects, setProjects] = useState<string[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [projectsError, setProjectsError] = useState('');
  const projectsRequest = useRef<Promise<string[]> | null>(null);
  const [namespace, setNamespace] = useState('');
  const [values, setValues] = useState({
    name: '',
    // No default source: which schemes this target accepts, and whether each is
    // mounted or copied, is the service's answer, not this dialog's assumption.
    modelUri: '',
    image: '',
    nodeSelector: '{}',
    cpu: '',
    memoryGi: '',
  });
  const [imageVerified, setImageVerified] = useState(false);
  const [artifact, setArtifact] = useState<DeployArtifact | null>(null);
  const [review, setReview] = useState<z.infer<typeof reviewSchema> | null>(null);
  const [receipt, setReceipt] = useState<z.infer<typeof receiptSchema> | null>(null);
  const [status, setStatus] = useState<unknown>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [submitted, setSubmitted] = useState(false);
  useEffect(() => {
    let active = true;
    const pending = projectsRequest.current ??= request({ action: 'projects' }).then(
      result => z.object({ projects: z.array(z.string()) }).parse(result).projects,
    );
    pending.then(
      result => {
        if (!active) return;
        setProjects(result);
        setProjectsLoaded(true);
        setProjectsLoading(false);
        setNamespace(current => (current && !result.includes(current) ? '' : current));
      },
      error => {
        if (!active) return;
        setProjectsLoading(false);
        setProjectsError(describeError(error, 'Could not load permitted projects.'));
      },
    );
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load once per dialog open; the ref dedupes the StrictMode double effect
  }, []);
  async function run(action: () => Promise<void>) {
    setBusy(true); setError('');
    try { await action(); }
    catch (error) {
      setError(describeError(error));
    }
    finally { setBusy(false); }
  }
  const invalidate = () => { setReview(null); setArtifact(null); setConfirmed(false); };

  /** The target this deployment renders, or an explicit reason it cannot. */
  function selectedTarget(): DeployTargetInfo {
    const usable = (targets ?? []).filter(target => target.available);
    const id = resolveDeployTargetId(usable, deploymentTarget, defaultDeploymentTarget);
    const target = usable.find(entry => entry.id === id);
    if (target == null) {
      throw new Error('No deployment target is available from this page. Choose one in Settings.');
    }
    return target;
  }

  /** The request both the review and the file download send. */
  function deploymentInput(): DeployRequestInput {
    const target = selectedTarget();
    return {
      target: target.id, engine, system, isl, osl, concurrency,
      namespace, namePrefix: parseNamePrefix(values.name),
      image: values.image.trim() || null,
      allowEngineVersionMismatch: imageVerified,
      modelConfigData,
      // A target that advertises no model source refuses `model`, so a file-only
      // render must omit it rather than send an empty URI.
      model: target.modelSources.length > 0 ? { uri: values.modelUri.trim() } : null,
      nodeSelector: parseNodeSelector(values.nodeSelector),
      cpuCores: parsePositive(values.cpu, 'CPU cores per replica', false),
      memoryGib: parsePositive(values.memoryGi, 'Memory GiB per replica', true),
    };
  }

  const modelRequired = (activeTarget?.modelSources.length ?? 0) > 0;

  const incomplete = busy || !!disabledReason || !namespace
    || (modelRequired && values.modelUri.trim().length === 0)
    || values.image.trim().length > 0 && !imageVerified;

  return <Modal isOpen variant="large" onClose={busy ? undefined : onClose} aria-label="Deploy to OpenShift AI">
    <ModalHeader title="Deploy to OpenShift AI" />
    <ModalBody>
      <p>{engine.model} · {engine.backend} {engine.backend_version ?? '(version unknown)'} · {engine.mode}</p>
      <p>
        Create this result&apos;s serving resource in an OpenShift AI project, under your
        own account. Or download the same files to apply yourself.
      </p>
      {disabledReason && <Alert isInline variant="warning" title={disabledReason} />}
      {error && <Alert isInline variant="danger" title={error} />}
      {submitted && !receipt && <Alert isInline variant="warning"
        title={`Submission attempted. Check ${namespace}${values.name.trim() ? `/${values.name.trim()}` : ''} `
          + 'in the dashboard for a new deployment before creating another one.'} />}
      {!submitted && <Form>
        {projectsLoading && <Alert isInline variant="info" title="Loading permitted projects." />}
        {projectsError && <Alert isInline variant="danger" title="Could not load permitted projects.">
          {projectsError}
        </Alert>}
        {projectsLoaded && projects.length === 0 && <Alert isInline variant="warning"
          title="No projects currently permit deployment creation and status access." />}
        <FormGroup label="Project" fieldId="deploy-project" isRequired>
          <FormSelect id="deploy-project" value={namespace} isDisabled={busy || projectsLoading} onChange={(_, value) => {
            setNamespace(value); invalidate();
          }}>
            <FormSelectOption value="" label="Select a project" />
            {projects.map(project => <FormSelectOption key={project} value={project} label={project} />)}
          </FormSelect>
        </FormGroup>
        {(Object.keys(fields) as Array<keyof typeof fields>)
          // The target's catalog entry says whether it reads a model location.
          // A file-only target gets no field, because the service refuses one.
          .filter(key => key !== 'modelUri' || modelRequired)
          .map(key =>
          <FormGroup key={key} label={fields[key]} fieldId={`deploy-${key}`}
            isRequired={key === 'modelUri'}
            labelHelp={<FieldHelp label={fields[key]} body={key === 'modelUri' ? modelUriHelp : help[key]} />}>
            {key === 'nodeSelector'
              ? <TextArea id={`deploy-${key}`} value={values[key]} isDisabled={busy} rows={3}
                onChange={(_, value) => { setValues(previous => ({ ...previous, [key]: value })); invalidate(); }} />
              : <TextInput id={`deploy-${key}`} value={values[key]} isDisabled={busy}
                placeholder={key === 'modelUri' ? modelUriPlaceholder : undefined}
                onChange={(_, value) => {
                  setValues(previous => ({ ...previous, [key]: value }));
                  if (key === 'image' && value.trim().length === 0) setImageVerified(false);
                  invalidate();
                }} />}
          </FormGroup>)}
        {values.image.trim().length > 0 && <Checkbox id="deploy-image-verified"
          label="I verified this image runs the engine release the run evaluated."
          isChecked={imageVerified} isDisabled={busy}
          onChange={(_, value) => { setImageVerified(value); invalidate(); }} />}
      </Form>}
      {artifact && <>
        {artifact.checks.map(check => check.status === 'failed'
          ? <Alert key={check.id} isInline variant="danger" title={`${check.id}: ${check.detail}`} />
          : null)}
        {artifact.warnings.map(warning => <Alert key={warning} isInline variant="warning" title={warning} />)}
      </>}
      {review && <>
        {review.warnings.map(warning => <Alert key={warning} isInline variant="info" title={warning} />)}
        <pre style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(review.manifest, null, 2)}</pre>
        {!submitted && <Checkbox id="deploy-confirm" label="I reviewed this manifest and the deployment assumptions."
          isChecked={confirmed} isDisabled={busy} onChange={(_, value) => setConfirmed(value)} />}
        {!submitted && <p>
          {`A review can be submitted for about ${Math.round(REVIEW_TTL_MS / 60_000)} minutes. `
            + 'After that, review again so the dashboard validates a fresh copy.'}
        </p>}
      </>}
      {receipt && <>
        <Alert isInline variant="success" title={`Created ${receipt.namespace}/${receipt.name}. Readiness is not yet confirmed.`} />
        <Button variant="secondary" isDisabled={busy} onClick={() => void run(async () => {
          setStatus(await request({ action: 'status', ...receipt }));
        })}>Refresh deployment status</Button>
        {status !== null && <pre style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(status, null, 2)}</pre>}
      </>}
    </ModalBody>
    <ModalFooter>
      {!submitted && <Button variant="secondary" isDisabled={incomplete}
        onClick={() => void run(async () => {
          // The archive and the object the dashboard creates come from one
          // render, so a download is the same deployment without the cluster.
          saveDeployDownload(await downloadDeployArtifact(deploymentInput()));
        })}>Download files</Button>}
      {!submitted && <Button isDisabled={incomplete}
        onClick={() => void run(async () => {
          invalidate();
          const target = selectedTarget();
          // The object is rendered by the deployment service, from the limits
          // this result evaluated. This dialog states the platform assumptions
          // and the model location; it never assembles a serving resource.
          const rendered = await renderDeployArtifact(deploymentInput());
          setArtifact(rendered);
          if (rendered.manifest == null) {
            throw new Error(
              `Target "${target.name}" renders files, not a serving resource, so there is nothing for `
              + 'the dashboard to create. Download the files instead, or choose a target that creates '
              + 'a resource in Settings.',
            );
          }
          const manifest = renderedManifestSchema.safeParse(rendered.manifest);
          if (!manifest.success) {
            throw new Error(
              `Target "${target.name}" returned an object without the apiVersion, kind, name and `
              + 'namespace the dashboard needs to create it.',
            );
          }
          setReview(reviewSchema.parse(await request({ action: 'review', manifest: manifest.data })));
        })}>Review deployment</Button>}
      {review && !submitted && <Button variant="danger"
        isDisabled={busy || !confirmed || !!disabledReason} onClick={() => void run(async () => {
          setSubmitted(true);
          setReceipt(receiptSchema.parse(await request({ action: 'submit', reviewId: review.reviewId })));
        })}>Create deployment</Button>}
      <Button variant="link" isDisabled={busy} onClick={onClose}>Close</Button>
    </ModalFooter>
  </Modal>;
}
