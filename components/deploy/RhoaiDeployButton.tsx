'use client';

import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import {
  Alert, Button, Form, FormGroup, FormSelect, FormSelectOption, Modal, ModalBody,
  ModalFooter, ModalHeader, TextInput, Checkbox,
} from '@patternfly/react-core';
import type { EngineSection } from '@/lib/api/engine';
import type { ModelInfo } from '@/lib/api/model-info';
import { useRhoai } from '@/contexts/RhoaiContext';
import {
  deploymentIntentSchema, modelFactsFromInfo, needsModelFacts,
} from '@/lib/rhoai/deployment';
import { FieldHelp } from '@/components/ui/FieldHelp';

const reviewSchema = z.object({
  reviewId: z.string().uuid(), manifest: z.unknown(), warnings: z.array(z.string()),
});
const receiptSchema = z.object({ namespace: z.string(), name: z.string(), uid: z.string() });

function describeError(error: unknown, fallback = 'Deployment request failed.') {
  return error instanceof z.ZodError
    ? error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('\n')
    : error instanceof Error ? error.message : fallback;
}

export function RhoaiDeployButton({
  engine, disabledReason, modelConfigData = null, modelInfo = null,
}: {
  engine: EngineSection | null;
  disabledReason: string | null;
  modelConfigData?: Record<string, unknown> | null;
  modelInfo?: ModelInfo | null;
}) {
  const { canDeploy } = useRhoai();
  const [open, setOpen] = useState(false);
  if (!canDeploy) return null;
  return <>
    <Button variant="secondary" isDisabled={!!disabledReason || !engine} onClick={() => setOpen(true)}>
      Deploy to OpenShift AI
    </Button>
    {open && engine && <DeploymentDialog key={JSON.stringify(engine)} engine={engine}
      disabledReason={disabledReason} modelConfigData={modelConfigData} modelInfo={modelInfo}
      onClose={() => setOpen(false)} />}
  </>;
}

function DeploymentDialog({ engine, disabledReason, modelConfigData, modelInfo, onClose }: {
  engine: EngineSection;
  disabledReason: string | null;
  modelConfigData: Record<string, unknown> | null;
  modelInfo: ModelInfo | null;
  onClose: () => void;
}) {
  const { request } = useRhoai();
  const [projects, setProjects] = useState<string[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [projectsError, setProjectsError] = useState('');
  const projectsRequest = useRef<Promise<string[]> | null>(null);
  const [namespace, setNamespace] = useState('');
  const [fields, setFields] = useState({
    name: '', image: '', gpuResource: 'nvidia.com/gpu', nodeSelector: '{}', cpu: '', memoryGi: '',
  });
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
  const invalidate = () => { setReview(null); setConfirmed(false); };
  return <Modal isOpen variant="large" onClose={busy ? undefined : onClose} aria-label="Deploy to OpenShift AI">
    <ModalHeader title="Deploy to OpenShift AI" />
    <ModalBody>
      <p>{engine.model} · {engine.backend} {engine.backend_version ?? '(version unknown)'} · {engine.mode}</p>
      {disabledReason && <Alert isInline variant="warning" title={disabledReason} />}
      {engine.mode === 'disagg' && <Alert isInline variant="warning" title="Disaggregated deployment is not implemented." />}
      {error && <Alert isInline variant="danger" title={error} />}
      {submitted && !receipt && <Alert isInline variant="warning"
        title={`Submission attempted. Check ${namespace}/${fields.name} in the dashboard before creating another deployment.`} />}
      {!submitted && <Form>
        {projectsLoading && <Alert isInline variant="info" title="Loading permitted projects." />}
        {projectsError && <Alert isInline variant="danger" title="Could not load permitted projects.">
          {projectsError}
        </Alert>}
        {projectsLoaded && projects.length === 0 && <Alert isInline variant="warning"
          title="No projects currently permit deployment creation and status access." />}
        <FormGroup label="Project" fieldId="rhoai-project" isRequired>
          <FormSelect id="rhoai-project" value={namespace} isDisabled={busy || projectsLoading} onChange={(_, value) => {
            setNamespace(value); invalidate();
          }}>
            <FormSelectOption value="" label="Select a project" />
            {projects.map(project => <FormSelectOption key={project} value={project} label={project} />)}
          </FormSelect>
        </FormGroup>
        {(Object.entries({
          name: 'Deployment name', image: 'vLLM image (tag or digest)',
          gpuResource: 'GPU resource', nodeSelector: 'Node selector (JSON)',
          cpu: 'CPU cores per replica', memoryGi: 'Memory GiB per replica',
        }) as Array<[keyof typeof fields, string]>).map(([key, label]) =>
          <FormGroup key={key} label={label} fieldId={`rhoai-${key}`} isRequired
            labelHelp={<FieldHelp label={label} body={{
              name: 'A new Kubernetes name: lowercase letters, numbers and hyphens, up to 63 characters. Existing resources are never overwritten.',
              image: 'An image with a tag, such as vllm/vllm-openai:latest, or an image@sha256:digest reference. Tags can move; a digest pins the image. Confirm that the image runs the evaluated vLLM version shown above.',
              gpuResource: 'The extended resource advertised by the node device plugin, for example nvidia.com/gpu.',
              nodeSelector: 'A JSON object of node labels matching the GPU model used for sizing. An empty object permits any node with the requested GPU resource.',
              cpu: 'CPU cores requested and limited for each model-server replica. This is an explicit deployment assumption.',
              memoryGi: 'Host memory requested and limited for each model-server replica, in GiB; this is not GPU memory.',
            }[key]} />}>
            <TextInput id={`rhoai-${key}`} value={fields[key]} isDisabled={busy}
              onChange={(_, value) => { setFields(previous => ({ ...previous, [key]: value })); invalidate(); }} />
          </FormGroup>)}
      </Form>}
      {review && <>
        {review.warnings.map(warning => <Alert key={warning} isInline variant="warning" title={warning} />)}
        <pre style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(review.manifest, null, 2)}</pre>
        {!submitted && <Checkbox id="rhoai-confirm" label="I reviewed this manifest and the deployment assumptions."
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
      {!submitted && <Button isDisabled={busy || !!disabledReason || engine.mode !== 'agg' || !namespace}
        onClick={() => void run(async () => {
          invalidate();
          const intent = deploymentIntentSchema.parse({
            ...fields, namespace, engine, modelUri: `hf://${engine.model}`,
            nodeSelector: JSON.parse(fields.nodeSelector), cpu: Number(fields.cpu), memoryGi: Number(fields.memoryGi),
          });
          // The facts travel with the evaluated result. They are sent only for
          // the ambiguous expert layouts that consume them; when such a layout
          // did not establish them, refuse instead of assuming a dense model.
          const required = needsModelFacts(intent);
          const modelFacts = required ? modelFactsFromInfo(modelInfo) : null;
          if (required && modelFacts == null) {
            throw new Error(modelInfo?.reason
              ? `This deployment needs the model's architecture facts, but they are unavailable: ${modelInfo.reason}`
              : 'This deployment needs the model\'s architecture facts, but the result did not report them. Recalculate in the RHOAI integration before deploying.');
          }
          setReview(reviewSchema.parse(await request({
            action: 'review', intent: modelFacts ? { ...intent, modelFacts } : intent,
          })));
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
