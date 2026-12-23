# Community plugin acceptance criteria

[Roadmap](README.md) · [Current verification record](../embedded-verification.md#verification-record)

These are proposed checks, not passing results. Record the versions, environment and observed outcome for each run. A dry-run proves admission only; a fixture cannot establish runtime behavior.

## Installation and isolation

Start from the [plugin chart](../../plugin/chart/README.md). Verify who owns the shared registration ConfigMap and its existing entries. Preserve unrelated registrations on install, upgrade, rollback and uninstall. Do not replace an existing registration without an explicit handover.

The plugin reads its site from `site.json` beside the bundle at run time, so one image digest serves every dashboard. It validates an exact HTTPS origin before starting the bridge, and a missing or invalid value must not fall back to a public site. Keep secrets out of that file. Verify both properties against the released image, not only the source.

Test two origins with the same digest and reject cross-instance messages. Separately load a baseline and an isolated test plugin together in a fresh browser. Check compiled remote names, chunk globals, routes, assets, area IDs and navigation IDs. A renamed registration alone does not isolate bundles. Verify rollback restores the original navigation.

## Hosted compatibility

Verify the hosted catalog for each target accelerator, including L4 where applicable. Check proxy and CA configuration, unavailable dependencies, unsupported shapes, evaluated replicas, model facts, router settings and [runtime version compatibility](../embedded-verification.md#team-decision-pending-align-evaluated-and-deployed-vllm-versions). An unavailable service must not produce fabricated values or redirect to an unintended endpoint.

Distinguish hosted sizing from a disconnected installation. The latter needs a separate [artifact and model distribution plan](../embedded-deployment.md#air-gapped-installs). A disconnected install has to work with no internet at all: the images, the recipe catalog baked into the manifests service, and the hardware snapshot are all mirrored or mounted, and each dependency that is missing fails visibly with no public fallback. Test an install that has no route to the internet, and count every artifact it needs to mirror.

## Recovery and concurrency

A review is short-lived and held in one page. Test these cases, and record which resolve by name and digest comparison, as [proposed](open-questions.md#recovering-from-a-lost-response), and which would need more:

- two users reviewing at once in one project
- a restart before the create is sent
- a lost response after the create succeeds
- a replacement of the object with another UID
- revocation of access with a warm cache and a pending review
- a hardware snapshot that changes after review, which must refuse the stale review and show the new one

## One vocabulary across pages

Check that every page offering a manifest or a deployment uses the same controls and wording: **Deploy** on a framed page whose dashboard allows a deployment, **Download** wherever a manifest can be downloaded and a deployment is not offered, accessible names that contain the visible text, no control at all when neither applies, and no setting that turns them on. A framed page that cannot deploy but can download shows **Download**. Check the recipe pages against the sizing pages, not only against themselves.

## Team checkpoint

Use one shared build, at least three independent participants and one restricted-user live journey. Label fixtures clearly. Ask participants to:

1. Select a supported single-node configuration and explain the [hardware fit](hardware.md#hardware-fit).
2. Review the target project, model, runtime, resources and warnings. Exercise a refused mapping and an expired review with fixtures.
3. Confirm once. Distinguish submission, creation and readiness. Verify inference on the live deployment.
4. Reload the dashboard and find the serving in [Deployed with ConfigIQ](deployment.md#deployed-with-configiq). Open the exact native resource. Switch projects and verify isolation. After native removal, refresh and verify the entry disappears.

Test the dashboard shell at 1366×768 and 1920×1080 CSS pixels, then 4K at 100% and 150% scaling (3840×2160 at DPR 1 and 2560×1440 at DPR 1.5). Check dialogs, charts, labels, keyboard access and live light/dark theme changes. Record failed tasks and retest fixes on the same scenarios.

## Release evidence

Record the dashboard, KServe, simulator, serving image and plugin versions. Include restricted-user audit and denial, [recovery](#recovery-and-concurrency), inventory freshness, installation, native handoff and viewport results. Identify the upgrade owner and list excluded combinations.

Report [wide expert parallelism](hardware.md#wide-expert-parallelism) and [P/D](hardware.md#prefill-and-decode) by runtime, topology and fabric. A working aggregate deployment does not qualify either mode.
