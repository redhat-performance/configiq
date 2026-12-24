# Release Process

## Overview

ConfigIQ uses semantic versioning with git tags to version the UI and its
container images. The image build workflows are stored in this repository under
`.github/workflows/`.

The deployment contract consists of eight container images:

- `ghcr.io/redhat-performance/configiq` (Next.js webapp)
- `ghcr.io/redhat-performance/aisimulators` (GPU sizing / estimation API)
- `ghcr.io/redhat-performance/aicostings` (GPU / LLM pricing API)
- `ghcr.io/redhat-performance/aimanifests` (read-only recipe matching and manifest
  review, installed by the plugin chart; carries the published recipe catalog as of
  its build)
- `ghcr.io/redhat-performance/configiq-mcp` (MCP gateway for the assistant)
- `ghcr.io/redhat-performance/configiq-fleet` (in-cluster upgrade Job for the
  site release; see [Keeping a cluster current](kubernetes-install.md#keeping-a-cluster-current))
- `ghcr.io/redhat-performance/tritonserver` (FIL classifiers; carries the
  assistant's vLLM runtime)
- `ghcr.io/redhat-performance/configiq-plugin` (dashboard community plugin
  bundle; released by its own tag, not with the site images)

Keep the image versions compatible when releasing the frontend and services.
The dashboard plugin has its own chart and version sequence; see
[Plugin and chart releases](#plugin-and-chart-releases).

`build.yml` builds five of them; `tritonserver.yml` builds the Triton image and
`plugin.yml` the bundle. The `configiq-mcp` image is built by the matrix leg
named `mcp-gateway` and the fleet image by `configiq-fleet`, so read a leg's
`image:` value rather than its `name:` when auditing this list. `configiq-fleet`
has no port, so its smoke test runs the entry point's `--version`.

## Creating a Release

A site release is a version bump merged to `main`, then a signed tag on the
merge commit. The tag builds the images; the hosts pick them up by themselves.

1. **Bump the version in one commit** on a `release/vX.Y.Z` branch (use `-s`):

   | File | Change |
   | --- | --- |
   | `package.json`, `package-lock.json` | `npm version patch --no-git-tag-version` (or `minor`, `major`) |
   | `deploy/chart/Chart.yaml` | `appVersion` to the release; `version` only when the chart itself changed |
   | `deploy/fleet/Chart.yaml` | `appVersion` to the release (it names the `configiq-fleet` image and must equal the site chart's) and `version` to the next fleet chart version |

   The UI tests run from the commit a host reports, so anything the release
   needs to pass them (a test fix, for instance) must be merged before this
   commit, not after the tag.

2. **Merge the pull request, then create and push a signed git tag** on the merge
   commit. Name the merge commit's SHA (shown on the merged pull request) rather
   than relying on the checked-out branch, which may still be the release branch
   (replace `vX.Y.Z` with the release version):
   ```bash
   git fetch origin
   git tag -s vX.Y.Z -m "Release vX.Y.Z" <merge-commit-sha>
   git push origin vX.Y.Z
   ```
   The `-s` flag creates a signed tag for release verification. The `-m` flag provides the tag message.

3. Build, publish, and deploy the images using the workflows in
   `.github/workflows/build.yml` and `.github/workflows/tritonserver.yml`.
   A release tag builds matching tags for the six `build.yml` images:
   - `ghcr.io/redhat-performance/{configiq,aisimulators,aicostings,aimanifests,configiq-mcp,configiq-fleet}:X.Y.Z`
   - `ghcr.io/redhat-performance/{configiq,aisimulators,aicostings,aimanifests,configiq-mcp,configiq-fleet}:latest`

4. **Confirm the release site rolled.** The release hosts follow `:latest` with
   `podman auto-update` and do not move at the same moment. The version checker
   the e2e workflows use reads the public name until three answers in a row agree
   and exits 75 (not "still waiting") if that build is not the expected one, so
   while the previous release is still serving it fails within seconds. Retry it
   until the new build is the stable one. `EXPECTED_COMMIT` must be the full
   40-character SHA: a shorter value is ignored, and the check then accepts
   whatever is stable.
   ```bash
   sha=$(git rev-parse vX.Y.Z^{commit})
   ok=0
   for attempt in $(seq 20); do
     PLAYWRIGHT_BASE_URL=https://configiq.io EXPECTED_COMMIT=$sha REQUIRE_MATCH=1 \
       node scripts/check-deployed-version.mjs --stable 3 --interval 5 --timeout 60 && { ok=1; break; }
     sleep 30
   done
   [ "$ok" = 1 ]
   ```
   The `.dev` site follows `:dev`, so it already runs the merge commit. Checking
   each host and its containers, rather than the public name, is done from the
   deployment repository (`configiq-deploy`).

5. **Run the release sanity workflow** (`ui-release-sanity`, a manual dispatch) and
   wait for it to pass. It tests the deployed commit, so it fails if a host is
   still serving the previous build; see
   [UI_E2E_TESTING.md](UI_E2E_TESTING.md#when-a-case-fails) when it does not
   pass. The scheduled Saturday run repeats it.

### A site release and the plugin

A site release does not need a plugin release. The plugin ships from its own tag
(below), and a site tag neither builds nor requires one. Cut a plugin release only
when `plugin/**` or `shared/embed-protocol/**` changed since the last
`plugin-v*` tag:

```bash
git diff --stat "$(git describe --tags --abbrev=0 --match 'plugin-v*')" HEAD -- plugin shared/embed-protocol
```

No output means the published bundle is current. The protocol only grows by
additive messages, so a bundle and a site of different releases keep working
together; a page ignores a message it predates.

## Version Display in UI

The sidebar footer shows:
- **ConfigIQ build**: version (from git tag, via `NEXT_PUBLIC_GIT_VERSION`) and
  short commit (via `NEXT_PUBLIC_GIT_COMMIT`)
- **Every simulator**: label, version, and git commit, from `GET /simulators`,
  in that endpoint's order. Versions use the leading `v` the upstream projects
  tag releases with. Each simulator reports the commit of the artifact this
  image runs: AISim's comes from the SDK wheel's direct-URL release tag; BLIS's
  from the `BLIS_COMMIT` build arg. `revision` is null when the artifact does
  not report a commit, and the footer then shows the version only.

The footer lives in `components/layout/AppShell.tsx` and reads simulator identity
from the catalog API, so adding a simulator needs no footer change.

## Container Tags

When the `build.yml` images are released together, they carry the same tag set:

- **`latest`** - Most recent tagged release (release-tracking; the `configiq.io` host follows this)
- **`dev`** - Latest commit from `main` (commit-tracking; the `.dev` host follows this)
- **`X.Y.Z`** - Specific version tags
- **`sha-<12>`** - The tested image for that commit, promoted after the build
  starts its candidate and polls its health path. Only a healthy container is
  promoted, so a broken image never moves `latest`, `dev`, or a version tag.
- **`sha-<12>-<run>-<attempt>`** - This run's candidate, built and tested before
  any tag above moves. The run id keeps two builds of one commit, such as the
  push to `main` and the release tag created on it, from replacing each other's
  candidate before promotion. A failed candidate stays published for inspection
  or a manual rollback.

The Triton image workflow is path-filtered for `services/tritonserver/**`. The
image starts from the standard `nvcr.io/nvidia/tritonserver:26.09-py3` image so
the FIL backend remains available, then installs vLLM `0.33.0` into an isolated
site directory. That vLLM is what the assistant's model server runs; Triton
itself serves FIL only. Build validation checks FIL, vLLM, and native K2
architecture support.

The two-host tag model (`.dev` → `:dev`, `.io` → `:latest`) is implemented in
the `configiq-deploy` repo; `podman auto-update` on each host polls whatever tag
its running containers use, so the per-host tag is the only lever.

## Container Registry

Published containers:

- https://github.com/redhat-performance/configiq/pkgs/container/configiq
- https://github.com/redhat-performance/configiq/pkgs/container/aisimulators
- https://github.com/redhat-performance/configiq/pkgs/container/aicostings
- https://github.com/redhat-performance/configiq/pkgs/container/aimanifests
- https://github.com/redhat-performance/configiq/pkgs/container/tritonserver

## The recipe catalog and the hardware adapter

The `aimanifests` image fetches the recipe catalog that Inference Playbooks
publishes while it builds, so **two builds of the same commit can carry different
catalogs**. The image's `/capabilities` reports the catalog revision. CI passes
that revision to the build so a new catalog is never masked by a cached layer, and
the build fails, with no fallback, if the catalog is unreachable, does not match
its provenance, comes from a modified tree or fails its digests. A release rebuilds
with whatever is published at that moment. To ship a particular catalog, pass
`--build-arg CATALOG_REVISION=<sha>`.

The plugin chart's `recipes.image` names an image tag or digest and has no default.
A release's `X.Y.Z` tag is the one to name. The plugin's own `plugin-v*` tags do not
move it.

The service pins the hardware adapter to one release asset with its hash in
`services/aimanifests/pyproject.toml`. To move to a newer adapter, change the pin,
update `DEPLOYABLE_TARGETS` in `tools/api_service/hardware.py` to the releases that
adapter renders, and run the service tests, where the golden snapshot fails first if
the adapter's snapshot format changed. Details are in the
[service README](../services/aimanifests/README.md#the-adapter-seam).

## Bumping the simulation SDK

The `aisimulators`, `aicostings` and `aimanifests` services install the **aisim** SDK from the
Red Hat `redhat-performance/aisim` fork's GitHub Release assets — not PyPI. (The
fork was named `redhat-performance/aisimulate` until upstream renamed the
project; GitHub redirects the old name, which older release tags still pin.)
The distribution is named `aisim`, and the services import its canonical
`aisim` / `aisim_core` packages (`aisim_core` directly for sizing; `aicostings`
indirectly via `configiq.systems` for the GPU catalog; `aimanifests` for the
generator and model facts its deployment renderer uses). Upstream keeps
`aisimulate` / `aisimulate_core` only as compatibility aliases, and some
submodules no longer exist under them, so do not import through the aliases.
Each service lists one requirement per
Linux architecture, referenced by **exact download URL** rather than
`name==version`, because the wheels are published only via the fork's Release
(never PyPI); a direct URL forces pip to install that exact artifact. The
requirement name must match the wheel metadata (`aisim @ …/aisim-<version>-…whl`),
or the install is rejected.

Both requirements carry markers so the resolver picks one per target:
`…x86_64.whl ; platform_system == 'Linux' and platform_machine == 'x86_64'` and
`…aarch64.whl ; platform_system == 'Linux' and platform_machine == 'aarch64'`.
The wheels are `manylinux_2_28` `abi3` builds, so a host needs Linux with glibc
2.28 or newer and CPython 3.11 or newer to install one. Hosts that match
neither marker — macOS (including Intel, which reports `x86_64`) and Windows —
skip the SDK, and musl-based Linux (Alpine) matches the marker but cannot
install a manylinux wheel; all of those must use the container.

To move to a new SDK build, update both `aisim @ …` wheel URLs — keep them
**identical in all three files** — in `[project.dependencies]`, then regenerate each
`uv.lock` (`uv lock`):

1. `services/aisimulators/pyproject.toml`
2. `services/aicostings/pyproject.toml`
3. `services/aimanifests/pyproject.toml`

`services/scripts/check-aisim-pins.py` runs in CI and fails when the services pin
different wheels, naming the one that differs, so a partial bump cannot merge.

The URLs point at specific `deploy-api-v<version>+<hash>` release assets (the
`+` in the tag is URL-encoded as `%2B`); never the rolling `deploy-api-latest`,
so rebuilds are reproducible. The wheels are produced by the fork's
`deploy-api-wheels.yml` workflow on its `deploy/api` branch, which builds
`manylinux_2_28_x86_64` and `manylinux_2_28_aarch64` and refuses to publish
unless both are present. Bump every URL in the same commit whenever the
release changes, so the services and the architectures never drift.

`deploy/api` is deleted and recreated for each SDK bump rather than merged
forward: start from the upstream `main`, then merge the open upstream pull
requests the service still depends on (read their heads from
`refs/pull/<n>/head`, never from a branch that backs the pull request) and the
fork-only `feat/deployment` workflow, then force-push `deploy/api` to the fork.
Drop a carried change once upstream merges it. Everything stays in the fork:
nothing is pushed to the upstream remote, and the pull request branches are not
updated. Run the SDK's tests with the `pytest` range its `pyproject.toml` pins;
a newer pytest breaks the SDK's `monkeypatch` isolation and fails dozens of
memory-estimation tests that pass on the pinned range.

> **Note:** the 0.15 wheel pulled a large JAX/optimization dependency stack
> (jax, jaxlib, optax, google-vizier, tfp-nightly) in as base dependencies. From
> 0.16 those are optional extras upstream, so the locks no longer carry them and
> both service images shrink accordingly. Nothing in the services imports them.

After bumping the SDK, rebuild the `aisimulators` and `aimanifests` images before
assuming the new model configs are live. Each fetches its own copy of the configs
the SDK reads. BLIS does not read the wheel's model configs: it prices only models
in the pinned blis-catalog, so an SDK model absent from the catalog is an
explicit unsupported response rather than a build-time import. BLIS is carried
by `aisimulators` only.

## Bumping BLIS

BLIS comes from the upstream multi-arch release image
`ghcr.io/inference-sim/blis:<tag>`, pinned by tag and index digest. The
Containerfile copies `/usr/local/bin/blis` from it, so the image carries exactly
the binary upstream published and no Go toolchain is involved. v0.26.0 carries
every report the adapter reads, including `blis version --json`
(inference-sim#2693), `blis catalog list` (#2695), the per-pool memory on the
run's Result (#2694), the chip board power (#2696), and the version and catalog
document schemas (#2763, #2764). BLIS v0.19 embeds its catalog and coefficient
registry, so the Containerfile clones no data tree at all: the API reads the
same facts from the binary with `blis catalog list --json`, and the image cannot
pair a binary with a different build's catalog:

| Argument | Upstream |
|---|---|
| `BLIS_IMAGE` | the published release image, tagged `vX.Y.Z` |
| `BLIS_IMAGE_DIGEST` | the release's multi-arch index digest; the pull resolves it for the build's platform, so the tag alone cannot move the pin |
| `BLIS_VERSION` | the release without the leading `v`, reported by `/simulators`. The release image is built without VCS stamping, so its binary names no release; the image's OCI labels and the pin's digest are what prove it |
| `BLIS_COMMIT` | the commit the release tag points at, matching the image's `org.opencontainers.image.revision` label. The binary embeds no revision, so the image states it |

`services/aisimulators/scripts/smoke_blis_pin.py` runs in the
`aisimulators API — lint and test` CI job on every pull request. It pulls the
pinned `image@digest` with `docker` or `podman` (or `$CONTAINER_ENGINE`),
extracts the binary, and reads it the way the adapter does: it checks the
image's OCI `version`/`revision` labels against the pin, then `blis version
--json` (build identity when the binary states one, each engine's modelled
release and roles), `blis catalog list --json` (models, chips, fabrics, and chip
board power), one catalog-backed prediction, and one disaggregated prediction
that reports memory for both pools. When the build publishes the catalog
document schema, the gate also runs `blis schema validate catalog` on that
report. Run it locally
from `services/aisimulators` with `uv run python scripts/smoke_blis_pin.py`
before opening a pin-bump pull request; `--binary` checks an already-extracted
binary instead of pulling the image again, and that binary has to state the
release itself because no image labels are checked. The gate proves the pinned
artifact still answers the adapter. It does not build or start the service image
and does not touch a deployment; steps 4 and 5 below cover those.

That gate runs on an amd64 host, so it reads the amd64 half of the index: the
`aisimulators API — arm64 image` CI job builds the same Containerfile natively
on an arm64 runner, starts it, and checks the container is `aarch64` with a
working `blis`, `kustomize`, and SDK import. Both halves of the pinned index are
therefore exercised on every pull request, and the arm64 job is one of the
required checks that gate a merge (see `scripts/required-checks.mjs`).

The pin is v0.26.0, not the newest release. The v0.26.1, v0.26.2 and v0.26.3
release images do not start: their binary was built from a file list
(`go build … main.go`), so it carries no module build information and the
start-up pin check added in v0.26.1 refuses it ("the binary carries no module
build information"). `blis version --json` exits non-zero on them, which the
image build, the smoke gate and `/simulators` all depend on. Before moving the
pin past v0.26.0, run `blis version --json` from the candidate image; the smoke
gate fails the same way.

To move to a new BLIS build:

1. Resolve the release image's multi-arch index digest and put the tag and
   digest in `BLIS_IMAGE` and `BLIS_IMAGE_DIGEST`; set `BLIS_VERSION` to the
   release without the leading `v`. The release image is built without VCS
   stamping, so its binary reports no release: the build proves the binary runs
   and its reports parse, and the smoke gate proves the image's OCI
   `version`/`revision` labels against the pin. The tag alone cannot move the
   pin because the pull resolves the digest. `/simulators` shows the release
   (`v`-prefixed) beside the pinned commit.
2. Set `BLIS_COMMIT` to the commit the release tag points at (`git rev-parse
   vX.Y.Z`): the binary embeds no revision, so this is the only source for the
   git commit the footer shows. It has to match the image's
   `org.opencontainers.image.revision` label, which the smoke gate checks. The
   default `BLIS_COMMIT` may be omitted, because the service resolves the
   default build's commit; any other build without a commit reports no revision.
3. Update `DEFAULT_BLIS_RELEASE`, `DEFAULT_BLIS_VERSION`, and
   `DEFAULT_BLIS_COMMIT` in `tools/api_service/blis/runtime.py`. Do not add an
   engine-version table: the build reports the release its kernel prices, and
   the adapter forwards it.
4. Rebuild the image and confirm the new binary reports the build:
   `/usr/local/bin/blis version --json`, `blis catalog list --json`, then
   `GET /simulators` and `GET /backends?simulator=blis`.
5. Exercise a catalog-backed request end to end (`GET /models?simulator=blis`,
   then a BLIS `/predict` for a listed model) so a catalog/binary mismatch fails
   before deployment.

BLIS never fetches at run time, so its catalog and registry must be baked into
the binary. The binary's own `catalog list` report is the only source of BLIS
support facts: model graphs, chips, and fabrics.


## Plugin and chart releases

The dashboard plugin ships on its own schedule, from its own tag. A
`plugin-v*` tag never builds a site release, and a site tag never rebuilds the
plugin.

Two versions move independently:

| File | Field | Meaning |
| --- | --- | --- |
| `plugin/chart/Chart.yaml` | `version` | Chart version; must equal the tag after `plugin-v` |
| `plugin/package.json` | `version` | Bundle version |
| `plugin/chart/Chart.yaml` | `appVersion` | Bundle version the chart selects when `image.tag` is empty |

The workflow checks two pairs before it promotes anything: the release tag must
equal `Chart.yaml` `version`, and `appVersion` must equal
`plugin/package.json` `version`. The chart version and the bundle version are
separate sequences and need not match. It publishes the bundle image under the
bundle version, then publishes the chart. Publishing the chart first would
release an install whose default image does not exist.

The fleet chart (`deploy/fleet`) ships with the site release, not with the
plugin. Its `appVersion` names the `configiq-fleet` image and must equal the site
chart's `appVersion`, because `build.yml` publishes every image under one tag;
its `version` moves when the chart itself changes. It is installed from a
checkout of the tag, so it needs no publishing step — and `release`-channel
upgrades clone the same tag for the site chart they apply. A cluster where the
plugin release is installed also follows the newest `plugin-v*` tag for it;
that tag, not a merge, is what carries a plugin fix to it.

A fleet with `selfUpgrade.enabled` moves itself to the newest site tag, so a
site release is also a fleet release for those clusters. It can do that only
while the new chart asks for no more permission than the old one granted:
Kubernetes refuses the rest. When a release changes
`deploy/fleet/templates/rbac.yaml`, say so in the release notes, and rerun
`deploy/fleet/bootstrap.sh` on each cluster once. Do not release a change to the
fleet script or image without `scripts/fleet-update.test.mjs` passing: a broken
updater cannot repair itself.

A push to `main` that touches `plugin/**` or `shared/embed-protocol/**` only
builds a candidate and moves the moving `dev` tag; it publishes no chart and no
version tag. That is why a merged plugin fix does not appear in a chart-based
install until a release is cut: the site can redeploy on every commit, but the
frame's own code only reaches the dashboard through the plugin image the chart
selects (or, on a `dev`-channel fleet install, through the `dev` bundle the
updater pins). Either way the Dashboard samples its
registration at start-up, so restart it once the bundle has moved:

```bash
oc -n redhat-ods-applications rollout restart deploy/rhods-dashboard
```

To cut a plugin release:

1. In one signed commit, bump the bundle version in `plugin/package.json` and
   `plugin/chart/Chart.yaml` `appVersion` to the same value, bump
   `plugin/chart/Chart.yaml` `version` to the next chart version, and update
   everything that states the chart version, so the tagged checkout (which the
   workflow packages) is already correct:
   - the "Versions and release" table in `plugin/README.md`;
   - the `--version` pins in `docs/embedded-deployment.md`,
     `docs/kubernetes-install.md`, `plugin/README.md`, `plugin/chart/README.md`
     and `deploy/chart/templates/NOTES.txt`; find them all with
     `grep -rn --exclude-dir=node_modules -- '--version 0\.' docs plugin deploy`.

   Merge that commit to `main`.
2. Tag the merge commit by its SHA, as for a site release, `plugin-v<chart version>`
   (for example `plugin-v0.1.4`), and push the tag. The workflow refuses the release when the
   tag and `version` disagree, or when `appVersion` and the bundle version
   disagree.
3. The workflow builds a `sha-<12 commit characters>` candidate for
   `linux/amd64` and `linux/arm64`, smoke-tests each half on a runner of that
   architecture, then promotes the digest under the bundle version and publishes
   the chart only after the image exists.
4. Upgrade with the chart (its default image is `appVersion`), roll the
   dashboard so it re-reads the registration, and hard-reload the browser: the
   Module Federation remote entry is cached per origin.

`dev` is the only tag that moves. An install that tracks it must pull it rather
than reuse a node's cached copy (`image.pullPolicy=Always`), or pin a digest;
otherwise restarting the pod after a `dev` rebuild keeps serving the old
bundle.

A release image is not tied to a site: it reads the site from the `site.json`
its chart mounts, so the public, dev, lab and air-gapped deployments install the
same published image and differ only in `siteUrl`. After changing the image, the
`siteUrl` or `community-plugins-config`, roll the dashboard: it samples the
ConfigMap and proxies `/_mf/configiq` at start-up.
Upgrade and rollback details are in
[`plugin/chart/README.md`](../plugin/chart/README.md); the capability model and
troubleshooting are in
[`docs/community-plugin.md`](community-plugin.md).

## Deployment

Deployment is handled by the `configiq-deploy` repo (rootless Podman + systemd
quadlets + nginx on IBM Cloud VMs). The `.dev` hosts follow `:dev`; the `.io`
hosts follow `:latest`. The Triton quadlet is pinned to an immutable GHCR
digest, and the same image digest is used by the K2 prefetch script.

Every image exposes `GET /api/version` with the version and git commit it was
built from, plus the instance hostname and boot time of the process answering.
The live e2e workflows read it, check out that commit before running, and pin
the build rather than one host of it. The dev nightly and weekly workflows also
sample the answering process before and after every case, so a commit change or
a case whose after sample came from a process that started while it ran marks
the run as in transit; it is cancelled and re-dispatched once instead of
failing. Release sanity has no per-case classifier: it checks that the build
before and after the suite is the same, so a commit change or an unreachable
host fails the run, while a same-commit restart alone neither aborts nor fails
it. After deploying a release, trigger the **Release sanity (configiq.io)**
workflow; the daily and weekly full matrices run against `.dev` by design.

To pull an image manually:

**Production** (`:latest`):
```bash
podman pull ghcr.io/redhat-performance/configiq:latest
```

**Development** (`:dev`):
```bash
podman pull ghcr.io/redhat-performance/configiq:dev
```

## Tested-model bundle releases

Tested-model classifiers are data artifacts, not container-image contents. The
`tested-models.yml` workflow builds a sanitized bundle from the ground-truth
dataset's current default branch (resolved to an immutable commit SHA) and
uploads it as a workflow artifact. The publish workflow dispatches that build
when it uploads changed data; manual dispatches can pin a `revision`. Follow
[`docs/tested-models.md`](tested-models.md) to publish ground truth, reproduce
the build, and install the bundle with `configiq-deploy/deploy-tested-models.sh`.

Install the bundle independently on each host. The installer atomically
replaces `/var/lib/configiq/tested-models` and explicitly loads the generated
FIL models into Triton; do not rely on repository polling alone when Triton is
running in explicit model-control mode. The deployment-owned K2 and Qwen
models are separate from the generated bundle.

## Rollback

To roll back, deploy a previous tagged version (do so for all five images so
they stay in the version lockstep they shipped in):
```bash
podman pull ghcr.io/redhat-performance/configiq:X.Y.Z
```

A `sha-<12>` tag names the tested image for each commit, which is the one to
use when the previous good image was a `main` commit rather than a release. It
points at the last build of that commit to pass its smoke test, so a rebuild of
the same commit replaces it; this run's own tested image stays under
`sha-<12>-<run>-<attempt>`.
