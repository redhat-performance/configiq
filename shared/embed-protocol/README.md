# Embed protocol

The channel between a dashboard console and a framed ConfigIQ page. Both sides
import this directory, and neither imports the other: the site must not depend
on `plugin/`, and the plugin must not build the site. A protocol change is
therefore one change that breaks both in a single `tsc` run.

The runtime behaviour is described in
[`docs/embedded-deployment.md`](../../docs/embedded-deployment.md); this page is
the message reference.

## Files

| File | Contents |
| --- | --- |
| `protocol.ts` | Channel name, message schemas, rendered-manifest and operation schemas, review TTL |
| `origin.ts` | The exact-HTTPS-origin rule both sides validate with |
| `config.ts` | `/api/integration` shape and the allow-list limits |
| `protocol.test.ts` | Accepted and rejected shapes for every message |

## Messages

All messages carry `channel: 'configiq.embed/v1'`. Every response is correlated
by the request's UUID; a mismatch is ignored.

| Message | Direction | When | Payload |
| --- | --- | --- | --- |
| `capabilities:request` | site → console | At load and every 15 s | `requestId` |
| `capabilities:response` | console → site | After the console resolves the user's permissions | `requestId`, `capabilities: { deploy: boolean }` |
| `navigation:offer` | console → site | Immediately after the reply, never inside it | `paths` (at most 32 site paths) |
| `plugin:identity` | console → site | Immediately after the reply, never inside it | `version` (the bundle's own version) |
| `navigate:request` | site → console | When a same-origin link targets an offered path | `path` |
| `deployment:request` | site → console | Review, submit or status | `requestId`, `operation` |
| `deployment:response` | console → site | After the dashboard's proxy answers | `requestId`, `result` or `error` |

`operation` is one of four strictly validated shapes:

- `projects` — list the projects the user may create in.
- `review` — dry-run the rendered object and return a single-use review ID.
- `submit` — create from a review the dashboard still holds; there is no
  "create this manifest" action.
- `status` — read conditions and the URL for the created UID.

## Rules to preserve

- **The capability reply is frozen.** It contains exactly
  `capabilities: { deploy: boolean }`. New console features travel in a separate
  message (as navigation and plugin identity did) so a deployed page that
  validates the reply strictly does not lose its handshake when a console is
  upgraded first.
- **No credentials, ever.** Messages carry an object to review or a result, not
  a token, kubeconfig, service account or cluster URL. The dashboard executes
  with the signed-in user's credentials.
- **Paths, not URLs.** `sitePathSchema` accepts an absolute path with no scheme,
  host, query, fragment, backslash or traversal. A console advertises the paths
  it can route; the site may only ask for one of those.
- **The first valid reply pins the origin.** Both sides check the exact origin,
  the frame or parent window and the schema. A message with a `requestId` must
  also match the one that asked; the navigation messages carry none.
- **A review expires.** `REVIEW_TTL_MS` is five minutes; submission consumes the
  review before the create call so a lost response cannot create twice.
- **No fallback.** A failed or absent capability answer means no deployment
  control, not a guessed origin or a different permission source.

## Changing the protocol

1. Prefer a new message over a new field in `capabilities:response`.
2. Update both sides and their tests in one change. A changed schema type
   breaks the other side at compile time; a changed runtime rule, such as the
   HTTPS check in `origin.ts`, does not, so review the tests as carefully as the
   types.
3. Update [`docs/embedded-deployment.md`](../../docs/embedded-deployment.md)
   and the message table above.
4. Run `npm test` (the root suite includes `protocol.test.ts`) and
   `npm run test:e2e:embedded` when the change affects the live seam.

The origin rule and configuration shape are also contract: an origin is
compared byte for byte, and a malformed `CONFIGIQ_EMBED_ORIGINS` value makes
`/api/integration` answer 503 rather than normalising it.
