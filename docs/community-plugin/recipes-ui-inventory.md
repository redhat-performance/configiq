# Recipes draft: what became of each behaviour

[Pull request 437](https://github.com/redhat-performance/configiq/pull/437) drafted a
Recipes experience that ran inside the dashboard plugin: a native page, a
read-only Python service and a chart. Its commits are merged here with their
history intact, and its work was kept. It was reshaped to fit the rest of the
project:

- The matching and review logic became the [aimanifests service](../../services/aimanifests/README.md),
  with its own tests, image and CI job.
- The page moves to the ConfigIQ site, so it works the same standalone and
  framed and shares the site's controls, design system and shared views. The
  plugin keeps only a tool entry and, in a later change, a relay.

This page is the ledger. Every behaviour of the draft is listed with where it
lives now, so that nothing is lost by the move and the site work has a checklist.
**Status** is one of:

- **Done**: ported into the service in this change, with tests.
- **Site**: to be built on the site (phase 4 of the [roadmap](README.md)). The
  draft's component and its tests are the reference.
- **Relay**: belongs to the plugin's relay (phase 3).
- **Dropped**: deliberately not carried over, with the reason.

## The service

| Draft behaviour | Status | Where it is now |
| --- | --- | --- |
| Releases grouped `exact`, `older`, `newer` against the installed release, compared numerically (3.10 is newer than 3.9); opt-in `include` for the other two | Done | `versions.py`, `?include=older\|newer` on `/recipes/options` and `/recipes/match` |
| A recipe whose release cannot be compared is not offered, and neither is another stack | Done | `versions.py`, `visible()` |
| Gallery cards counting distinct recipes and benchmark runs among visible entries, with the precisions and hardware seen | Done | `Recipes.cards()`, `/recipes/options` |
| Options carry the snapshot's labels, hardware classes (name, product, GPUs, nodes), projects, platform and capture time | Done | `/recipes/options` |
| One `revision` over catalog, snapshot, project and project list; a selection sent with another revision is refused | Done | `Recipes.revision`; refused as `snapshot_changed` |
| Project names must be DNS labels; a project outside the configured set is refused | Done | `project_mismatch`, `invalid_request` |
| Placement constraints in four forms (`nodeSelector`, `roleSelectors`, `requiredAffinity`, `roleAffinities`) given as YAML, anything else refused | Done | `parse_placement` |
| Every recipe for a model and class, suggested first, with the adapter's decision and reasons | Done | `/recipes/match` |
| A recipe is deployable only if suggested, live review is on, the project is allowed, the manifest verifies, the platform is an exact match and the release is one the adapter renders | Done | `Recipes.describe`. The hard-coded release became `DEPLOYABLE_TARGETS`, reported by `/capabilities` so no client carries a copy |
| The manifest is verified against its recorded digest before it is shown or its defaults read; one that fails keeps the screening reason and shows no YAML | Done | `describe()` |
| Editable deployment fields (name, model URI, display name, description) with defaults read from the manifest | Done | `customize.py`, `defaults` on each recipe |
| Edit rules: DNS-label name; URI with a scheme and no credentials, query or fragment, up to 2048 characters; display name up to 128; description up to 1024; no other field; no half-applied edit | Done | `customize.py`, `tests/unit/test_customize.py` |
| Changing the URI adds a warning to confirm it is the same checkpoint | Done | `Recipes.review` |
| Review calls the live inventory pinned to the hardware approval and the placement, and refuses on a blocked result | Done | `blocked` carries the reasons |
| After rendering, the manifest digest, catalog digest, binding and placement digests are cross-checked against what was screened | Done | Reported as `checks`, so the reviewer sees what ran, not only a refusal as `review_changed` |
| The edited manifest must round-trip through YAML to the same digest | Done | `review_changed` |
| A response is built with the manifest, YAML, changes, warnings and the evaluated revision | Done | The review object, plus `facts`, `checks`, `provenance`, `digest` and `reviewDigest` |
| Benchmark evidence projected with its qualifiers: harness, profile, tested platform, completeness, attribution, sweep points, reference concurrency | Done | `evidence.py`, `benchmarks` on each recipe |
| Request bodies limited to 32 KiB; responses never cached; handlers do not block each other | Done | `app.py` |
| Error bodies were `{message}` with 409 or 422 for any cause | Changed | Every refusal has a stable `code`, so the client no longer reads text to decide what to do |
| A blocked live review answered `200` with a `blocked` list | Changed | `409 blocked` with `details.reasons`, so a client cannot mistake it for a manifest |
| Routes `/options`, `/match`, `/review` on port 8081 | Changed | `/recipes/options`, `/recipes/match`, `/recipes/review` on port 8080, next to `/health` and `/capabilities` |
| Matching switched off when inputs were unusable by exiting | Changed | The service stays up and reports why in `/capabilities` |
| The Python ran from a ConfigMap on the adapter's image | Changed | A built image, linted and tested, with the adapter pinned to one release and imported in one module |
| `check-recipes.py`, a full-matrix check against a real catalog and export | Done | `python -m tools.check_catalog`, and its assertions as tests |

New in the service, not in the draft: the `facts` a reviewer must see (where the
weights come from, secrets the namespace must hold, whether the image is pinned,
the startup budget, maturity and evidence), `reviewDigest` to catch a change that
leaves the YAML identical, refusal of manifests that name a private pre-release
image, refusal of a snapshot in an unknown format, and the capability report.

## The chart

| Draft behaviour | Status | Where it is now |
| --- | --- | --- |
| Optional Deployment and Service beside the bundle, with a read-only filesystem, non-root, no extra capabilities | Done | `plugin/chart/templates/recipes.yaml` |
| The pod holds a token only for live review, as a named existing reviewer account; the chart grants no RBAC | Done | Asserted in CI by `plugin/scripts/check-recipes-chart.py` |
| `site.json` carries the namespace and Service name of the recipes service | Done | Kept. The relay reads it |
| Operator-supplied ConfigMap with the hardware export and the catalog | Changed | The export only; the catalog is in the image. A catalog in the ConfigMap is an opt-in override |
| Open review finding: scheduling (`nodeSelector`, `tolerations`, `affinity`) was not passed to the recipes pod | Done | Passed through and asserted |
| Open review finding: `imagePullSecrets` were not passed to the recipes pod | Done | Passed through and asserted |
| Restrict direct network access to the API server's proxy | Done | A NetworkPolicy, asserted present and non-empty |

## The page

The site's Recipes page is built together with the draft's author, with these as
its checklist.

| Draft behaviour | Status | Notes |
| --- | --- | --- |
| Model gallery: search over id, name, hub id and family; one match selects itself; an exact name or id selects | Site | |
| Model card: family initial with a per-family colour, Hugging Face link only for a well-formed repository id | Site | Keep the validation, and use the design system's colours instead of fixed ones |
| Counts: "N recipes · M benchmark runs" or "No benchmarks yet" | Site | |
| Approved hardware select, labelled by nodes, GPUs and product; chosen automatically when there is one class | Site | |
| Target project: a list when the service names projects, a free field for offline matching | Site | The list is intersected with the projects the user may create in, as the signed-in user |
| Placement constraints in a disclosure, with the class, platform, capture time and the labels the export captured; a marker when set | Site | |
| **Find recipes**, and a link to size another model | Site | |
| Switches to include older and newer releases, stored per browser, with a warning that newer recipes are inspect-and-download only | Site | Moves into the site's Settings, which the page reads. The draft kept it in the plugin, in a different origin from the framed site, so the two never agreed |
| Alerts: offline matching only; no approved hardware; no recipes for this release; no verified release in the export | Site | Read from the capabilities and options, not guessed |
| Results split into recommended and other, with counts and an alert when nothing is compatible | Site | |
| A back link to all models | Site | |
| Recipe card: decision label with colour, reasons prefixed by role, "unsupported on this release" for newer | Site | |
| **Quick deploy** only for a suggested, deployable recipe that is not newer; disabled for newer | Site | Becomes **Deploy** when framed. Standalone offers **Download** |
| **Download YAML** of the verified source manifest for a newer recipe; "No verified source manifest available" otherwise | Site | The service already withholds an unverifiable manifest |
| **Customize** opens sizing with the checkpoint | Site | Through the site's own shared-view link, validated by the sizing page. The draft translated a console query in the plugin, which is removed |
| **Recipe source** link: pinned to a 40-character revision, a `models/` path, no `.` or `..` segments | Site | Keep exactly this validation |
| Collapsed details: configuration, serving arguments, source manifest before adaptation, notes | Site | |
| Benchmark picker, one button per run, labelled by harness and profile ("GuideLLM 8k/1k", "AIPerf Agentx - 128k Context", unknown stays unspecified) | Site | |
| Hardware shown as "8 × H200"; "Tested on …" only when the run's platform differs; reference concurrency | Site | |
| Metric tiles for output tokens per second, first-token latency and inter-token latency, with `—` for a missing value | Site | |
| Sweep charts, only for runs that are not smoke runs and have more than two points; a gap for a missing point, not a line across it; values readable by assistive technology | Site | Use the site's chart library |
| Table of measurements by concurrency with failed requests | Site | |
| **Open review finding:** the completeness and attribution qualifiers were hidden for a run with no sweep, so an unproven configuration could show figures with no caveat | Site | Show the qualifiers whenever a run is shown, whether or not it has a sweep |
| Deployment settings dialog: name (63), namespace, model URI (2048) with a reminder that the model must be reachable from the namespace, display name (128), description (1024) | Site | The review dialog is shared with the sizing flow's, one screen for both sources |
| Review dialog: warnings, changes from the recipe, the YAML, then **Deploy to \<project>**, **Edit settings**, **Cancel**; editing after a review discards it | Site | Now also shows `facts`, `checks` and `provenance` |
| One action at a time: controls are disabled while a request is in flight | Site | |
| A failure is shown inline with the service's message | Site | Chosen by `code` |
| After creating, an alert with a link to the deployment in OpenShift AI | Dropped | The public site does not link to one product's console, and a framed page learns nothing it could link to without a new protocol message. The review's own status step reports the outcome |
| Plugin **Recipes** console entry, the Overview card and the `native` flag that excluded it from the frame's navigation offer | Dropped | The console entry and the Overview card are generated from the site's own tool list when the page exists. There is no native page, so no flag |
| Plugin **Settings** panel for the release switches | Dropped | See the Settings row above |

## The client

| Draft behaviour | Status | Notes |
| --- | --- | --- |
| The browser reaches the service through the dashboard's service proxy as the user, at the address in `site.json` | Done | `plugin/src/recipes.ts` does this, not the framed page, because the iframe holds no credential |
| Every response is validated with a schema before use | Done | `shared/embed-protocol/recipes.ts` carries the schemas, so both sides validate, and they are tested against the service's real responses |
| A review's manifest must be in the requested project, and must keep the requested name and model URI | Done | The relay, which holds the dashboard-side authority, checks this before the dry run, in addition to the service's own checks |
| The review is dry-run strictly under the user's credentials, kept for one use, and confirmed separately | Relay | The existing `review` and `submit` operations, unchanged |
| Before creating, the review is revalidated, and a changed hardware revision refuses even when the YAML is identical | Relay | `expectedReviewDigest` does this at the service |
| Creating the same review twice creates once | Relay | The existing operations, unchanged |

## The draft's tests

| Test | Where it goes |
| --- | --- |
| Review needs a dry run and a separate confirmation, and revalidates before exactly one create | Relay tests |
| A changed hardware revision blocks a create even with identical YAML | `test_recipes.py` (service), relay tests |
| A cross-project render is refused before Kubernetes is called | Relay tests |
| A changed URI is refused before the dry run | Relay tests |
| Only verified source YAML is offered, and deployment is disabled for newer targets | Site tests |
| The platform is shown once unless the run used another | Site tests |
| Runs are labelled by their own workload, unknown context stays unspecified | Site tests |
| An unavailable recipe explains why, offers sizing and never deployment | Site tests |
| An eligible recipe offers review and no invented sizing link | Site tests |
| Evidence links are pinned, traversal is suppressed and smoke data stays out of graphs | Site tests |
| The chart graphs measured points, exposes units, leaves a gap for a missing value, and draws nothing for no data | Site tests |
| Sizing hand-off passes only supported fields | The site's link contract tests |
