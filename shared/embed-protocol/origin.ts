import { z } from 'zod';

/**
 * Exact configured origin; never infer trust from a referrer or query string.
 *
 * Both sides of the embedded channel validate with this: the page checks the
 * origin it is told to trust, and the adapter checks the origin it will answer.
 */
export const httpsOrigin = z.string().refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  } catch {
    return false;
  }
}, 'Expected an exact HTTPS origin without path, credentials, query or fragment');
