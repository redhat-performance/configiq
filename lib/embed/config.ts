import {
  embedConfigSchema, MAX_EMBED_ORIGINS, type EmbedConfig,
} from '../../shared/embed-protocol/config';
import { httpsOrigin } from '../../shared/embed-protocol/origin';

/**
 * Whether any dashboard is attached to this deployment.
 *
 * This is a cheap "is an allow-list configured at all" check, for decisions
 * that only need to know whether embedding exists — not for trust. Granting
 * trust reads the strict parse in `readEmbedConfig`, which refuses a malformed
 * entry instead of quietly shrinking the list.
 */
export function embeddingEnabled(env: { CONFIGIQ_EMBED_ORIGINS?: string }): boolean {
  return (env.CONFIGIQ_EMBED_ORIGINS ?? '').trim().length > 0;
}

/**
 * The origins from `CONFIGIQ_EMBED_ORIGINS`, a comma-separated allow-list.
 *
 * Empty or unset means standalone. Every entry must be an exact HTTPS origin:
 * a path, credentials, a query, a wildcard or a trailing slash is a
 * configuration error, not a value to normalise away, because the browser
 * compares origins byte for byte when it decides who may drive deployment.
 */
export function readEmbedConfig(env: {
  CONFIGIQ_EMBED_ORIGINS?: string;
}): EmbedConfig {
  const configured = (env.CONFIGIQ_EMBED_ORIGINS ?? '')
    .split(',')
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0);

  if (configured.length === 0) return { mode: 'standalone' };
  if (configured.length > MAX_EMBED_ORIGINS) {
    throw new Error(`CONFIGIQ_EMBED_ORIGINS lists more than ${MAX_EMBED_ORIGINS} origins.`);
  }
  const dashboardOrigins = configured.map(entry => httpsOrigin.parse(entry));
  if (new Set(dashboardOrigins).size !== dashboardOrigins.length) {
    throw new Error('CONFIGIQ_EMBED_ORIGINS names the same origin twice.');
  }
  return embedConfigSchema.parse({ mode: 'embedded', dashboardOrigins });
}
