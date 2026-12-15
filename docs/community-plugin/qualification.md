# Community plugin acceptance criteria

[Roadmap](README.md) · [Current verification record](../embedded-deployment.md#verification-record)

These are proposed checks, not passing results. Record the versions, environment and observed outcome for each run. A dry-run proves admission only; a fixture cannot establish runtime behavior.

## Installation and isolation

Start from the [plugin chart](../../plugin/chart/README.md). Verify who owns the shared registration ConfigMap and its existing entries. Preserve unrelated registrations on install, upgrade, rollback and uninstall. Do not replace an existing registration without an explicit handover.

The [current build](../embedded-deployment.md#build-the-thin-plugin) embeds a site URL. To reuse one image digest across dashboards, evaluate public runtime configuration loaded relative to plugin assets. Validate exact HTTPS origins before starting the bridge. Keep secrets out of that configuration. Missing or invalid settings must not silently fall back to a public site.

Test two origins with the same digest and reject cross-instance messages. Separately load a baseline and an isolated test plugin together in a fresh browser. Check compiled remote names, chunk globals, routes, assets, area IDs and navigation IDs. A renamed registration alone does not isolate bundles. Verify rollback restores the original navigation.

## Hosted compatibility

Verify the hosted catalog for each target accelerator, including L4 where applicable. Check proxy and CA configuration, unavailable dependencies, unsupported shapes, evaluated replicas, model facts, router settings and [runtime version compatibility](../embedded-deployment.md#team-decision-pending-align-evaluated-and-deployed-vllm-versions). An unavailable service must not produce fabricated values or redirect to an unintended endpoint.

Distinguish hosted sizing from a disconnected installation. The latter needs a separate [artifact and model distribution plan](../embedded-deployment.md#air-gapped-installs).

## Team checkpoint

Use one shared build, at least three independent participants and one restricted-user live journey. Label fixtures clearly. Ask participants to:

1. Select a supported single-node configuration and explain the [hardware fit](hardware.md#hardware-fit).
2. Review the target project, model, runtime, resources and warnings. Exercise a refused mapping and an expired review with fixtures.
3. Confirm once. Distinguish submission, creation and readiness. Verify inference on the live deployment.
4. Reload the dashboard and find the serving in [Deployed with ConfigIQ](deployment.md#deployed-with-configiq). Open the exact native resource. Switch projects and verify isolation. After native removal, refresh and verify the entry disappears.

Test the dashboard shell at 1366×768 and 1920×1080 CSS pixels, then 4K at 100% and 150% scaling (3840×2160 at DPR 1 and 2560×1440 at DPR 1.5). Check dialogs, charts, labels, keyboard access and live light/dark theme changes. Record failed tasks and retest fixes on the same scenarios.

## Release evidence

Record the dashboard, KServe, simulator, serving image and plugin versions. Include restricted-user audit and denial, [recovery](cluster-api.md#durable-submission), inventory freshness, installation, native handoff and viewport results. Identify the upgrade owner and list excluded combinations.

Report [wide expert parallelism](hardware.md#wide-expert-parallelism) and [P/D](hardware.md#prefill-and-decode) by runtime, topology and fabric. A working aggregate deployment does not qualify either mode.
