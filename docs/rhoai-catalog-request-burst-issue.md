# Issue draft: catalog request duplication and misleading upstream errors

Status: recorded for Monday discussion; not published because GitHub issues
are disabled on `thameem-abbas/configiq`. No fix implemented.

## Observed behavior

The Janus embedded UI intermittently cannot populate its GPU selector.
`GET /api/catalog` returns:

```json
{
  "status": "failed",
  "error": {
    "code": "AISIM_INVALID_RESPONSE",
    "message": "AISimulators catalog is missing systems or models"
  }
}
```

## Evidence collected December 5, 2026

- Both public sites, `configiq.dev` and `configiq.io`, reported v0.5.2 at
  `a2e71cc8f36243add966f73daacff64f1cc2c1cf`, the fork's upstream base.
- A catalog read discovers simulators, then fetches models, systems, backends
  and networks for each. Two simulators produce nine upstream requests before
  any retries.
- `lib/hooks/useCatalog.ts:539` unconditionally resets the module-level
  `fetchPromise` when an effect starts with an invalid cache. Concurrent cold
  consumers can therefore discard the in-flight deduplication handle and start
  duplicate requests. This also exists in the upstream base.
- The client caches successful catalog results for ten minutes. Separate
  browser documents do not share this module-level cache.
- The server reader has no shared in-flight request deduplication or successful
  result cache. Responses advertise `s-maxage=600, stale-while-revalidate=3600`;
  actual shared-proxy caching on the public sites was not established.
- From the Janus web pod, a single catalog request succeeded. Three concurrent
  catalog requests produced two 502 responses and one response with a simulator
  marked unavailable.
- A bounded concurrent batch against the configured upstream,
  `https://aisimulators.configiq.dev`, produced nginx/1.20.1 HTML responses with
  HTTP 503 alongside successful catalog responses.
- `fetchJson` in `lib/api/catalog-server.ts` retries transient errors, then
  returns null on failure. Required catalog reads failing this way are reported
  as missing/invalid catalog data with HTTP 502, hiding the upstream 503.
- Individual checks of both public sites' `/api/catalog` endpoints returned
  HTTP 200 with both simulators available.

## Assessment

Concurrent request amplification and upstream burst-related 503s are reproduced.
Nginx rate or connection limiting is a leading hypothesis, not a confirmed
configuration finding. The public sites' deployed gateway routing and caching
remain unverified; do not attribute the difference to an internal route or cache
without inspecting those deployments.

This is separate from GPU capacity, OAuth token expiry and parallelism mapping.

## Proposed discussion / acceptance criteria

- [ ] Preserve a pending client fetch across concurrent cold consumers; clear
      it on settlement without allowing an older request to clear a newer one.
- [ ] Consider server-side single-flight reads and bounded successful-result
      caching, keyed by the relevant gateway/configuration.
- [ ] Define cache freshness, invalidation and partial-result behavior.
- [ ] Bound retry amplification and preserve upstream availability/error causes
      rather than reporting every exhausted read as an invalid catalog.
- [ ] Verify nginx limits and main-site gateway/cache configuration.
- [ ] Add regression coverage for concurrent cold consumers, stale-cache
      refresh, failed reads and upstream 503 classification.
- [ ] Verify the embedded UI can load its GPU selector reliably.
