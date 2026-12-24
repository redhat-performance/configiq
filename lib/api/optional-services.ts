/**
 * Which optional services this deployment is configured with.
 *
 * Read per request rather than at module load, for the same reason
 * `lib/assistant/config.ts` is: a deployment can add, move or remove a service
 * without a code branch, and tests can stub the environment.
 *
 * No public host is assumed when a variable is unset. An installation without a
 * pricing service has no pricing service — it is not a failed request to
 * somebody else's, and it must not quietly reach for one. Every call site
 * reports that as a reason the UI can show, rather than an empty result that
 * looks like a real absence of data.
 *
 * Server only: these variables are not `NEXT_PUBLIC_*`, so a component that
 * imported this module would read them as unset and under-report what the
 * deployment provides. Browser code reads `/api/capabilities` instead.
 */

import { assistantConfig } from '@/lib/assistant/config';
import type { Capabilities, ServiceAvailability } from '@/lib/api/capabilities';

export type { Capabilities, ServiceAvailability };

const AVAILABLE: ServiceAvailability = { available: true, reason: null };

/** A configured base URL without its trailing slash, or null when unset. */
function configuredBaseUrl(name: string): string | null {
  const value = process.env[name]?.trim();
  if (!value) return null;
  return value.replace(/\/+$/, '');
}

export function costingsGatewayUrl(): string | null {
  return configuredBaseUrl('AICOSTINGS_GATEWAY_URL');
}

/** The service that renders deployment artifacts, or null when unset. */
export function deployGatewayUrl(): string | null {
  return configuredBaseUrl('AIMANIFESTS_GATEWAY_URL');
}

export function hfHubBaseUrl(): string | null {
  return configuredBaseUrl('HF_BASE_URL');
}

export function costingsAvailability(): ServiceAvailability {
  if (costingsGatewayUrl()) return AVAILABLE;
  return {
    available: false,
    reason:
      'This deployment has no pricing service configured (AICOSTINGS_GATEWAY_URL is unset), '
      + 'so cloud rates, hardware costs and hosted-model prices cannot be fetched.',
  };
}

export function deployAvailability(): ServiceAvailability {
  if (deployGatewayUrl()) return AVAILABLE;
  return {
    available: false,
    reason:
      'This deployment has no service that renders deployment artifacts configured '
      + '(AIMANIFESTS_GATEWAY_URL is unset), so a manifest cannot be generated here.',
  };
}

/** Browsing the published recipe catalog needs the same service as rendering. */
export function recipesAvailability(): ServiceAvailability {
  if (deployGatewayUrl()) return AVAILABLE;
  return {
    available: false,
    reason:
      'This deployment has no recipes service configured (AIMANIFESTS_GATEWAY_URL is unset), '
      + 'so the published recipes cannot be browsed here.',
  };
}

export function hfConfigAvailability(): ServiceAvailability {
  if (hfHubBaseUrl()) return AVAILABLE;
  return {
    available: false,
    reason:
      'This deployment has no model-config source configured (HF_BASE_URL is unset), '
      + 'so a model whose configuration is not already loaded cannot be read.',
  };
}

export function inferencexAvailability(): ServiceAvailability {
  if (process.env.INFERENCEX_HF_TOKEN?.trim()) return AVAILABLE;
  return {
    available: false,
    reason:
      'This deployment has no InferenceX comparison data configured '
      + '(INFERENCEX_HF_TOKEN is unset), so measured third-party points cannot be shown.',
  };
}

/**
 * Everything the browser needs to decide whether to offer a feature, in one
 * response. `assistant` delegates to the assistant's own resolver so there is
 * one definition of when the question box works.
 */
export function capabilities(): Capabilities {
  const assistant = assistantConfig();
  return {
    costings: costingsAvailability(),
    deploy: deployAvailability(),
    hfConfig: hfConfigAvailability(),
    inferencex: inferencexAvailability(),
    recipes: recipesAvailability(),
    assistant: { available: assistant.enabled, reason: assistant.reason },
  };
}
