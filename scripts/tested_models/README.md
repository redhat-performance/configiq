# Tested-model automation

This directory is the replacement home for the tested-model research pipeline.
It will generate datasets, leakage-safe train/validation/test splits, Triton
classifier artifacts, registry metadata, and dashboard payloads.

The end-to-end data contract and host deployment procedure are documented in
[`docs/tested-models.md`](../../docs/tested-models.md). This README focuses on
running the scripts and tests.

## Setup

From the repository root, install the shared Python automation environment with
uv:

```bash
uv sync --group tested-models
```

The group is defined in the root `pyproject.toml`. The local
`requirements.txt` is retained for CI or environments that use pip instead of
uv.

Set the source endpoint outside the repository when running extraction:

```bash
export PERF_DATA_API_URL="https://<approved-data-source>"
uv run --group tested-models python scripts/tested_models/discover_data.py --accelerator H200
```

The endpoint is never written to discovery or dataset manifests. Future source
adapters can use the same pair and parquet contracts without exposing their
connection details.

The generated parquet files are local build inputs and are git-ignored. The
extractor writes only classification-relevant identity, workload, serving
configuration, precision, prefix, reliability, throughput, and latency
columns. The S3 importer retains whole-run summaries and per-turn detail rows,
removes identical source records, and selects the newest run when the published
workload and serving setup match. Published configuration fields, concurrency,
and `turn_index` distinguish rows. Compare and classifier training consume
summary rows only. Where private source variants have the same published
settings and concurrency, only the newest run is kept. These fields do not
establish equality of unrecorded effective vLLM settings. Two explicit ROCm
AITER switches and the SiTUv2 MoE mode are also extracted into separate columns.
The `runtime_args` and `env_vars` columns are searchable JSON strings containing
recorded settings with reviewed scalar values. Settings with unreviewed or unsafe
values, such as paths or credentials, and unrelated environment variables are
omitted. These columns are part of configuration identity. They do not capture
defaults that the source did not record. Run IDs, UUIDs, MLflow IDs, timestamps,
raw argument and environment values, and other administrative fields are dropped
before parquet is written. The recorded `guidellm_version` is retained so
benchmark rows show which workload generator version produced them.
Additional serving fields (`pp`, `dp`, `tp_prefill`, `tp_decode`,
`moe_tp_size`, `moe_ep_size`, and `enable_expert_parallel`) are retained only
when explicitly recorded in source columns or runtime arguments; missing
values remain null.
The publisher rejects missing concurrency or `turn_index` and duplicate
combinations of published configuration fields, concurrency, and turn index.
A row reduction in any published pair
requires an explicit `--allow-row-reduction` after review; the scheduled
workflow does not set that flag.

`legacy_mvp.py` is retained temporarily as a migration reference from the
former `configiq-tested-models` repository. It must not be used to publish
production artifacts because it contains placeholder knee labeling, row-level
validation, and Python pickle outputs.

The production pipeline is implemented incrementally by the scripts that follow in this directory:

```text
discover_data.py       # Find available model/hardware ground truth
extract_datasets.py    # Write normalized parquet datasets
split_dataset.py       # Create immutable grouped data splits
label_data.py          # Generate labels and knee metadata
train_classifiers.py  # Train and evaluate Triton-compatible models
export_triton.py       # Export validated classifier artifacts
validate_artifacts.py  # Verify bundle and schema integrity
build_registry.py      # Generate the tested-model registry
build_dashboard.py     # Generate dashboard data
compare_registry.py    # Summarize a new bundle against the deployed registry
audit_coverage.py      # Report coverage, validation status, and preset gaps
```

The scripts are intentionally kept independent of the ConfigIQ web runtime.
Internal extraction is run only from an approved environment; GitHub Actions
consumes the public Hugging Face dataset at a resolved immutable revision.

The repeatable GitHub workflow is `.github/workflows/tested-models.yml`. It
downloads the public `redhat-performance/configiq-performance-upstream-data`
Hugging Face dataset, generates all artifacts, and uploads only the sanitized
registry/Triton/dashboard bundle. Raw parquet, split data, source identifiers,
and training work files are not uploaded by the workflow.

By default the download follows the dataset's default branch and resolves it to
an immutable 40-character commit SHA. Pass `--revision` to pin a build:

```bash
uv run --group tested-models python scripts/tested_models/download_ground_truth.py \
  --revision e45d9e1114b2d029fdca0db7bfe7873a0f5286af
```

The `tested-models.yml` workflow exposes the same value as its `revision`
dispatch input. The publish workflow dispatches that build automatically after
it uploads changed ground truth, so no repository variable needs updating.

To publish a new sanitized ground-truth revision after running extraction from
the approved source environment:

```bash
uv run --group tested-models python scripts/tested_models/publish_ground_truth.py
```

## Coverage audit

`audit_coverage.py` reads a downloaded manifest and a built registry and prints
a Markdown report: per-pair records, concurrency range, measured workload
shapes, tensor-parallel widths, gate reasons, plus which approved models and
workload presets have no measured pair or shape. It trains nothing and writes
nothing unless `--output` is given, so it is safe to run against a published
bundle when deciding what to measure next.

```bash
uv run --group tested-models python scripts/tested_models/audit_coverage.py
```

## Stage 5: performance envelope classifiers

Run the complete leakage-safe pipeline from the repository root after
`download_ground_truth.py` has populated `data/tested-models`:

```bash
uv run --group tested-models python scripts/tested_models/split_dataset.py
uv run --group tested-models python scripts/tested_models/label_data.py
uv run --group tested-models python scripts/tested_models/train_classifiers.py
uv run --group tested-models python scripts/tested_models/export_triton.py
uv run --group tested-models python scripts/tested_models/build_dashboard.py
uv run --group tested-models python scripts/tested_models/build_registry.py
uv run --group tested-models python scripts/tested_models/validate_artifacts.py
```

Outputs are written below `data/tested-models/stage5/` and
`data/tested-models/stage6/registry/` (and are ignored by Git): grouped parquet
splits, labeled rows, XGBoost JSON models, metadata, a complete Triton bundle,
and the generated registry. The split seed is explicit and configuration
groups are assigned as a unit, so repeated measurements cannot cross splits.
Label thresholds and statistics are fitted from training rows only. Model
selection uses validation rows; the test metrics are computed once after
selection. Pairs with a single training class are reported and skipped.

Each classifier also fits its own within-boundary from grouped out-of-fold
training scores, because one probability scale does not fit every pair. The
fitted boundary must keep out-of-fold precision at or above 0.90 with at least
five positive predictions and beat the default 0.85 cut by 0.02 F1; otherwise
the pair keeps 0.85 and records why. The gate scores test F1 at the published
boundary, and `test_at_reference_threshold` records the same rows at 0.85 so the
move stays auditable.

`build_registry.py` emits schema v2 with an explicit validation gate: at least
100 records, five concurrency levels, test ROC-AUC >= 0.70, and test F1 >= 0.30.
A passing pair is `validated` and gets its Triton artifacts copied into the
bundle. A failing or untrained pair is `measured_no_envelope`: it keeps its
dashboard payload and coverage metadata but exposes no classifier artifacts and
must never emit a verdict. `validate_artifacts.py` enforces both contracts and
also accepts legacy schema-v1 registries during rollout.

The feature schema is recorded in each metadata file, including categorical
vocabularies, numeric medians, feature order, and the pair's decision
thresholds. Only configuration and derived memory-pressure fields are features;
throughput, latency, identifiers, runtime arguments, MLflow fields, and other
measurements are excluded from classifier inputs. The internal source API may
contain operational identifiers and runtime strings; extraction drops them
before writing the sanitized parquet files published to Hugging Face.
