# AGENTS.md — ConfigIQ

This file gives coding agents context about this project.
Read this before making any changes.

## What this project is

ConfigIQ is a web application for LLM inference sizing, GPU comparison, and
cost modeling. It runs as two environments: `configiq.dev` tracks the latest
commit and `configiq.io` tracks the latest release. Both use the AISimulators
REST API (server URL set via `AISIMULATORS_GATEWAY_URL`, e.g.
`https://aisimulators.configiq.dev`) for simulator-backed recommendations,
performance predictions, memory estimates, and capability catalogs.

## Tech stack

- **Framework**: Next.js 16 App Router + TypeScript
- **UI**: PatternFly v6 (Red Hat's design system) — no Tailwind, no shadcn
- **Charts**: PatternFly Victory Charts
- **Fonts**: Red Hat Display (headings, metrics), Red Hat Text (body), Red Hat Mono (numbers, code, labels)
- **Deployment**: Podman containers managed by systemd, behind nginx on IBM Cloud

## Documentation

**Essential reading:**

- **[docs/DESIGN_SYSTEM.md](docs/DESIGN_SYSTEM.md)** - Complete design system
  - Typography scale and font usage rules
  - Color palette and contrast requirements  
  - Spacing scale and layout patterns
  - Reusable component patterns (flip tiles, search, accordions, tour)
  - Animation guidelines and accessibility requirements

- **[docs/ARCHITECTURE_DETAILED.md](docs/ARCHITECTURE_DETAILED.md)** - System architecture
  - Component diagrams showing module relationships
  - Data flow visualizations
  - Inference engine internal architecture
  - API architecture and type system
  - Current integration status and roadmap

- **[docs/community-plugin.md](docs/community-plugin.md)** - Dashboard embedding map
  - How the site, plugin, protocol and charts fit together
  - Install order, capability gates and troubleshooting
  - Links to the browser contract, chart references and prerequisites

**Critical**: Follow DESIGN_SYSTEM.md for UI work and ARCHITECTURE_DETAILED.md for understanding how components interact.

## Project structure

```text
app/                    # Next.js App Router pages
  layout.tsx            # Root layout with AppShell
  page.tsx              # Homepage
  predict/              # Predict performance tool
  recommend/            # Recommend sizing tool
  kv-cache/             # KV Cache Calculator tool
  gpu-explorer/         # GPU Explorer tool
  hybrid-savings/       # Hybrid Savings tool
  routing/              # Routing Economics tool
  recipes/              # Recipes tool: matched to approved hardware; only where a dashboard offers it
  settings/             # App settings
  api/                  # Next.js API routes — same-origin proxies and app APIs
    recommend/          # POST — GPU sizing
    predict/            # POST — GPU performance
    memory/             # POST — memory breakdown
    gpus/               # GET — GPU catalog from AISimulators
    catalog/            # GET — combined systems/models/backends/network-fabrics catalog
    estimate/           # POST — compatibility alias for predict
    hf-config/          # GET — model config lookup against the configured hub
    capabilities/       # GET — which optional services this deployment configured
    health/             # GET — health check
    version/            # GET — build version and commit for e2e preflight
    costings/           # Proxies for the aicostings pricing service
    metrics/             # GET — application metrics
components/
  layout/
    AppShell.tsx        # Page shell with sidebar nav
lib/
  gpu-math/             # Legacy client-side GPU sizing — historical/fallback only
  api/                  # AISimulators API clients — source of truth for GPU math
  pricing/              # Cloud GPU pricing data
  hooks/                # useCatalog → /api/catalog, useCostings →
                        # /api/costings/* — both go through same-origin api/
                        # proxies (server-side gateway env), no direct external
                        # fetches from the browser
  utils/
    format.ts           # Number/unit formatting helpers
plugin/                 # Dashboard community plugin. Module Federation remote
                        # + Helm chart (plugin/chart) that serves and registers
                        # it. May import only shared/.
shared/embed-protocol/  # The channel, schemas and origin rule both sides of the
                        # iframe validate with
deploy/chart/           # Site chart: the Next.js site, its Route, the
                        # AISimulators service it sizes against and the pricing
                        # service it costs against with its Valkey store
docs/                   # Architecture docs and ADRs
public/                 # Static assets
services/               # Backend Python microservices (FastAPI), built as
                         # their own container images
  configiq-py/          # Shared Python library (import name: configiq):
                        # GPU systems catalog, OpenTelemetry + MCP wiring.
                        # Consumed by the services below as a uv path dependency.
  aisimulators/        # FastAPI boundary for AISim and BLIS simulator APIs
  aicostings/           # GPU + LLM pricing API (scrapes providers into Valkey)
  aimanifests/          # Read-only recipe matching and manifest review. Cluster-local,
                        # no write access; the hardware adapter is imported in one module
```

The `services/` tree is Python (FastAPI + uv), separate from the Next.js
frontend at the repo root. AISimulators wraps the aisim SDK for
AISim calculations and runs the pinned BLIS runtime for BLIS calculations.
See each service's `README.md` for details.

## Critical rules

1. **GPU math belongs in AISimulators** — never write sizing formulas inside
   React components. Components call `lib/api/` clients, which talk to the
   AISimulators REST API via the `app/api/` proxy routes. `lib/gpu-math/` is
   legacy client-side sizing kept for historical/fallback use only — do not
   add new formulas there.

2. **PatternFly only for UI** — do not install or use Tailwind, shadcn/ui,
   Material UI, or any other component library. PatternFly is the single
   source of truth for components and styling.

3. **App Router patterns** — use server components by default. Add `"use client"`
   only when you need browser APIs, state, or event handlers.

4. **TypeScript strict** — no `any` types. Define proper interfaces in the
   relevant lib file or component.

5. **Sentence case everywhere** — Red Hat brand standard. No title case in
   headings or labels.

6. **Follow the design system** — see [docs/DESIGN_SYSTEM.md](docs/DESIGN_SYSTEM.md) for typography, colors, spacing, components, and patterns. Don't invent new styles or components without checking the design system first.

7. **Field explanations live in "?" popovers** — put defaults, ranges, formulas,
   and computed-basis text in `FieldHelp` (or `Term` for glossary vocabulary)
   beside the label, not in a persistent paragraph under the control. Keep
   errors, empty/unavailable states, loading status, disabled reasons, and
   section-level methodology notes visible. See
   [docs/decisions/2026-12-03-field-help-popovers.md](docs/decisions/2026-12-03-field-help-popovers.md).

## Multi-simulator contracts

ConfigIQ can use more than one simulator. Keep simulator identity separate from
the serving engine being modeled:

- **`simulator`** identifies the implementation producing an estimate or
  recommendation (currently AISim or BLIS).
- **`backend`** identifies the serving runtime being modeled (for example,
  vLLM, SGLang, or TensorRT-LLM). Do not use `backend` to mean simulator, and
  keep the public request field named `simulator`.

Keep API and UI contracts simulator-neutral wherever the concept is shared:

- Prefer domain names such as `/memory`, `/networks`, and `networkFabric` over
  simulator-branded endpoint, field, state, or control names. A network fabric
  is a hardware/topology choice, not a simulator setting. Simulator-specific
  support belongs in capability metadata and documentation, not in the name of
  the physical resource.
- When a capability is available from only some simulators, say so explicitly
  in the API description and response. Include the actual `simulator` in
  results; do not make clients infer which implementation supplied optional
  fields. Read the current matrix from each service's README rather than
  assuming which simulator provides which endpoint.
- A requested simulator must either produce a result from that simulator or
  return an explicit unsupported/error response. Never silently substitute a
  different simulator. Clients should validate response provenance when a
  specific simulator was requested.
- Optional capability data must be represented as available/unavailable, with
  a reason when useful. Never fabricate memory, topology, transfer, or
  performance values to make simulator results look uniform.
- Treat topology values as user-visible assumptions. A default fabric must be
  named, shown in the UI, overrideable, and have documented null/omission
  semantics. Do not infer a P/D transfer bandwidth from a GPU's
  `inter_node_bw` unless the selected simulator's contract explicitly does so.
  In particular, AISim omitting `engine.kv_transfer` means no modeled P/D
  transfer delay; it does not imply a RoCE or InfiniBand default.

For UI and integration work:

- Keep simulator selection global in Settings, enforce supported simulator /
  inference-backend combinations there, and validate them again at the API
  boundary.
- Reuse shared page controls and result components (including the simulator
  badge). Do not reset unrelated user inputs or add simulator-specific page
  behavior merely because a different simulator is selected. Add a
  capability-specific control only when it represents a real workload or
  topology input, such as the fabric for a BLIS P/D request.
- Route browser requests through same-origin `app/api/` proxies. Keep simulator
  selection and capability handling in the API client/service boundary, not in
  duplicated sizing logic in React.

When adding or changing a simulator integration, update the service README and
OpenAPI contract, document supported and rejected request shapes, and test:
requested-simulator propagation, actual-simulator reporting, compatible
backend selection, optional-field availability, and unsupported requests with
no fallback. Treat the service-specific documentation as the source of the
current capability matrix rather than assuming all simulators support the same
features.

## Dashboard embedding

The public site stays anonymous and standalone. A deployment becomes embedded
only by listing dashboard origins in `CONFIGIQ_EMBED_ORIGINS` (server runtime,
comma-separated exact HTTPS origins; empty or unset means standalone).
`/api/integration` serves that list and the browser validates it with the same
schema.

- Deployment controls appear only after a validated capability reply from the
  framing dashboard. No reply, an unreadable `/api/integration`, or a top-level
  visit means no controls — never disabled placeholders.
- The page pins the origin that answered. Do not trust a referrer, query string
  or `window.parent` alone, and never send a deployment operation before a pin
  exists.
- The channel grants no cluster access. The plugin executes operations with the
  signed-in user's credentials through the dashboard's own `/api/k8s` proxy and
  re-checks authorization at review, submit and status.
- The iframe carries no credential. Do not add tokens, kubeconfigs or service
  accounts to the message protocol or to `/api/integration`.
- Both sides validate with `shared/embed-protocol/`. The site never imports
  `plugin/`; a protocol change must break both in one `tsc` run.
- The dashboard owns the navigation. `plugin/src/tools.ts` is one row per tool
  and `extensions.ts` derives its entry and route from that row; do not add a
  plugin header, menu or breadcrumb that duplicates the console's. The framed
  site hides its own chrome before the first paint (`data-framed`) and gives it
  back (`data-standalone-chrome`) when the console offers no entries —
  presentation only, never authority.
- A cross-tool link moves the console, not the frame, and only for a path the
  console offered after the capability reply (`navigation:offer`). Everything
  else stays inside the frame. Never widen the capability reply itself — it is
  validated strictly by sites that are already deployed. See
  [docs/decisions/2026-12-15-plugin-native-navigation.md](docs/decisions/2026-12-15-plugin-native-navigation.md).
- A framed page may start from the deployment's `embeddedDefaults` in
  `public/config.json` instead of the site defaults. Those are defaults only: a
  saved preference wins, the simulator and target catalogs decide whether a
  configured value exists, and the block grants no capability. Never move a
  capability flag into it.

## Generic frontend requirement

The Next.js frontend must stay simulator-generic. It may select a simulator and
forward explicit user intent, but it must not encode per-simulator defaults,
invariants, capability rules, or fallback behavior. Those belong in the
AISimulators REST API and its service tests, which are the single boundary
where simulator identity is allowed to change behavior.

Rules:

- Do not add `simulator === ...` branches in React components, hooks, or
  `lib/api/` adapters to decide requests, defaults, or display values.
- Send only values the user actually chose. When a contract has a default,
  omit the field and let the API resolve it.
- Read resolved values, capability flags, and provenance from the API response;
  do not recompute them in the browser.
- If a simulator cannot support a request, surface the API's explicit
  unsupported/error response. Never substitute values or another simulator to
  make the UI look uniform.
- Simulator-specific support (for example which backend versions, fabrics, or
  request fields are accepted) belongs in catalog/capability metadata and the
  service README/OpenAPI, not in frontend conditionals.
- Keep that rule in comments and tests too. Do not write a note that names a
  simulator and states what it accepts, needs, or rejects (for example
  `// AISim rejects fabric` or `// BLIS needs a fabric for P/D`): those
  facts change between releases and belong in the service documentation.
  Describe the capability instead (`// the catalog reports whether P/D needs a
  fabric`), and mount the fixture that declares the capability rather than
  giving another simulator that behavior. `lib/simulator-generic.test.ts`
  enforces this for comments under `app/`, `components/`, and `lib/` (outside
  the `lib/api/` service boundary).
- When a default or invariant moves to the service, add or update API and
  service tests. Keep frontend tests focused on forwarding intent and rendering
  the response.

Worked example: MoE/FFN width defaults. AISim validates
`tp * attention_dp * cp == moe_tp * moe_ep` even for dense variants of
MoE-capable families such as dense Gemma 4. The frontend used to derive
`moe_ep_size=1, moe_tp_size=tp` for AISim but not BLIS, and had to
special-case each disaggregated pool. That was simulator logic in the browser.
The correct split is:

- The adapter forwards `moe_tp_size` / `moe_ep_size` only when the user set
  them.
- The AISimulators service resolves the omitted pair per worker for AISim,
  including each disaggregated pool, and reports the resolved values
  (`moe_tp` / `moe_ep`, or `prefill_config` / `decode_config`).
- The UI renders the values it was told, instead of reconstructing the default.

## Shared views (deep links)

Every page with shareable inputs has a link contract in `lib/deep-links/`, and
three checks keep it honest. Do not route around them.

1. **Bind through the accessor table.** A page declares one row per contract
   field with `defineAccessors` and derives both directions — export and apply —
   from it with `useSharedView`. Adding a field to a contract is a compile error
   until the page binds it. Pages that spread `PROVENANCE_FIELDS` wrap their
   contract in `withProvenance`; `useLinkProvenance` owns that trio.
2. **Census what the page submits.** A new API request key needs an entry in the
   page's census in `lib/deep-links/request-census.test.ts`: either the link
   fields it derives from, or a reason a shared view cannot carry it. The audit
   reads the payload the page really sends.
3. **Register the page.** A new route needs a `PAGE_REGISTRY` entry in
   `lib/deep-links/registry.ts` — its contract and a golden-link snapshot, or a
   reason it has nothing to share. The registry test reads `app/`, so a new page
   cannot be added without answering the question.

Adding a contract field is additive: do not bump `LINK_VERSION`. Renaming,
removing, or reinterpreting one is a break: bump `LINK_VERSION`, keep reading
the previous version, and update the golden fixtures in the same commit.

Do not hand-write a page's builder or apply chain beside its accessor table:
the two directions drift apart again the moment they are separate. See
[docs/decisions/2026-11-16-shared-view-contracts.md](docs/decisions/2026-11-16-shared-view-contracts.md)
for why the enforcement looks like this.

## Commands

```bash
npm run dev        # Start dev server on localhost:3000
npm run build      # Production build
npm run lint       # ESLint
npm run type-check # TypeScript check without build
npm run test:e2e:embedded # Build, then serve the site inside a real dashboard origin
```

### Plugin releases

The plugin ships from its own tag, not with the site: a push to `main` that
touches `plugin/**` only rebuilds the moving `dev` image and publishes no chart,
so a dashboard install keeps its old bundle until `plugin-v*` is tagged. A
release bumps `plugin/package.json` and `plugin/chart/Chart.yaml` `appVersion`
together, bumps the chart `version`, merges to `main`, then tags the merge
commit `plugin-v<chart version>`. The workflow checks both pairs before it
promotes the image and publishes the chart. Full steps and the tag/`pullPolicy`
pitfalls are in
[docs/RELEASE_PROCESS.md](docs/RELEASE_PROCESS.md#plugin-and-chart-releases).

### Commits

Every commit must carry a `Signed-off-by:` trailer matching the committer
identity. Use `git commit -s` (or `git commit --amend -s` to fix an existing
commit).

### Adopted upstream commits

The dashboard plugin was adopted from Thameem Abbas's fork and merged, not
reimplemented. Pull from it with a merge so the upstream SHAs survive:

```bash
git fetch thameem
git merge --signoff --no-ff thameem/feat/rhoai-mode
```

Never rebase or cherry-pick those commits: rewriting their SHAs makes the next
pull replay the same work as new commits. See
[docs/contributing-guide.md](docs/contributing-guide.md#adopted-upstream-work).

### Pull request descriptions

The PR body must follow `.github/pull_request_template.md`. The
`Pre-merge - check contracts, templates` workflow runs
`scripts/check-pr-description.mjs`, which requires:

- a `## What changed` section with a non-empty one- or two-sentence summary
- a `## Checks` section containing every checklist item from the template,
  ticked — `npm run type-check`, `defineAccessors`, `lib/deep-links/registry.ts`,
  `LINK_VERSION`, and `Signed-off-by:`

Items are matched by the first backticked token, so the surrounding prose can be
reworded but the item must still be present and checked. Only add sections after
`## Checks`; a repeated `## Checks` heading is ignored, so a second one cannot
stand in for a defective first one. Run the check locally with
`PR_BODY="$(gh pr view <n> --json body -q .body)" node scripts/check-pr-description.mjs`.

## Typography & color (legibility rules)

Goal: high-contrast, readable text on white console surfaces. No faint gray
micro-text. These rules override PatternFly defaults where they are too light
or too small.

### Color
Define these as CSS custom properties in a global stylesheet and use them for
ALL text. Also override the matching PatternFly global tokens.

- Primary text   #151515  → --gc-text and --pf-t--global--text--color--regular
- Secondary text #3c3f42  → --gc-text-2 and --pf-t--global--text--color--subtle
- Caption (min)  #54585c  — lightest gray allowed; captions only
- Interactive    #0066cc  (links, buttons) → --gc-link and --pf-t--global--text--color--link--default
- Brand red      #ee0000  — LOGO ONLY. Never text, never buttons.

Contrast rule: body copy, descriptions, table/detail values, and constraint
rows must be #3c3f42 or darker. #54585c is only for short uppercase
captions. Never put a number, value, or explanation in a gray lighter than #54585c.

### Type scale (base 15px / line-height 1.5)
Fonts: Red Hat Display (headings + big numbers), Red Hat Text (body),
Red Hat Mono (numbers, code, eyebrow labels).

- Page title:        30px / Display / 700  (use `.gc-page-title`)
- Card title:        16px / Display / 600
- Big metric number: 32px / Display / 700
- Scenario value:    26px / Display / 700
- Body / description:14px / Text / 400 / Color--200
- Detail & mono values: 12.5–13px / Mono / Color--200  (NOT the lightest gray)
- Eyebrow label:     12px / Mono / 500 / uppercase / letter-spacing 0.06em / Color--200
- Smallest caption:  11.5px / Mono  — absolute floor, nothing smaller
- Units (GB, MB, ×): 13px / Text / 500, white-space: nowrap

### Hard limits
- No font-size below 11.5px anywhere.
- No uppercase label lighter than Color--200 (#3c3f42).
- letter-spacing on uppercase labels ≤ 0.08em.
- All number displays: font-variant-numeric: tabular-nums.

When PatternFly's default component text is lighter or smaller than the above
(e.g. DescriptionList term, helper text, table caption), override it to meet
these values rather than accepting the default.

## Interaction polish (Performance page specific)

The Predict performance page (`/predict`) has specific interaction patterns
that must be preserved:

- **Flip tiles** — result tiles flip on click/Enter to reveal formulas. Use
  opacity + rotateY (not bare backface-visibility) for robust cross-browser flip.
- **Count-up animation** — headline numbers animate from 0 on load with 750ms
  ease-out timing. Must respect `prefers-reduced-motion`.
- **Sparkline** — GPU tile shows GPUs-vs-concurrency mini line chart (SVG).
- **Glossary popovers** — every jargon term (KV cache, max_num_seqs, tensor
  parallel, GQA, worst-case context, range drivers, etc.) has a "?" icon with
  plain-language explanation in a popover.
- **Accordions** — six assumption sections, collapsed by default. Closed rows
  MUST show current values inline so users can read state without expanding.
- **Default-first flow** — show three key numbers immediately (weights, KV/req,
  GPUs) + cost; everything else is collapsed and editable.

See `design/preview.html` for the visual reference and `design/README.md` for
complete interaction inventory.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
