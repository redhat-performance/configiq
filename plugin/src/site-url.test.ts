import { describe, expect, it, vi } from 'vitest';

import {
  bundlePublicPath, resolveSiteUrl, siteConfigUrl, validSiteUrl,
} from './site-url';

/**
 * One bundle serves every deployment, so the site is read at run time from a
 * file the chart mounts beside it. These tests pin the two things that make
 * that safe: only an exact HTTPS origin is accepted, and the file is always
 * fetched beside the bundle rather than from a host of the page's choosing.
 */
describe('validSiteUrl', () => {
  it('keeps an exact HTTPS origin', () => {
    expect(validSiteUrl('https://configiq.example')).toBe('https://configiq.example');
    expect(validSiteUrl('https://configiq.example:8443')).toBe('https://configiq.example:8443');
  });

  it('refuses anything that is not an exact HTTPS origin', () => {
    for (const value of [
      'http://configiq.example',
      'https://configiq.example/',
      'https://configiq.example/predict',
      'https://configiq.example?x=1',
      'https://user:secret@configiq.example',
      'https://',
      'configiq.example',
      '',
      '   ',
      null,
      undefined,
      42,
      {},
    ]) {
      expect(validSiteUrl(value), String(value)).toBeNull();
    }
  });
});

describe('siteConfigUrl', () => {
  it('resolves the file beside the bundle, on the dashboard origin', () => {
    expect(siteConfigUrl('https://dashboard.example/_mf/configiq/'))
      .toBe('https://dashboard.example/_mf/configiq/site.json');
  });

  it('treats a path without its trailing slash as a directory', () => {
    expect(siteConfigUrl('https://dashboard.example/_mf/configiq'))
      .toBe('https://dashboard.example/_mf/configiq/site.json');
  });

  it('refuses to guess when the bundle has no public path', () => {
    expect(() => siteConfigUrl('')).toThrow(/no public path/);
  });
});

describe('bundlePublicPath', () => {
  it('is empty outside a webpack bundle', () => {
    expect(bundlePublicPath()).toBe('');
  });
});

describe('resolveSiteUrl', () => {
  const ok = (body: unknown): typeof fetch =>
    vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;

  it('reads the site from the file beside the bundle', async () => {
    const fetchImpl = ok({ url: 'https://configiq.example' });
    await expect(resolveSiteUrl('https://dashboard.example/_mf/configiq/', fetchImpl))
      .resolves.toBe('https://configiq.example');
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://dashboard.example/_mf/configiq/site.json',
      expect.objectContaining({ cache: 'no-store' }),
    );
  });

  it('reports a file that is not served', async () => {
    const fetchImpl = vi.fn(async () => new Response('', { status: 404 })) as unknown as typeof fetch;
    await expect(resolveSiteUrl('https://dashboard.example/_mf/configiq/', fetchImpl))
      .rejects.toThrow(/returned 404/);
  });

  it('reports a file that names nothing usable', async () => {
    for (const body of [{}, { url: 'http://configiq.example' }, { url: 'https://configiq.example/x' }, []]) {
      await expect(resolveSiteUrl('https://dashboard.example/_mf/configiq/', ok(body)))
        .rejects.toThrow(/does not name an exact HTTPS origin/);
    }
  });
});
