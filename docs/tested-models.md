# Tested-model pipeline

ConfigIQ's tested-model system turns measured inference results into
configuration-specific performance-envelope classifiers. The pipeline and its
source code live in this repository; `configiq-tested-models` is no longer the
production pipeline.

## Runtime contract

The pipeline produces one sanitized bundle containing:

```text
registry.json                 Webapp-facing pair and classifier metadata
dashboard/<pair-id>.json     Sanitized dashboard data
triton/<pair-id>/             Triton FIL model repositories
  config.pbtxt
  1/xgboost.json
```

The ConfigIQ container reads `registry.json` from `TESTED_MODELS_DIR`, which is
`/tested-models` by default. The deployment repository mounts the host bundle
at that path and mounts its `triton/` subdirectory at `/models` for Triton.
The webapp endpoints are `GET /api/tested-models`,
`GET /api/tested-models/dashboard/<pair-id>`, and
`POST /api/tested-models/classify`. The human-facing pages are `/tested-models`
and `/tested-models/<pair-id>`.

## Registry schema v2

`registry.json` separates three concepts that must never be conflated:

- **validated** — a pair has a trained classifier whose held-out test
  measurements clear the validation gate. Only validated pairs can emit a
  classifier verdict.
- **measured_no_envelope** — the pair has published measurements and dashboard
  graphs, but no classifier passes the gate. The graph stays available; the
  sizing pages show "measured, no validated envelope" and emit no verdict.
- **approved_no_data** — the model appears in `approvedModels` but has no pair in
  the registry. It is approved for measurement, not classifier-tested.

The validation gate requires at least 100 records, at least five concurrency
levels, test ROC-AUC ≥ 0.70, and test F1 ≥ 0.30. A failing pair retains its
measurements and graphs and records diagnostic reasons; it exposes no classifier
artifacts. The gate is published in the registry and returned by the API so the
UI and pipeline cannot drift.

Schema v1 registries remain readable during rollout. A v1 pair is treated as
validated only when its recorded test AUC and F1 clear the metric thresholds;
v1 carries no coverage summary, so it cannot claim the full gate.

### Coverage and feature categories

A v2 pair's `coverage` object records `records`, `concurrencyLevels`,
`concurrencyLevelCount`, the raw `backendVersions` for provenance, and the
measured `backends` (runtime families such as `vllm` or `sglang`). The
classify endpoint refuses to score a request whose backend family is not in
that list: it returns `no_measurements` with a reason instead of applying an
envelope trained on a different runtime. Bundles that predate `backends` are
treated as unknown and stay permissive.

Coverage also records `workloads` (each `{isl, osl, turns}`) and
`tensorParallelSizes`. Both are additive: a bundle that omits them is not
claiming the dimension was unmeasured, it predates the field. Support omits an
absent dimension rather than inferring it from the chart, the manifest, or the
GPU specification. A run whose upstream record stores `isl` or `osl` as zero
did not record its workload shape; it is not a measured zero-token workload.
Those rows are excluded from `workloads` and from envelope training instead of
widening the measured range down to 0. They stay in the published dataset as
provenance. A missing turn count is a single-turn run, matching how training
and the dashboard read it, so the measured shape is kept rather than hidden.

### Measured support

`POST /api/tested-models/classify` returns `support` beside the classifier
band. The band (`within_validated_range`, `near_validated_boundary`,
`outside_validated_range`) is the classifier's probability. `support` is the
distance from measured coverage and is computed from `coverage`, never from the
classifier score or a simulator name:

- `measured` — every recorded range contains the request.
- `near_extrapolation` — the request is outside at least one recorded range,
  or asks for an unmeasured set value such as a tensor-parallel width, but not
  far enough for `far_extrapolation`.
- `far_extrapolation` — concurrency, sequence length, or tensor parallel
  exceeds its measured maximum by more than 1.5×. A request below a measured
  minimum stays `near`: it asks for less work, not for a measured load the data
  cannot cover. A tensor-parallel width between two measured widths stays
  `near` too: it was never run, but it is not a larger load.
- `unknown` — the pair has no validated envelope, or no coverage to assess. It
  is not a passing range.

`drivers` names each dimension that missed, with the requested value and the
measured bounds. A backend-version family has no ordering, so its driver has a
null ratio. `distance` is the largest relative overshoot above a measured
maximum (0.5 means 50% above); it is 0 inside and null when no above-maximum
overshoot was quantified. A below-minimum gap stays on the driver, because its
ratio grows without bound as the request shrinks. `ranges` lists only ranges
the bundle records.
`exact_workload_measured` is true only when the request's ISL/OSL shape appears
in `workloads`; null means the bundle did not record workloads. The classify
request carries no turn count, so turn counts do not affect an exact match.

A live bundle built before `workloads` and `tensorParallelSizes` were added
assesses concurrency and backend version only. The pair page shows the ranges
the bundle records and says when a dimension was not recorded.

Support is throughput-based. It does not confirm that a TTFT, TPOT, or latency
target is met, and the feedback banner says so whenever the request carries one
of those targets.

### Measurement families

Rows come in two throughput families that must never be averaged together:

- **aggregate** — the run records a benchmark-level request rate in
  `measured rps` (present even when a failed run reports zero). Its
  `output_tok/sec` is the total output rate across all in-flight requests.
- **per_turn** — a multi-turn run also emits one window per turn. Those rows
  carry no `measured rps`, and their `output_tok/sec` is a single request's
  rate (about `1000 / tpot_median`).

Every public row carries `measurement_kind` so downstream consumers can tell
the two apart. Extraction fails when a row reports output throughput with
neither a benchmark rate nor a multi-turn marker, because guessing would
silently change every median that follows. Labels, coverage, and throughput
curves are fitted from aggregate rows only; per-turn windows stay in the public
dataset but never define an envelope.

### Dashboard schema v2

Each `dashboard/<pair-id>.json` payload has `schemaVersion: 2`. Its
`throughputCurves` array replaces the old `throughputLatencyByConcurrency`
series, which grouped rows by concurrency alone and therefore mixed workloads,
tensor-parallel widths, turn counts, backend configurations, and throughput
units into one median.

A curve is one fixed workload (`isl`, `osl`, `turns`), one `tp`, and one run
configuration identified by `sweepId`. The sweep id hashes the configuration
fields (backend and version, parallelism, quantisation, memory and sequencing
knobs, including the token budget `max_num_batched_tokens`) but not the
workload, TP, concurrency, or measured outcomes, so two points on a curve were
produced by the same run configuration. Each point
records the median `throughput`, its `throughputMin` / `throughputMax` spread,
the number of `observations`, and the median `latency`. `kneePoints` include
`turns` for the same reason.

The dashboard route rejects a payload whose `schemaVersion` is not `2` with
`409`, so an artifact set from a different release is reported as an
unsupported schema rather than rendered as an empty chart. It returns `404`
when a schema-v2 payload has no curve with any points.

`validate_artifacts.py` enforces the same contract for every pair that declares
a `dashboardPath`: the file must exist, be schema v2, name its pair, and carry
at least one curve with at least one numeric point. The classifier response
also reports `dashboard_available`, so the feedback banner never promises a
graph that the reader cannot draw.

`e2e/tested-models-dashboards.spec.ts` holds a deployed host to that contract:
every pair that declares a `dashboardPath` must serve a drawable payload, and
the pair page must draw the envelope instead of the unavailable notice. It runs
with the nightly and weekly dev suites and with the release sanity check, so a
bundle that lags the image fails a check rather than silently emptying the
charts.

The classifier's `version` feature is a backend-scoped major.minor family, not
a raw label. Training rows (`vLLM-0.24.0`) and runtime catalog versions
(`0.24.0`) both normalize to `vLLM-0.24`;
`sglang-0.5.18-recipe-latency-oriented` normalizes to `sglang-0.5`. Pooling
keeps a category dense enough to validate while preventing families from
different runtimes from colliding. Unrecognised or unresolved labels
(`current`, arbitrary build strings) become `unknown`.

ConfigIQ's `public/config.json` names approved models in `approvedModels`. The
pipeline accepts the retired `testedModels` name for older deployments, but
the frontend config no longer exposes it. The config list governs measurement
coverage; it is not evidence that a model has been classifier-tested. Tested
status comes from `registry.json` alone.

The deployment-owned `k2_horizon` vLLM model is separate from the generated
FIL bundle. It shares the Triton server but is not generated by these scripts.
The deployment-owned `qwen3_8b` model is a fallback and is normally unloaded.

## Data boundary

Ground-truth extraction runs only from an approved environment. The legacy API
extractor receives its source endpoint through `PERF_DATA_API_URL`; the GitHub
publisher reads the approved S3 aggregate with an OIDC read-only role. Neither
source location is written to published artifacts. Extraction removes run IDs,
UUIDs, MLflow identifiers, timestamps, raw runtime arguments, and other
administrative fields before publication. The S3 importer includes only models
in `public/config.json`'s `approvedModels` list, and only rows whose version is a
plain upstream vLLM release (`vLLM-<major>.<minor>.<patch>`). Productized Red
Hat AI Inference Server builds and pre-release labels are dropped, and the
import manifest records the kept and dropped counts.
The import keeps each selected run's overall summary (`turn_index` is blank)
and its available per-turn detail rows (`turn_index` starts at zero). For
matching published configurations at the same concurrency it selects the
newest run by GuideLLM start time before removing run identifiers. Published
configuration fields, concurrency, and turn index form the row identity.
Compare and classifier training consume only summary rows. Missing
effective vLLM settings are not inferred from blank CSV fields, so this
identity is limited to settings recorded by the source. The importer publishes
explicit `0`/`1` values for the ROCm AITER and AITER MoE switches, and the
explicit SiTUv2 mode (`0`, `1`, `auto`, `a4w4`, `a8w4`, or `a16w4`) when present
in `env_vars`; raw environment values and paths remain private. Configuration backfill from the
matching run logs remains separate.
When recorded in the aggregate or its explicit runtime arguments, pipeline and
data parallel sizes, separate prefill/decode TP sizes, MoE TP/EP sizes, and the
expert-parallel switch are also published. Missing values remain null; a
generic TP value is never copied into the prefill or decode TP fields. The
current aggregate records no prefill/decode TP, pipeline parallel size, or MoE
TP/EP sizes, although a few runs explicitly enable expert parallelism.

The scheduled GitHub Actions workflow consumes the public
`redhat-performance/configiq-performance-upstream-data` Hugging Face dataset.
It uploads only the sanitized registry/Triton/dashboard bundle as a workflow
artifact. Raw parquet files, source identifiers, and training work files are
not published by that workflow.

By default the workflow follows the dataset's default branch. The download step
resolves that mutable ref once to a full 40-character commit SHA, downloads only
that SHA, and records it in `dataset-manifest.json`; `registry.json` records the
same repository and revision under `dataset` so a deployed bundle can be traced
back to immutable input. Pass a commit SHA, branch, or tag to pin a build
explicitly (`--revision` on the script, or the `revision` input on the
`tested-models.yml` workflow dispatch).

That dataset is the upstream-only subset: it retains rows whose serving stack
is a plain upstream vLLM release and excludes productized Red Hat AI Inference
Server builds. It grows as new measurements are published, so a model can be
approved for testing without having a trained performance envelope yet. Do not
read absence from this dataset as "not tested".

`registry.json` lists every measured pair in this build, with its validation
status. It is a catalog of measured coverage, not the approved-model list. A
model can be approved for testing with no pair, and a pair can be measured
without having a validated envelope. Neither case is classifier-tested.

The workflow reads the repository variable `TESTED_DATASET_REPO` when it is set,
and otherwise falls back to the dataset above. Set it to move the pipeline to a
renamed or republished dataset without a code change.

The former `TESTED_DATASET_REVISION` repository variable is no longer read.
Builds follow the dataset automatically; use the workflow dispatch `revision`
input when a specific revision must be rebuilt.

## Production workflow

### 1. Publish ground truth

The GitHub workflow `.github/workflows/publish-performance-data.yml` downloads
the aggregate, prepares sanitized Parquet pairs, and compares their content
with the public Hugging Face dataset. It runs at 00:00 Monday in
`America/New_York` on the default branch, or manually through
`workflow_dispatch`. Scheduled publishing requires the GitHub repository
variable `PERFORMANCE_DATA_PUBLISH_ENABLED=true`; otherwise scheduled runs
only prepare and compare. A manual run on `main` publishes only when its
`publish` input is selected. Unchanged content is never uploaded.
The publisher requires nonblank concurrency and a turn index column. It allows
one row per combination of published configuration fields, concurrency, and
turn index. If any prepared model/GPU pair has fewer rows
than the current dataset, automatic publishing stops. Review the prepare job's row
counts, then select `allow_row_reduction` in a manual workflow run to publish
the reviewed reduction. The Compare page warns when a saved configuration link
cannot be resolved after a dataset refresh.

When an upload succeeds, the publish workflow dispatches `tested-models.yml`
with the new dataset commit SHA, so new ground truth retrains the classifiers
without a manual revision bump. The build workflow also runs on its Monday
09:17 UTC fallback schedule and on relevant code changes. It appends a
Markdown comparison of the new registry against the deployed registry (when
`https://configiq.dev/api/tested-models` is reachable) to the workflow job
summary, including added/removed pairs and validated-to-measured transitions.
That report is advisory: it never fails the build or installs the bundle.

Preparation applies the upstream-only version filter and refuses to publish when
the prepared set would delete pairs that exist only in the remote dataset. Run
the complete extraction if pairs are missing; pass `--allow-removal` only when
removing pairs is intentional. It also rejects distinct model/accelerator labels
that normalize to the same Parquet pair ID before writing either file. The
publisher checks upstream version and backend fields again before upload.

Hugging Face publishing runs from `redhat-performance/configiq` on `main` using
the workflow's repository-scoped configuration. No long-lived Hugging Face
credential is stored in GitHub. The AWS read-only role must trust the
repository's OIDC subject for `main`. If `TESTED_DATASET_REPO` points at another
dataset repository, configure an equivalent publishing identity there; the
workflow derives `HF_OIDC_RESOURCE` from that same variable so publishing and
dispatched builds target one repository.

The earlier API extraction path remains available from an approved data
environment:

From the approved data environment, extract and publish a sanitized dataset:

```bash
uv sync --group tested-models
export PERF_DATA_API_URL="https://<approved-data-source>"
uv run --group tested-models python scripts/tested_models/discover_data.py --accelerator H200
uv run --group tested-models python scripts/tested_models/extract_datasets.py
uv run --group tested-models python scripts/tested_models/publish_ground_truth.py
```

The publish workflow dispatches the tested-model build automatically with the
new Hugging Face commit SHA, so no revision variable needs updating. To rebuild
a specific published revision, dispatch `tested-models.yml` with its `revision`
input. If the data is published to a repository other than the default one
above, set the `TESTED_DATASET_REPO` repository variable as well. Do not commit
the dataset or its source configuration.

### Refresh the InferenceX comparison dataset

The same Monday 00:00 `America/New_York` workflow has an independent
`refresh-inferencex` job. It collects published InferenceX single-turn 8k/1k
measurements for models in `public/config.json`'s `approvedModels` list and
updates `redhat-performance/configiq-inferencex-comparison` only when the
measurements change. The InferenceX job does not use the S3 role.

Scheduled InferenceX publishing requires the repository variable
`INFERENCEX_PUBLISH_ENABLED=true`. On a manual run from `main`, select the
separate `publish_inferencex` input to refresh the snapshot. When it is the only
publish input selected, the S3 job is skipped. The job publishes only from
`main`. The deployed comparison app reads the snapshot through its server-side
configuration.

### 2. Build and validate the bundle

The repeatable build is `.github/workflows/tested-models.yml`. It runs the
regression tests, downloads the current dataset revision, creates grouped
leakage-safe splits, fits labels from training rows, trains XGBoost classifiers,
exports Triton FIL repositories, builds dashboard payloads for every measured
pair, and validates the registry. `build_dashboard.py` must run before
`build_registry.py`, because the registry requires a dashboard payload for each
pair it publishes.

Run the same sequence locally when debugging:

```bash
uv run --group tested-models pytest scripts/tested_models/tests -q
uv run --group tested-models python scripts/tested_models/download_ground_truth.py
uv run --group tested-models python scripts/tested_models/split_dataset.py
uv run --group tested-models python scripts/tested_models/label_data.py
uv run --group tested-models python scripts/tested_models/train_classifiers.py
uv run --group tested-models python scripts/tested_models/export_triton.py
uv run --group tested-models python scripts/tested_models/build_dashboard.py
uv run --group tested-models python scripts/tested_models/build_registry.py
uv run --group tested-models python scripts/tested_models/validate_artifacts.py
```

The generated bundle is under
`data/tested-models/stage6/registry/`. It is a build artifact and is ignored
by Git.

### 3. Install on hosts

Use the matching `configiq-deploy` checkout and its
`deploy-tested-models.sh` installer. The installer stages and atomically
replaces the host bundle at `/var/lib/configiq/tested-models`; it does not
rebuild the application image. After installation, it explicitly loads the
generated FIL models into Triton. A webapp restart is not required.

For a remote host:

```bash
./deploy-tested-models.sh \
  --host <host> \
  --ssh-key ~/.ssh/configiq-instance \
  --bundle data/tested-models/stage6/registry
```

Run the installer for each environment that should receive the new bundle.
Verify `GET /api/tested-models`, Triton `/v2/health/ready`, and the expected
FIL model states before considering the rollout complete.

## Classifier guarantees

Feature order, categorical vocabularies, numeric medians, and decision
thresholds are recorded in each model's metadata. Configuration groups are
assigned as a unit so repeated measurements cannot cross train/validation/test
splits. Throughput, latency, identifiers, runtime arguments, and other
measurements are excluded from classifier inputs to avoid leakage. So is
`request_type`: it described how a row was measured, not the serving
configuration being classified.

`split-summary.json` records, per version family, the rows and configuration
groups that landed in each split. Envelope labels are fitted on train and only
evaluated on validation and test, so if every aggregate configuration group
lands in a held-out split the script moves the smallest aggregate group into
train and records it as `aggregate_train` (`present`,
`moved_from_validation`, `moved_from_test`, or `no_aggregate_rows`). A pair
with no aggregate rows at all is skipped with that reason instead of stopping
the run. A family that only appears in one split
cannot be both learned and evaluated: the classifier is either blind to it at
inference or cannot score it on held-out data. The training report copies that
support into `version_support`, and records `selection_basis`
(`validation` or `train_fallback`) plus an explicit `validation_single_class` /
`test_single_class` warning when a split lacks both label classes. An empty
held-out split reports unavailable metrics instead of aborting the remaining
pairs. Those data
shape caveats are published as `diagnostics.warnings` for both validated and
measured pairs, while `diagnostics.reasons` stays a direct mirror of the
quality gate so a caveat is never mistaken for a gate failure.

### Decision boundary

A model's probability scale is not comparable across pairs, so each classifier
fits its own `within_region_probability` boundary instead of assuming one cut
fits every model. The boundary is chosen from out-of-fold scores: training rows
are scored by models that never saw their configuration group, and the cut that
maximizes out-of-fold F1 is adopted only when it also keeps precision at or
above 0.90, emits at least five positive predictions, and beats the default 0.85
cut by 0.02 F1. Otherwise the pair keeps 0.85 and records why in
`threshold_calibration.reason`.

Calibration fits on training rows only and hyperparameters are still chosen on
validation, so the held-out splits keep measuring a boundary they did not set.
The gate scores `test.f1` at the published boundary, and each model also records
the same held-out rows at the reference 0.85 cut in
`test_at_reference_threshold`, so the effect of moving the boundary stays
auditable. A lower boundary is not a weaker envelope: it is the same ranking
judged at a cut that the pair's own measurements support, and it may not fall
below the precision floor to buy recall.

The near-boundary band is derived from the confident one:
`uncertain_probability` is 80% of `within_region_probability`, capped at the
historical 0.50 so a pair that keeps the default boundary keeps its published
mid point. A classifier whose bands would cross would report every confident
result as "near", so the registry refuses to publish one.

Envelope labels are fitted from throughput, efficiency, latency, and curvature.
A run is an envelope failure when it completes no successful requests, reports
no throughput, or fails more than 5% of its attempted requests
(`errored / (errored + successful)`). Healthy measurements commonly report
about 1% client or overload errors while still producing a usable throughput
point; genuinely failed runs sit far above the ceiling. The ceiling is recorded
as `error_rate_ceiling` in `label-rules.json` and in each classifier's recorded
label rules. The 5% value separates the observed healthy and overloaded
regimes; it is not an SLO and does not make `within_tested_region` a latency
guarantee.

`legacy_mvp.py` remains only as a migration reference. It is not part of the
production build and must not be used to publish artifacts.

## Status and deep links

The tested-models index at `/tested-models` lists validated and measured-only
pairs, the active validation gate, and approved models without measurements.
Filters accept `?model=<modelId>` and `?system=<systemId>`.

Each pair has a canonical graph at `/tested-models/<pair-id>` with `#coverage`,
`#boundary`, `#metrics`, and `#prediction` anchors. Legacy `?pair=<pair-id>`
links redirect to the canonical route. The pair page is also a shared view: its
link selects the measured workload on the chart (`isl`, `osl`, `turns`, `tp`)
and may carry a prediction snapshot (`pred*` fields: workload, concurrency,
tensor-parallel width, replica count, pipeline-parallel width, predicted
throughput, verdict, confidence, backend, and serving mode). A
prediction-generated link leaves the
chart workload unset, so the destination picks an exact measured match when one
exists and its own default otherwise; it never opens an empty chart for a
predicted workload that was not measured. The snapshot is a description, not a
request: opening the link
plots the prediction and never re-runs a simulator, and the page labels it as
coming from the shared prediction. A multi-replica cluster total is not
compared as a percentage against one measured deployment; the page reports the
replica basis instead. A prediction that spans more than one pipeline stage is
not given a percentage gap either, because the measurements do not record a
pipeline size. New fields are additive, so `LINK_VERSION`
stays `1`. The sizing pages link problematic-input feedback to the exact
model/system pair:

- validated or measured-only pair: `/tested-models/<pair-id>`
- approved or measured model without a pair for that system:
  `/tested-models?model=<modelId>&system=<systemId>`

The classifier API returns `dashboard_href` and `boundary_href` for the same
locations, plus `support` beside the verdict. `support.level` is independent of
`confidence`: the classifier can be confident while the request is far from
measured coverage, and the banner reports both. When the prediction carries an
aggregate throughput, the sizing pages build the pair link with the snapshot
above so the reader sees their own point against the measured curve. The API
never substitutes a different simulator or classifier; a pair without a
validated envelope returns `measured_no_envelope` with no verdict and
`support.level: unknown`.
