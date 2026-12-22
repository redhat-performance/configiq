import { describe, expect, it } from 'vitest';

import {
  capabilityResponseSchema, navigateRequestSchema, navigationOfferSchema, pluginIdentitySchema,
  sitePathSchema, CHANNEL,
} from './protocol';

describe('site paths', () => {
  it('accepts a page path inside the framed site', () => {
    for (const path of ['/', '/docs', '/validation/scorecard', '/docs/user-scenarios']) {
      expect(sitePathSchema.parse(path)).toBe(path);
    }
  });

  it('refuses anything that could address another origin or page state', () => {
    for (const path of [
      '', 'docs', 'https://example.com', '//example.com', '/..', '/docs/../settings',
      '/docs#section', '/docs?tab=2', '/docs\\..\\settings',
    ]) {
      expect(sitePathSchema.safeParse(path).success).toBe(false);
    }
  });
});

describe('navigation request', () => {
  it('carries a path and nothing else', () => {
    const request = { channel: CHANNEL, type: 'navigate:request', path: '/predict' };
    expect(navigateRequestSchema.parse(request)).toEqual(request);
    expect(navigateRequestSchema.safeParse({ ...request, href: 'https://example.com' }).success)
      .toBe(false);
    expect(navigateRequestSchema.safeParse({ ...request, path: 'https://example.com' }).success)
      .toBe(false);
  });
});

describe('capability reply', () => {
  const reply = {
    channel: CHANNEL,
    type: 'capabilities:response',
    requestId: 'd1e5f0a4-0000-4000-8000-000000000001',
    capabilities: { deploy: true },
  };

  it('keeps the shape every deployed site already validates', () => {
    expect(capabilityResponseSchema.parse(reply)).toEqual(reply);
    // A deployed site validates `capabilities` strictly: adding navigation to
    // the reply would fail its handshake and hide deployment until it was
    // upgraded too. Navigation travels in its own message instead.
    expect(capabilityResponseSchema.safeParse({
      ...reply, capabilities: { deploy: true, paths: ['/'] },
    }).success).toBe(false);
  });
});

describe('navigation offer', () => {
  const offer = {
    channel: CHANNEL,
    type: 'navigation:offer',
    paths: ['/', '/docs'],
  };

  it('lists the paths the console has an entry for', () => {
    expect(navigationOfferSchema.parse(offer)).toEqual(offer);
    expect(navigationOfferSchema.parse({ ...offer, paths: [] })).toEqual({ ...offer, paths: [] });
  });

  it('refuses a path that is not one of its own', () => {
    for (const path of ['https://example.com', '//example.com', '/docs#x', '/docs?x=1']) {
      expect(navigationOfferSchema.safeParse({ ...offer, paths: [path] }).success).toBe(false);
    }
    expect(navigationOfferSchema.safeParse({ ...offer, extra: true }).success).toBe(false);
  });
});

describe('plugin identity', () => {
  const identity = {
    channel: CHANNEL,
    type: 'plugin:identity',
    version: '0.3.0',
  };

  it('names the bundle that is running', () => {
    expect(pluginIdentitySchema.parse(identity)).toEqual(identity);
  });

  it('refuses anything that is not a single version token', () => {
    for (const version of ['', '0.3.0 extra', '0.3.0\n', 'x'.repeat(65)]) {
      expect(pluginIdentitySchema.safeParse({ ...identity, version }).success).toBe(false);
    }
    expect(pluginIdentitySchema.safeParse({ ...identity, extra: true }).success).toBe(false);
  });
});
