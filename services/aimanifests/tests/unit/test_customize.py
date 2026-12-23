# SPDX-License-Identifier: Apache-2.0

from copy import deepcopy

import pytest

from tools.api_service.customize import customize, deployment_fields
from tools.api_service.errors import ManifestsError


def manifest():
    return {
        "metadata": {"name": "original", "namespace": "team", "annotations": {"network": "approved"}},
        "spec": {"model": {"uri": "pvc://old/path"}, "template": {"nodeSelector": {"pool": "approved"}}},
    }


def fields(**overrides):
    return {**deployment_fields(manifest()), "name": "custom", "uri": "pvc://new/model", "displayName": "Custom", **overrides}


def test_reads_the_editable_fields_as_they_are():
    assert deployment_fields(manifest()) == {
        "name": "original", "uri": "pvc://old/path", "displayName": "", "description": "",
    }


def test_edits_only_identity_and_location_and_reports_what_changed():
    body = manifest()
    changed = customize(body, fields())

    assert set(changed) == {"uri", "name", "displayName"}
    assert changed["name"] == {"from": "original", "to": "custom"}
    # Everything the adapter produced and the reviewer did not edit is untouched.
    assert body["metadata"]["annotations"]["network"] == "approved"
    assert body["spec"]["template"]["nodeSelector"] == {"pool": "approved"}
    assert deployment_fields(body) == fields()


def test_reports_nothing_when_nothing_changed():
    assert customize(manifest(), deployment_fields(manifest())) == {}


def test_clearing_a_display_name_removes_the_annotation():
    body = manifest()
    body["metadata"]["annotations"]["openshift.io/display-name"] = "Chat"
    changed = customize(body, {**deployment_fields(body), "displayName": ""})

    assert changed["displayName"] == {"from": "Chat", "to": ""}
    assert "openshift.io/display-name" not in body["metadata"]["annotations"]


@pytest.mark.parametrize(
    "edits",
    [
        {**fields(), "namespace": "other"},  # a field that may not be edited
        {**fields(), "template": {}},
        {"name": "x"},  # a missing field
        {**fields(), "name": 7},  # the wrong type
        "not an object",
    ],
)
def test_refuses_anything_but_the_four_fields(edits):
    with pytest.raises(ManifestsError) as caught:
        customize(manifest(), edits)
    assert caught.value.code == "invalid_deployment_fields"


@pytest.mark.parametrize("name", ["Upper", "-lead", "trail-", "a" * 64, "has space", ""])
def test_refuses_a_name_that_is_not_a_dns_label(name):
    body = manifest()
    with pytest.raises(ManifestsError, match="63 lowercase"):
        customize(body, fields(name=name))
    assert body == manifest(), "a refused edit must not half-apply"


@pytest.mark.parametrize(
    "uri",
    ["invalid", "pvc://", "hf://org/model?token=1", "hf://user:pw@host/model", "s3://bucket/key#frag", "x" * 2049],
)
def test_refuses_a_model_uri_with_credentials_or_a_query(uri):
    with pytest.raises(ManifestsError, match="model URI"):
        customize(manifest(), fields(uri=uri))


def test_bounds_the_display_text():
    with pytest.raises(ManifestsError, match="128"):
        customize(manifest(), fields(displayName="x" * 129))
    with pytest.raises(ManifestsError, match="1024"):
        customize(manifest(), fields(description="x" * 1025))


def test_the_original_manifest_is_not_shared_between_calls():
    one, two = manifest(), deepcopy(manifest())
    customize(one, fields())
    assert deployment_fields(two)["name"] == "original"
