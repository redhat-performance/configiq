'use client';

import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import {
  Alert, Button, Checkbox, Form, FormGroup, FormSelect, FormSelectOption, Modal,
  ModalBody, ModalFooter, ModalHeader, TextArea, TextInput,
} from '@patternfly/react-core';
import type { EngineSection } from '@/lib/api/engine';
import { useEmbed } from '@/contexts/EmbedContext';
import { useSettings } from '@/contexts/SettingsContext';
import {
  renderDeployArtifact, resolveDeployTargetId, type DeployArtifact, type DeployTargetInfo,
} from '@/lib/api/deploy';
import { useDeployTargets } from '@/lib/hooks/useDeployTargets';
import { renderedManifestSchema } from '@/shared/embed-protocol/protocol';
import { FieldHelp } from '@/components/ui/FieldHelp';

const reviewSchema = z.object({
  reviewId: z.string().uuid(), manifest: z.unknown(), warnings: z.array(z.string()),
});
const receiptSchema = z.object({ namespace: z.string(), name: z.string(), uid: z.string() });

const fields = {
  name: 'Deployment name',
  modelUri: 'Model location',
  image: 'vLLM image (optional)',
  nodeSelector: 'Node selector (JSON)',
  cpu: 'CPU cores per replica',
  memoryGi: 'Memory GiB per replica',
} as const;

const help: Record<keyof typeof fields, string> = {
  name: 'A new Kubernetes name: lowercase letters, numbers and hyphens, up to 63 characters. Existing resources are never overwritten.',
  modelUri: 'Where the deployed service reads the model, as scheme://location. The accepted schemes and whether each is mounted or copied are listed by the deployment service for the selected target; this dialog does not decide them.',
  image: 'Leave empty to let the platform serving template choose the image. An image you type must be one you verified runs the evaluated engine release, which is why the opt-in below is required.',
  nodeSelector: 'A JSON object of node labels every model-server pod must match, for example the GPU model the run was sized on. An empty object permits any node.',
  cpu: 'CPU cores requested and limited for each model-server replica. A deployment assumption, not an estimate.',
  memoryGi: 'Host memory requested and limited for each model-server replica, in GiB. This is not GPU memory.',
};

function describeError(error: unknown, fallback = 'Deployment request failed.') {
  return error instanceof z.ZodError
    ? error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('\n')
    : error instanceof Error ? error.message : fallback;
}

export function ClusterDeployButton({
  engine, system, isl, osl, concurrency = null, modelConfigData = null, disabledReason,
}: {
  engine: EngineSection | null;
  /** Catalog system identifier the result used. */
  system: string;
  isl: number;
  osl: number;
  concurrency?: number | null;
  modelConfigData?: Record<string, unknown> | null;
  disabledReason: string | null;
}) {
  const { canDeploy } = useEmbed();
  const [open, setOpen] = useState(false);
  if (!canDeploy) return null;
  return <>
    <Button variant="secondary" isDisabled={!!disabledReason || !engine} onClick={() => setOpen(true)}>
      Deploy to OpenShift AI
    </Button>
    {open && engine && <DeploymentDialog key={JSON.stringify(engine)} engine={engine}
      system={system} isl={isl} osl={osl} concurrency={concurrency}
      modelConfigData={modelConfigData} disabledReason={disabledReason}
      onClose={() => setOpen(false)} />}
  </>;
}

function DeploymentDialog({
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
  const { deploymentTarget } = useSettings();
  const { targets } = useDeployTargets();
  const [projects, setProjects] = useState<string[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [projectsError, setProjectsError] = useState('');
  const projectsRequest = useRef<Promise<string[]> | null>(null);
  const [namespace, setNamespace] = useState('');
  const [values, setValues] = useState({
    name: '',
    modelUri: `hf://${engine.model}`,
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
    const id = resolveDeployTargetId(usable, deploymentTarget);
    const target = usable.find(entry => entry.id === id);
    if (target == null) {
      throw new Error('No deployment target is available from this page. Choose one in Settings.');
    }
    return target;
  }

  return <Modal isOpen variant="large" onClose={busy ? undefined : onClose} aria-label="Deploy to OpenShift AI">
    <ModalHeader title="Deploy to OpenShift AI" />
    <ModalBody>
      <p>{engine.model} · {engine.backend} {engine.backend_version ?? '(version unknown)'} · {engine.mode}</p>
      {disabledReason && <Alert isInline variant="warning" title={disabledReason} />}
      {error && <Alert isInline variant="danger" title={error} />}
      {submitted && !receipt && <Alert isInline variant="warning"
        title={`Submission attempted. Check ${namespace}/${values.name} in the dashboard before creating another deployment.`} />}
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
        {(Object.keys(fields) as Array<keyof typeof fields>).map(key =>
          <FormGroup key={key} label={fields[key]} fieldId={`deploy-${key}`}
            isRequired={key !== 'image'} labelHelp={<FieldHelp label={fields[key]} body={help[key]} />}>
            {key === 'nodeSelector'
              ? <TextArea id={`deploy-${key}`} value={values[key]} isDisabled={busy} rows={3}
                onChange={(_, value) => { setValues(previous => ({ ...previous, [key]: value })); invalidate(); }} />
              : <TextInput id={`deploy-${key}`} value={values[key]} isDisabled={busy}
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
      {!submitted && <Button isDisabled={busy || !!disabledReason || !namespace
        || values.image.trim().length > 0 && !imageVerified}
        onClick={() => void run(async () => {
          invalidate();
          setArtifact(null);
          const target = selectedTarget();
          // The object is rendered by the deployment service, from the limits
          // this result evaluated. This dialog states the platform assumptions
          // and the model location; it never assembles a serving resource.
          const rendered = await renderDeployArtifact({
            target: target.id, engine, system, isl, osl, concurrency,
            namespace, namePrefix: values.name.trim() || null,
            image: values.image.trim() || null,
            allowEngineVersionMismatch: imageVerified,
            modelConfigData,
            model: { uri: values.modelUri.trim() },
            nodeSelector: JSON.parse(values.nodeSelector) as Record<string, string>,
            cpuCores: values.cpu.trim() ? Number(values.cpu) : null,
            memoryGib: values.memoryGi.trim() ? Number(values.memoryGi) : null,
          });
          setArtifact(rendered);
          if (rendered.manifest == null) {
            throw new Error(
              `Target "${target.name}" renders files, not a serving resource, so there is nothing for `
              + 'the dashboard to create. Choose a target that creates a resource in Settings.',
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
