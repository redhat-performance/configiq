import { z } from 'zod';
import { consolePath } from './tools';

// Only explicit intent can cross into the existing /recommend shared view.
// The site validates the link independently and owns all sizing defaults.
const intentSchema = z.object({
  model: z.string().max(200).regex(/^[\w.-]+\/[\w.-]+$/),
  isl: z.coerce.number().int().positive().max(131072).optional(),
  osl: z.coerce.number().int().positive().max(131072).optional(),
  ttft: z.coerce.number().positive().max(600000).optional(),
});

export type SizingIntent = z.infer<typeof intentSchema>;

export function sizingHref(model: string) {
  const parsed = intentSchema.safeParse({ model });
  return parsed.success ? customizeHref(parsed.data) : undefined;
}

function fields({ model, isl, osl, ttft }: SizingIntent) {
  const params = new URLSearchParams({ model });
  if (isl !== undefined) params.set('isl', String(isl));
  if (osl !== undefined) params.set('osl', String(osl));
  if (ttft !== undefined) {
    params.set('goal', 'latency');
    params.set('ttft', String(ttft));
  }
  return params;
}

export function customizeHref(intent: SizingIntent) {
  return `${consolePath('/recommend')}?from=playbooks&${fields(intent)}`;
}

export function sizingSearch(search: string): string {
  const params = new URLSearchParams(search);
  if (params.get('from') !== 'playbooks') return '';
  const intent = intentSchema.safeParse(Object.fromEntries(params));
  return intent.success ? `?v=1&${fields(intent.data)}` : '';
}
