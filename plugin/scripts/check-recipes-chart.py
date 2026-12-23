#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Assert what the plugin chart renders for the recipes service.

`helm lint` checks a chart's shape, not its output. These are the properties a
chart edit can quietly lose and only a cluster would report, and each one is a
safety property of the recipes service rather than a style choice:

  * the chart creates no RBAC at all, so it can never grant a write;
  * the pod holds a token only for live review, and then it is the named
    read-only reviewer account's;
  * a NetworkPolicy limits who may call the service, and cannot be emptied;
  * scheduling and pull secrets reach the recipes pod as they reach the plugin's;
  * the image is named by the install, never inherited;
  * the address the console reads names the Service the chart rendered.

Run from the repository root with `helm` and PyYAML installed:

    python plugin/scripts/check-recipes-chart.py
"""

import json
import subprocess
import sys

import yaml

CHART = "plugin/chart"
SITE = "https://configiq.example.com"
BASE = ["siteUrl=" + SITE, "recipes.enabled=true", "recipes.inputs=recipes-inputs", "recipes.image.tag=0.1.0"]
LIVE = [
    "recipes.inventoryNamespace=inventory",
    "recipes.targetProject=team",
    "recipes.reviewerServiceAccount=reviewer",
    "recipes.additionalProjects={other}",
]
RBAC = {"Role", "RoleBinding", "ClusterRole", "ClusterRoleBinding", "ServiceAccount"}


def helm(*sets: str) -> subprocess.CompletedProcess:
    command = ["helm", "template", "configiq", CHART, "--namespace", "configiq"]
    for value in sets:
        command += ["--set", value]
    return subprocess.run(command, capture_output=True, text=True, check=False)


def render(*sets: str) -> list[dict]:
    result = helm(*sets)
    assert result.returncode == 0, result.stderr
    return [doc for doc in yaml.safe_load_all(result.stdout) if doc]


def refused(*sets: str, mentions: str) -> None:
    result = helm(*sets)
    assert result.returncode != 0, f"rendered without error: {sets}"
    assert mentions in result.stderr, (mentions, result.stderr)


def of_kind(docs: list[dict], kind: str) -> list[dict]:
    return [doc for doc in docs if doc["kind"] == kind]


def recipes_deployment(docs: list[dict]) -> dict:
    (found,) = [d for d in of_kind(docs, "Deployment") if d["metadata"]["name"].endswith("-recipes")]
    return found


def main() -> None:
    # Off by default: nothing of the recipes service is rendered.
    off = render("siteUrl=" + SITE)
    assert not [d for d in off if d["metadata"]["name"].endswith("-recipes")], "recipes rendered while disabled"
    assert not of_kind(off, "NetworkPolicy")
    assert "recipes" not in json.loads(
        next(d for d in of_kind(off, "ConfigMap") if "site.json" in d.get("data", {}))["data"]["site.json"]
    )

    # A release installed before this service existed has no `recipes` key, and
    # `helm upgrade --reuse-values` does not add the new defaults. That must read
    # as disabled, not fail to render.
    absent = render("siteUrl=" + SITE, "recipes=null")
    assert not [d for d in absent if d["metadata"]["name"].endswith("-recipes")]
    assert not of_kind(absent, "NetworkPolicy")

    # Matching without live review.
    docs = render(*BASE)
    assert not [d["kind"] for d in docs if d["kind"] in RBAC], "the chart must create no RBAC"
    deployment = recipes_deployment(docs)
    pod = deployment["spec"]["template"]["spec"]
    assert pod["automountServiceAccountToken"] is False, "no token without live review"
    assert "serviceAccountName" not in pod
    assert not [v for v in pod["volumes"] if v["name"] == "kubeconfig"]
    (container,) = pod["containers"]
    assert container["image"] == "ghcr.io/redhat-performance/aimanifests:0.1.0", container["image"]
    assert container["securityContext"]["readOnlyRootFilesystem"] is True
    assert container["securityContext"]["runAsNonRoot"] is True
    assert container["securityContext"]["capabilities"] == {"drop": ["ALL"]}
    assert container["ports"] == [{"name": "http", "containerPort": 8080, "protocol": "TCP"}]
    env = {item["name"]: item["value"] for item in container["env"]}
    assert env == {"HARDWARE_SNAPSHOT_PATH": "/inputs/capabilities.yaml"}, env

    # The cluster-local service is callable only by the peers the policy names.
    policies = of_kind(docs, "NetworkPolicy")
    assert len(policies) == 1, f"expected one NetworkPolicy for the recipes service, found {len(policies)}"
    (policy,) = policies
    assert policy["spec"]["policyTypes"] == ["Ingress"]
    assert policy["spec"]["podSelector"]["matchLabels"] == deployment["spec"]["selector"]["matchLabels"]
    (rule,) = policy["spec"]["ingress"]
    assert rule["from"], "a rule with no peers admits everyone"
    assert rule["ports"] == [{"port": "http", "protocol": "TCP"}]

    # The console is told which Service to reach, and it is the one rendered.
    (service,) = [d for d in of_kind(docs, "Service") if d["metadata"]["name"].endswith("-recipes")]
    assert service["spec"]["ports"][0]["port"] == 8080
    site = json.loads(next(d for d in of_kind(docs, "ConfigMap") if "site.json" in d.get("data", {}))["data"]["site.json"])
    assert site["recipes"] == {"namespace": "configiq", "service": service["metadata"]["name"]}, site

    # The plugin's own pod is untouched: it still holds no token.
    plugin = [d for d in of_kind(docs, "Deployment") if d is not deployment][0]
    assert plugin["spec"]["template"]["spec"]["automountServiceAccountToken"] is False

    # Live review: a token for the named read-only account, and nothing else.
    live = render(*BASE, *LIVE, "recipes.catalogFromInputs=true")
    assert not [d["kind"] for d in live if d["kind"] in RBAC], "live review must not make the chart create RBAC"
    pod = recipes_deployment(live)["spec"]["template"]["spec"]
    assert pod["automountServiceAccountToken"] is True and pod["serviceAccountName"] == "reviewer"
    env = {item["name"]: item["value"] for item in pod["containers"][0]["env"]}
    assert env["INVENTORY_NAMESPACE"] == "inventory" and env["TARGET_PROJECT"] == "team"
    assert json.loads(env["ADDITIONAL_PROJECTS"]) == ["other"]
    assert env["KUBECONFIG"] == "/etc/aimanifests/kubeconfig"
    assert env["CATALOG_PATH"] == "/inputs/catalog.json.gz"
    kubeconfig = next(d for d in of_kind(live, "ConfigMap") if d["metadata"]["name"].endswith("-recipes-kubeconfig"))
    assert "tokenFile: /var/run/secrets/kubernetes.io/serviceaccount/token" in kubeconfig["data"]["kubeconfig"]

    # Scheduling and pull secrets reach the recipes pod as they reach the plugin's.
    placed = render(
        *BASE, "imagePullSecrets[0].name=pull", "nodeSelector.pool=infra", "tolerations[0].key=infra",
        "affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[0].key=zone",
        "affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[0].operator=Exists",
    )
    pod = recipes_deployment(placed)["spec"]["template"]["spec"]
    assert pod["imagePullSecrets"] == [{"name": "pull"}]
    assert pod["nodeSelector"] == {"pool": "infra"}
    assert pod["tolerations"] == [{"key": "infra"}]
    assert "nodeAffinity" in pod["affinity"]

    # A digest pins the image, and the install must name one or the other.
    digest = "sha256:" + "0" * 64
    pinned = render("siteUrl=" + SITE, "recipes.enabled=true", "recipes.inputs=x", f"recipes.image.digest={digest}")
    assert recipes_deployment(pinned)["spec"]["template"]["spec"]["containers"][0]["image"].endswith("@" + digest)
    refused("siteUrl=" + SITE, "recipes.enabled=true", "recipes.inputs=x", mentions="recipes.image.tag or recipes.image.digest")

    # Refusals: an install that is missing what the service needs does not render.
    refused("siteUrl=" + SITE, "recipes.enabled=true", "recipes.image.tag=1", mentions="recipes.inputs")
    for partial in LIVE[:3]:
        refused(*BASE, partial, mentions="together")
    refused(*BASE, "recipes.networkPolicy.ingressFrom=null", mentions="ingressFrom")
    print("the recipes chart renders no RBAC, a token only for live review, a closed ingress and the scheduling it was given")


if __name__ == "__main__":
    try:
        main()
    except AssertionError as error:
        print(f"error: {error}", file=sys.stderr)
        raise SystemExit(1)
