import { z } from 'zod';

/** Exact configured origin; never infer trust from a referrer or query string. */
export const httpsOrigin = z.string().refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  } catch {
    return false;
  }
}, 'Expected an exact HTTPS origin without path, credentials, query or fragment');

export const integrationConfigSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('standalone') }).strict(),
  z.object({ mode: z.literal('rhoai'), dashboardOrigin: httpsOrigin }).strict(),
]);

export type IntegrationConfig = z.infer<typeof integrationConfigSchema>;

/**
 * Whether this deployment runs as the OpenShift AI dashboard integration.
 *
 * Read on the server, where the image's mode is configured. Evaluated answers
 * in this mode ask the service for the model facts a deployment review needs,
 * so the facts travel with the result instead of a second model lookup.
 */
export function rhoaiIntegrationEnabled(env: { CONFIGIQ_MODE?: string }): boolean {
  return env.CONFIGIQ_MODE === 'rhoai';
}

export function readIntegrationConfig(env: {
  CONFIGIQ_MODE?: string;
  CONFIGIQ_RHOAI_ORIGIN?: string;
}): IntegrationConfig {
  const mode = env.CONFIGIQ_MODE ?? 'standalone';
  return integrationConfigSchema.parse(mode === 'rhoai'
    ? { mode, dashboardOrigin: env.CONFIGIQ_RHOAI_ORIGIN }
    : { mode });
}
