import { z } from 'zod';
import { httpsOrigin } from './origin';

/**
 * What this deployment tells the browser about itself.
 *
 * `standalone` is the public site: no dashboard is attached and no parent frame
 * is trusted. `embedded` lists the dashboard origins this page will answer; the
 * list, not a heuristic, is the whole trust decision, so one deployment can
 * serve several dashboards at once.
 *
 * The browser validates this shape with the same schema the route serves it
 * with, so a malformed answer cannot switch a site into embedded mode.
 */
export const MAX_EMBED_ORIGINS = 16;

export const embedConfigSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('standalone') }).strict(),
  z.object({
    mode: z.literal('embedded'),
    dashboardOrigins: z.array(httpsOrigin).min(1).max(MAX_EMBED_ORIGINS),
  }).strict(),
]);

export type EmbedConfig = z.infer<typeof embedConfigSchema>;
