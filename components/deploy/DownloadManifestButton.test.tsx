// @vitest-environment happy-dom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/api/deploy', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api/deploy')>();
  return {
    ...actual,
    fetchDeployTargets: vi.fn(),
    renderDeployArtifact: vi.fn(),
    downloadDeployArtifact: vi.fn(),
    saveDeployDownload: vi.fn(),
  };
});

const settings = vi.hoisted(() => ({
  deploymentTarget: null as string | null,
  defaultDeploymentTarget: null as string | null,
}));
vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => settings,
}));

import {
  DeployError,
  downloadDeployArtifact,
  fetchDeployTargets,
  renderDeployArtifact,
  saveDeployDownload,
  type DeployArtifact,
  type DeployTargetInfo,
} from '@/lib/api/deploy';
import type { EngineSection } from '@/lib/api/engine';
import { resetDeployTargetsCache } from '@/lib/hooks/useDeployTargets';
import { DownloadManifestButton } from './DownloadManifestButton';

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

function engine(): EngineSection {
  const evaluated = (value: boolean | number | string) => ({ value, source: 'evaluated' as const });
  return {
    model: 'meta-llama/Llama-3.1-70B',
    backend: 'vllm',
    backend_version: '0.31.0',
    mode: 'agg',
    agg: {
      replicas: evaluated(1),
      tensor_parallel_size: evaluated(8),
      pipeline_parallel_size: evaluated(1),
      data_parallel_size: evaluated(1),
      context_parallel_size: evaluated(1),
      decode_context_parallel_size: evaluated(1),
      moe_tensor_parallel_size: evaluated(8),
      moe_expert_parallel_size: evaluated(1),
      max_model_len: evaluated(4096),
      max_num_seqs: evaluated(32),
      max_num_batched_tokens: evaluated(8192),
      block_size: evaluated(64),
      gpu_memory_utilization: evaluated(0.9),
      enable_prefix_caching: evaluated(true),
      enable_chunked_prefill: evaluated(true),
      kv_cache_dtype: evaluated('fp8'),
      quantization: evaluated('fp8'),
      extra_args: [],
      env: {},
    },
    prefill: null,
    decode: null,
    router: {
      policy: 'llm-d-optimized-baseline',
      path: 'guides/optimized-baseline.yaml',
      sha256: 'a'.repeat(64),
      version: 'v1.0.0-blis.6',
    },
  };
}

function engineAtVersion(version: string): EngineSection {
  return { ...engine(), backend_version: version };
}

function target(overrides: Partial<DeployTargetInfo> = {}): DeployTargetInfo {
  return {
    id: 'llm-d',
    name: 'llm-d well-lit path',
    description: 'An llm-d v1.0.0 model server plus the pinned router release.',
    kind: 'llm-d',
    modes: ['agg', 'disagg'],
    backends: ['vllm'],
    engineVersions: ['0.31.0'],
    pins: { engine: 'vllm 0.31.0', 'llm-d': 'v1.0.0' },
    available: true,
    unavailableReason: null,
    artifactSchemaVersion: '1',
    experimental: true,
    requires: [],
    modelSources: [],
    ...overrides,
  };
}

function artifact(overrides: Partial<DeployArtifact> = {}): DeployArtifact {
  return {
    target: 'llm-d',
    artifactSchemaVersion: '1',
    engine: engine(),
    pins: { engine: 'vllm 0.31.0', 'llm-d': 'v1.0.0' },
    checks: [
      { id: 'kustomize-build', status: 'passed', detail: 'rendered 4 resources' },
      { id: 'engine-limits', status: 'passed', detail: 'TP 8, max seqs 32' },
    ],
    warnings: [],
    files: [
      { path: 'install.sh', contents: '#!/usr/bin/env bash\n', mode: 0o755 },
      { path: 'kustomization.yaml', contents: 'resources: []\n', mode: 0o644 },
    ],
    manifest: null,
    ...overrides,
  };
}

function buttons(): HTMLButtonElement[] {
  return Array.from(document.body.querySelectorAll('button'))
    .filter(candidate => candidate.closest('[aria-hidden="true"]') == null);
}

/** The control under test, found by what it announces rather than its text. */
function trigger(): HTMLButtonElement {
  const found = buttons().find(candidate => candidate.getAttribute('aria-label')?.startsWith('Download manifest'));
  if (!found) throw new Error('expected the Download manifest control');
  return found;
}

function buttonNamed(text: string): HTMLButtonElement {
  const found = buttons().find(candidate => candidate.textContent?.includes(text));
  if (!found) throw new Error(`expected a button containing "${text}"`);
  return found;
}

async function renderButton(props: Partial<React.ComponentProps<typeof DownloadManifestButton>> = {}) {
  await act(async () => {
    root.render(
      <DownloadManifestButton
        engine={engine()}
        system="h200"
        isl={2048}
        osl={128}
        concurrency={32}
        disabledReason={null}
        {...props}
      />,
    );
  });
}

async function openDialog() {
  await act(async () => trigger().click());
  // Resolve the target fetch and let the dialog paint.
  await act(async () => {});
  await act(async () => {});
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  vi.mocked(fetchDeployTargets).mockReset();
  vi.mocked(renderDeployArtifact).mockReset();
  vi.mocked(downloadDeployArtifact).mockReset();
  vi.mocked(saveDeployDownload).mockReset();
  vi.mocked(fetchDeployTargets).mockResolvedValue([target()]);
  resetDeployTargetsCache();
  settings.deploymentTarget = null;
  settings.defaultDeploymentTarget = null;
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe('DownloadManifestButton', () => {
  it('opens the dialog and renders the artifact from the evaluated limits', async () => {
    vi.mocked(renderDeployArtifact).mockResolvedValue(artifact());
    await renderButton();
    await openDialog();

    const renderButtonEl = await act(async () => buttonNamed('Render artifact'));
    await act(async () => renderButtonEl.click());

    expect(fetchDeployTargets).toHaveBeenCalledTimes(1);
    expect(renderDeployArtifact).toHaveBeenCalledWith(
      expect.objectContaining({
        target: 'llm-d',
        engine: engine(),
        system: 'h200',
        isl: 2048,
        osl: 128,
        concurrency: 32,
      }),
      expect.any(AbortSignal),
    );
    expect(document.body.textContent).toContain('Render gate passed for llm-d');
    expect(document.body.textContent).toContain('kustomize-build');
    expect(document.body.textContent).toContain('2 files');
    // The router the run evaluated is stated up front, not inferred from the
    // artifact, so the reader can see which configuration was priced.
    expect(document.body.textContent).toContain('llm-d-optimized-baseline');
    expect(document.body.textContent).toContain('aaaaaaaaaaaa');
  });

  it('downloads the archive only after the user asks for it', async () => {
    vi.mocked(renderDeployArtifact).mockResolvedValue(artifact());
    vi.mocked(downloadDeployArtifact).mockResolvedValue({
      blob: new Blob(['PK']),
      fileName: 'configiq-llm-d-agg.zip',
    });
    await renderButton();
    await openDialog();

    await act(async () => buttonNamed('Render artifact').click());

    expect(downloadDeployArtifact).not.toHaveBeenCalled();
    await act(async () => buttonNamed('Download .zip').click());

    expect(downloadDeployArtifact).toHaveBeenCalledTimes(1);
    expect(saveDeployDownload).toHaveBeenCalledWith({
      blob: expect.any(Blob),
      fileName: 'configiq-llm-d-agg.zip',
    });
  });

  it('offers the render action again only after an option changes', async () => {
    vi.mocked(renderDeployArtifact).mockResolvedValue(artifact());
    await renderButton();
    await openDialog();

    await act(async () => buttonNamed('Render artifact').click());

    // The artifact on screen is the render that action would repeat, so the
    // action is gone and focus lands on the next step.
    expect(buttons().some(candidate => candidate.textContent?.includes('Render artifact'))).toBe(false);
    expect(document.activeElement).toBe(buttonNamed('Download .zip'));

    const namespace = document.querySelector<HTMLInputElement>('#deploy-namespace')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        namespace,
        'team-a',
      );
      namespace.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Editing clears the artifact, which brings the render action back.
    expect(document.body.textContent).not.toContain('Render gate passed');
    await act(async () => buttonNamed('Render artifact').click());

    expect(renderDeployArtifact).toHaveBeenLastCalledWith(
      expect.objectContaining({ namespace: 'team-a' }),
      expect.any(AbortSignal),
    );
  });

  it('leaves focus alone when the reader moved to another control during a render', async () => {
    let resolveRender: (value: DeployArtifact) => void = () => {};
    vi.mocked(renderDeployArtifact).mockReturnValue(
      new Promise<DeployArtifact>(resolve => {
        resolveRender = resolve;
      }),
    );
    await renderButton();
    await openDialog();

    await act(async () => buttonNamed('Render artifact').click());
    const namespace = document.querySelector<HTMLInputElement>('#deploy-namespace')!;
    await act(async () => namespace.focus());

    await act(async () => {
      resolveRender(artifact());
    });
    await act(async () => {});

    // The render finished while the reader was in another field; their focus
    // must not jump to the footer.
    expect(document.body.textContent).toContain('Render gate passed for llm-d');
    expect(document.activeElement).toBe(namespace);
  });

  it('shows a refusal with the reason the service gave', async () => {
    vi.mocked(renderDeployArtifact).mockRejectedValue(
      new DeployError('DEPLOY_TARGET_MISMATCH', 'the evaluated limits cannot be reproduced'),
    );
    await renderButton();
    await openDialog();

    await act(async () => buttonNamed('Render artifact').click());

    expect(document.body.textContent).toContain('The artifact was refused');
    expect(document.body.textContent).toContain('the evaluated limits cannot be reproduced');
  });

  it('does not offer a version override when the evaluated release matches the pin', async () => {
    await renderButton();
    await openDialog();

    expect(document.body.textContent).not.toContain('runs a different engine release');
    expect(document.querySelector('#deploy-allow-mismatch')).toBeNull();
  });

  it('explains a version mismatch and forwards the override the user accepts', async () => {
    vi.mocked(renderDeployArtifact).mockResolvedValue(artifact());
    await renderButton({ engine: engineAtVersion('0.32.0') });
    await openDialog();

    expect(document.body.textContent).toContain('runs a different engine release');
    expect(document.body.textContent).toContain('vllm 0.32.0');
    expect(document.body.textContent).toContain('vllm 0.31.0');

    const checkbox = document.querySelector<HTMLInputElement>('#deploy-allow-mismatch');
    expect(checkbox).not.toBeNull();
    expect(
      document.querySelector<HTMLLabelElement>('label[for="deploy-allow-mismatch"]')?.textContent,
    ).toContain('pinned image');
    await act(async () => checkbox?.click());

    await act(async () => buttonNamed('Render artifact').click());

    expect(renderDeployArtifact).toHaveBeenCalledWith(
      expect.objectContaining({ allowEngineVersionMismatch: true }),
      expect.any(AbortSignal),
    );
  });

  it('names the image override in the mismatch consent label', async () => {
    await renderButton({ engine: engineAtVersion('0.32.0') });
    await openDialog();

    const image = document.querySelector<HTMLInputElement>('#deploy-image')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        image,
        'example.com/runtime:1.0',
      );
      image.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // The override decides which image is used, so the consent label must not
    // claim the pinned one.
    const label = document.querySelector<HTMLLabelElement>('label[for="deploy-allow-mismatch"]');
    expect(label?.textContent).toContain('image override');
    expect(label?.textContent).not.toContain('pinned image');
  });

  it('renders anyway from a refusal when the catalog names a version mismatch', async () => {
    vi.mocked(renderDeployArtifact)
      .mockRejectedValueOnce(
        new DeployError(
          'DEPLOY_FAILED',
          'the evaluated run used vllm 0.32.0, but target llm-d pins vllm 0.31.0. ' +
            'Set allow_engine_version_mismatch=true to render anyway.',
        ),
      )
      .mockResolvedValueOnce(artifact());
    await renderButton({ engine: engineAtVersion('0.32.0') });
    await openDialog();

    await act(async () => buttonNamed('Render artifact').click());
    expect(document.body.textContent).toContain('The artifact was refused');

    await act(async () => buttonNamed('Render anyway using the evaluated limits').click());

    expect(renderDeployArtifact).toHaveBeenLastCalledWith(
      expect.objectContaining({ allowEngineVersionMismatch: true }),
      expect.any(AbortSignal),
    );
    expect(document.body.textContent).toContain('Render gate passed for llm-d');
  });

  it('does not offer the override retry for a refusal it cannot resolve', async () => {
    vi.mocked(renderDeployArtifact).mockRejectedValue(
      new DeployError(
        'DEPLOY_FAILED',
        'the evaluated run does not state every limit this target renders',
      ),
    );
    await renderButton({ engine: engineAtVersion('0.32.0') });
    await openDialog();

    await act(async () => buttonNamed('Render artifact').click());

    expect(document.body.textContent).toContain('The artifact was refused');
    expect(document.body.textContent).not.toContain('Render anyway');
  });

  it('disables the action while a calculation is running, naming the reason', async () => {
    await renderButton({ disabledReason: 'A calculation is running; render when it finishes.' });

    const action = trigger();
    expect(action.disabled).toBe(true);
    expect(action.getAttribute('aria-label')).toContain('render when it finishes');
  });

  it('names the missing engine limits when nothing else blocks the action', async () => {
    await renderButton({ engine: null });

    expect(trigger().getAttribute('aria-label'))
      .toContain('did not report the engine limits');
  });

  it('prefers the stale-input reason when that is why the action is blocked', async () => {
    await renderButton({ engine: null, disabledReason: 'The inputs changed after this result.' });

    expect(trigger().getAttribute('aria-label'))
      .toContain('The inputs changed after this result.');
  });

  it('names a labelled control for the result it downloads', async () => {
    // The page can show several configurations; an enabled header action has
    // to say which one it acts on, even though it also shows visible text.
    await renderButton({ accessibleName: 'Llama · H200' });

    expect(trigger().getAttribute('aria-label')).toBe('Download manifest for Llama · H200');
  });

  it('shows only "Download" but announces what is downloaded', async () => {
    await renderButton();

    // The visible label is short; the accessible name is longer but still
    // contains it, so a voice-control user can say what they see.
    expect(trigger().textContent).toBe('Download');
    expect(trigger().getAttribute('aria-label')).toBe('Download manifest');
  });

  describe('icon-only mode', () => {
    it('renders a bordered control named for the result it downloads', async () => {
      await renderButton({ iconOnly: true, accessibleName: 'Llama · H200' });

      const action = document.querySelector<HTMLButtonElement>(
        '[aria-label="Download manifest for Llama · H200"]',
      );
      expect(action).not.toBeNull();
      expect(action?.textContent).toBe('');
      expect(action?.className).toContain('pf-m-control');
    });

    it('keeps the unavailable reason on the control when it is disabled', async () => {
      await renderButton({
        iconOnly: true,
        accessibleName: 'Llama · H200',
        disabledReason: 'The inputs changed after this result.',
      });

      const action = document.querySelector<HTMLButtonElement>(
        '[aria-label^="Download manifest unavailable for Llama · H200."]',
      );
      expect(action?.disabled).toBe(true);
      expect(action?.getAttribute('aria-label')).toContain('The inputs changed after this result.');
      // A disabled button receives no hover or focus, so the tooltip listens on
      // the span around it.
      expect(action?.closest('span[tabindex="0"]')).not.toBeNull();
    });
  });

  it('reports a target list it could not read', async () => {
    vi.mocked(fetchDeployTargets).mockRejectedValue(new DeployError('DEPLOY_UNAVAILABLE', 'unreachable'));
    await renderButton();
    await openDialog();

    expect(document.body.textContent).toContain('Deployment targets are unavailable');
    expect(document.body.textContent).toContain('unreachable');
    expect(buttonNamed('Render artifact').disabled).toBe(true);
  });

  it('names an unavailable target instead of hiding it', async () => {
    const unavailable = target({
      id: 'dynamo-dgd',
      name: 'Dynamo DynamoGraphDeployment',
      available: false,
      unavailableReason: 'the pinned source tree is not installed',
    });
    vi.mocked(fetchDeployTargets).mockResolvedValue([target(), unavailable]);
    await renderButton();
    await openDialog();

    expect(document.body.textContent).toContain('Some targets are unavailable here');
    expect(document.body.textContent).toContain('the pinned source tree is not installed');
  });

  it('starts from the deployment default when the reader saved no target', async () => {
    vi.mocked(fetchDeployTargets).mockResolvedValue([
      target({ id: 'llm-d', name: 'llm-d well-lit path', isDefault: true }),
      target({ id: 'llminferenceservice', name: 'LLMInferenceService' }),
    ]);
    settings.defaultDeploymentTarget = 'llminferenceservice';
    await renderButton();
    await openDialog();

    const select = document.querySelector<HTMLSelectElement>('#deploy-target');
    expect(select?.value).toBe('llminferenceservice');
  });

  it('keeps a saved target ahead of the deployment default', async () => {
    vi.mocked(fetchDeployTargets).mockResolvedValue([
      target({ id: 'llm-d', name: 'llm-d well-lit path' }),
      target({ id: 'llminferenceservice', name: 'LLMInferenceService', isDefault: true }),
    ]);
    settings.deploymentTarget = 'llm-d';
    settings.defaultDeploymentTarget = 'llminferenceservice';
    await renderButton();
    await openDialog();

    const select = document.querySelector<HTMLSelectElement>('#deploy-target');
    expect(select?.value).toBe('llm-d');
  });

  it('selects the service default rather than the first target in service order', async () => {
    vi.mocked(fetchDeployTargets).mockResolvedValue([
      target({ id: 'first-target', name: 'First target' }),
      target({ id: 'llm-d', name: 'llm-d well-lit path', isDefault: true }),
    ]);
    await renderButton();
    await openDialog();

    const select = document.querySelector<HTMLSelectElement>('#deploy-target');
    expect(select?.value).toBe('llm-d');
  });

  it('re-resolves the target from the saved setting on each opening', async () => {
    vi.mocked(fetchDeployTargets).mockResolvedValue([
      target({ id: 'llm-d', name: 'llm-d well-lit path' }),
      target({ id: 'other', name: 'Other target', isDefault: true }),
    ]);
    settings.deploymentTarget = 'llm-d';
    await renderButton();
    await openDialog();

    const select = () => document.querySelector<HTMLSelectElement>('#deploy-target');
    expect(select()?.value).toBe('llm-d');

    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="Close"]')?.click();
    });
    await act(async () => {});
    settings.deploymentTarget = 'other';
    await openDialog();

    expect(select()?.value).toBe('other');
  });

  it('follows the saved setting while open, unless the user picked a target', async () => {
    vi.mocked(fetchDeployTargets).mockResolvedValue([
      target({ id: 'llm-d', name: 'llm-d well-lit path' }),
      target({ id: 'other', name: 'Other target', isDefault: true }),
    ]);
    settings.deploymentTarget = 'llm-d';
    await renderButton();
    await openDialog();

    const select = () => document.querySelector<HTMLSelectElement>('#deploy-target');
    expect(select()?.value).toBe('llm-d');

    settings.deploymentTarget = 'other';
    await renderButton();
    await act(async () => {});
    expect(select()?.value).toBe('other');

    // An explicit choice in this opening outranks a later setting change.
    await act(async () => {
      const element = select()!;
      element.value = 'llm-d';
      element.dispatchEvent(new Event('change', { bubbles: true }));
    });
    settings.deploymentTarget = 'other';
    await renderButton();
    await act(async () => {});
    expect(select()?.value).toBe('llm-d');
  });

  it('clears a rendered artifact when the effective target changes', async () => {
    vi.mocked(fetchDeployTargets).mockResolvedValue([
      target({ id: 'llm-d', name: 'llm-d well-lit path' }),
      target({ id: 'other', name: 'Other target', isDefault: true }),
    ]);
    vi.mocked(renderDeployArtifact).mockResolvedValue(artifact());
    settings.deploymentTarget = 'llm-d';
    await renderButton();
    await openDialog();

    await act(async () => buttonNamed('Render artifact').click());
    expect(document.body.textContent).toContain('Render gate passed for llm-d');

    settings.deploymentTarget = 'other';
    await renderButton();
    await act(async () => {});

    expect(document.body.textContent).not.toContain('Render gate passed');
    expect(document.querySelector<HTMLSelectElement>('#deploy-target')?.value).toBe('other');
  });

  it('names a saved target the service no longer offers', async () => {
    vi.mocked(fetchDeployTargets).mockResolvedValue([
      target({ id: 'llm-d', name: 'llm-d well-lit path' }),
    ]);
    settings.deploymentTarget = 'retired-target';
    await renderButton();
    await openDialog();

    expect(document.body.textContent).toContain(
      'The saved deployment target retired-target is not offered by this service anymore.',
    );
    expect(document.querySelector<HTMLSelectElement>('#deploy-target')?.value).toBe('llm-d');
  });

  it('names an unavailable saved target when it deploys with a replacement', async () => {
    vi.mocked(fetchDeployTargets).mockResolvedValue([
      target({ id: 'llm-d', name: 'llm-d well-lit path' }),
      target({
        id: 'dynamo',
        name: 'Dynamo',
        available: false,
        unavailableReason: 'no source tree',
      }),
    ]);
    settings.deploymentTarget = 'dynamo';
    await renderButton();
    await openDialog();

    expect(document.body.textContent).toContain('Dynamo is unavailable here: no source tree');
    expect(document.querySelector<HTMLSelectElement>('#deploy-target')?.value).toBe('llm-d');
  });

  it('aborts and clears a render when the dialog is pointed at a different result', async () => {
    let resolveRender: (value: DeployArtifact) => void = () => {};
    vi.mocked(renderDeployArtifact).mockReturnValue(
      new Promise<DeployArtifact>(resolve => {
        resolveRender = resolve;
      }),
    );
    await renderButton();
    await openDialog();

    await act(async () => buttonNamed('Render artifact').click());
    expect(buttonNamed('Render artifact').disabled).toBe(true);

    const nextEngine = engine();
    if (nextEngine.agg == null) throw new Error('expected aggregated limits');
    nextEngine.agg.max_num_seqs = { value: 8, source: 'evaluated' };
    await renderButton({ engine: nextEngine });

    // The late answer belongs to the previous result and must not restore it.
    await act(async () => {
      resolveRender(artifact());
    });
    await act(async () => {});

    expect(document.body.textContent).not.toContain('Render gate passed for llm-d');
    expect(buttonNamed('Render artifact').disabled).toBe(false);
  });

  it('does not save a download for a result that was replaced', async () => {
    vi.mocked(renderDeployArtifact).mockResolvedValue(artifact());
    let resolveDownload: (value: { blob: Blob; fileName: string }) => void = () => {};
    vi.mocked(downloadDeployArtifact).mockReturnValue(
      new Promise(resolve => {
        resolveDownload = resolve;
      }),
    );
    await renderButton();
    await openDialog();
    await act(async () => buttonNamed('Render artifact').click());

    await act(async () => buttonNamed('Download .zip').click());

    const nextEngine = engine();
    if (nextEngine.agg == null) throw new Error('expected aggregated limits');
    nextEngine.agg.max_num_seqs = { value: 8, source: 'evaluated' };
    await renderButton({ engine: nextEngine });

    await act(async () => {
      resolveDownload({ blob: new Blob(['PK']), fileName: 'a.zip' });
    });
    await act(async () => {});

    expect(saveDeployDownload).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('The archive could not be downloaded');
  });

  it('abandons an in-flight download when the dialog is closed', async () => {
    vi.mocked(renderDeployArtifact).mockResolvedValue(artifact());
    let resolveDownload: (value: { blob: Blob; fileName: string }) => void = () => {};
    vi.mocked(downloadDeployArtifact).mockReturnValue(
      new Promise(resolve => {
        resolveDownload = resolve;
      }),
    );
    await renderButton();
    await openDialog();
    await act(async () => buttonNamed('Render artifact').click());
    await act(async () => buttonNamed('Download .zip').click());

    await act(async () => buttonNamed('Close').click());

    await act(async () => {
      resolveDownload({ blob: new Blob(['PK']), fileName: 'a.zip' });
    });
    await act(async () => {});

    expect(vi.mocked(downloadDeployArtifact).mock.calls[0][1]?.aborted).toBe(true);
    expect(saveDeployDownload).not.toHaveBeenCalled();
  });
});
