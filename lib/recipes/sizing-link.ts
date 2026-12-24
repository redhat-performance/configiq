import { recommendLink } from '@/lib/deep-links/pages';

/** The sizing page, opened on a checkpoint, through the page's own link contract. */
export function sizingHref(checkpoint: string): string | undefined {
  return recommendLink.fields.model.safeParse(checkpoint).success
    ? recommendLink.build({ model: checkpoint })
    : undefined;
}
