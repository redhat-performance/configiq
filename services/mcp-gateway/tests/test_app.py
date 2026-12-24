# SPDX-License-Identifier: Apache-2.0

import json

import httpx
from fastapi.testclient import TestClient

from api_service.app import create_app

captured_requests: list[httpx.Request] = []


def _transport(request: httpx.Request) -> httpx.Response:
    captured_requests.append(request)
    if request.url.path == "/recommend":
        return httpx.Response(200, json={"configs": [{"total_gpus_needed": 2}]})
    if request.url.path == "/deploy/targets":
        return httpx.Response(200, json={"targets": [{"id": "llm-d", "available": True}]})
    if request.url.path == "/deploy":
        return httpx.Response(200, json={"target": "llm-d", "files": [{"path": "README.md"}]})
    if request.url.path == "/models":
        return httpx.Response(200, json={"models": ["Qwen/Qwen3-32B"]})
    if request.url.path == "/pricing/models":
        return httpx.Response(200, json={"models": [{"id": "example"}]})
    if request.url.path == "/sources":
        return httpx.Response(200, json={"sources": ["openrouter"]})
    return httpx.Response(200, json={})


def test_health_is_not_an_mcp_tool():
    app = create_app(transport=httpx.MockTransport(_transport))

    with TestClient(app) as client:
        assert client.get("/health").json() == {"status": "ok"}
        metrics = client.get("/metrics")

    names = {tool.name for tool in app.state.mcp_server.tools}
    assert names == {
        "recommend",
        "predict",
        "estimate",
        "memory",
        "backends",
        "models",
        "systems",
        "pricing_sources",
        "pricing_models",
        "pricing_systems",
        "deploy_targets",
        "deploy",
    }
    assert "health" not in names
    assert "metrics" not in names
    assert metrics.status_code == 200


def test_proxy_preserves_json_response():
    app = create_app(transport=httpx.MockTransport(_transport))
    captured_requests.clear()

    with TestClient(app) as client:
        response = client.post(
            "/recommend",
            json={
                "model_path": "Qwen/Qwen3-32B",
                "system": "h100_sxm",
                "target_concurrency": 32,
                "include": "config,memory",
            },
        )

    assert response.status_code == 200
    assert response.json() == {"configs": [{"total_gpus_needed": 2}]}
    assert captured_requests[-1].url.params["include"] == "config,memory"
    assert "include" not in json.loads(captured_requests[-1].content)


def test_mcp_http_lists_curated_tools():
    app = create_app(transport=httpx.MockTransport(_transport))

    with TestClient(app) as client:
        response = client.post(
            "/mcp/http",
            headers={
                "Accept": "application/json, text/event-stream",
                "Content-Type": "application/json",
            },
            json={
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-03-26",
                    "capabilities": {},
                    "clientInfo": {"name": "test", "version": "0"},
                },
            },
        )
        assert response.status_code == 200
        session = response.headers["mcp-session-id"]
        client.post(
            "/mcp/http",
            headers={
                "Accept": "application/json, text/event-stream",
                "Content-Type": "application/json",
                "MCP-Session-ID": session,
            },
            json={"jsonrpc": "2.0", "method": "notifications/initialized"},
        )
        listed = client.post(
            "/mcp/http",
            headers={
                "Accept": "application/json, text/event-stream",
                "Content-Type": "application/json",
                "MCP-Session-ID": session,
            },
            json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        )

    assert listed.status_code == 200
    data_line = next(line for line in listed.text.splitlines() if line.startswith("data: "))
    payload = json.loads(data_line[6:])
    assert {tool["name"] for tool in payload["result"]["tools"]} == {
        "recommend",
        "predict",
        "estimate",
        "memory",
        "backends",
        "models",
        "systems",
        "pricing_sources",
        "pricing_models",
        "pricing_systems",
        "deploy_targets",
        "deploy",
    }


def test_deploy_targets_is_forwarded_to_the_deployment_catalog():
    app = create_app(aimanifests_url="http://manifests.test", transport=httpx.MockTransport(_transport))
    captured_requests.clear()

    with TestClient(app) as client:
        response = client.get("/deploy/targets")

    assert response.status_code == 200
    assert response.json()["targets"][0]["id"] == "llm-d"
    assert captured_requests[-1].url.path == "/deploy/targets"
    assert captured_requests[-1].url.host == "manifests.test"


def test_deploy_forwards_the_engine_section_and_asks_for_json():
    app = create_app(aimanifests_url="http://manifests.test", transport=httpx.MockTransport(_transport))
    captured_requests.clear()
    engine = {"model": "Qwen/Qwen3-32B", "backend": "vllm", "mode": "agg"}

    with TestClient(app) as client:
        response = client.post(
            "/deploy?format=zip",
            json={
                "target": "llm-d",
                "engine": engine,
                "system": "h200_sxm",
                "isl": 4000,
                "osl": 1000,
                "namespace": "team-a",
            },
        )

    assert response.status_code == 200
    request = captured_requests[-1]
    assert request.url.path == "/deploy"
    assert request.url.host == "manifests.test"
    # A tool result is JSON; the binary zip form is not exposed over MCP.
    assert request.url.params["format"] == "json"
    body = json.loads(request.content)
    assert body["engine"] == engine
    assert body["namespace"] == "team-a"
    assert body["isl"] == 4000
    assert "format" not in body


def test_memory_sends_its_defaults_when_no_engine_section_is_given():
    app = create_app(transport=httpx.MockTransport(_transport))
    captured_requests.clear()

    with TestClient(app) as client:
        response = client.post("/memory", json={"model_path": "Qwen/Qwen3-32B", "system": "h200_sxm"})

    assert response.status_code == 200
    body = json.loads(captured_requests[-1].content)
    assert captured_requests[-1].url.path == "/memory"
    assert body["tp_size"] == 1
    assert body["max_num_tokens"] == 8192
    assert body["memory_fraction_value"] == 1.0
    # The optional engine-mode fields are not sent when they are not used.
    assert not {"engine", "role", "isl", "osl"} & body.keys()


def test_memory_with_an_engine_section_forwards_only_what_the_caller_set():
    app = create_app(transport=httpx.MockTransport(_transport))
    captured_requests.clear()
    engine = {"model": "Qwen/Qwen3-32B", "backend": "vllm", "mode": "agg"}

    with TestClient(app) as client:
        response = client.post(
            "/memory",
            json={
                "model_path": "Qwen/Qwen3-32B",
                "system": "h200_sxm",
                "simulator": "blis",
                "engine": engine,
                "role": "agg",
                "isl": 2048,
                "osl": 128,
            },
        )

    assert response.status_code == 200
    body = json.loads(captured_requests[-1].content)
    assert body == {
        "model_path": "Qwen/Qwen3-32B",
        "system": "h200_sxm",
        "simulator": "blis",
        "engine": engine,
        "role": "agg",
        "isl": 2048,
        "osl": 128,
    }


def test_memory_with_an_engine_section_still_forwards_a_limit_the_caller_chose():
    app = create_app(transport=httpx.MockTransport(_transport))
    captured_requests.clear()

    with TestClient(app) as client:
        client.post(
            "/memory",
            json={
                "model_path": "Qwen/Qwen3-32B",
                "system": "h200_sxm",
                "engine": {"model": "Qwen/Qwen3-32B", "backend": "vllm", "mode": "agg"},
                "tp_size": 4,
            },
        )

    # The service decides whether a limit may sit beside a section.
    assert json.loads(captured_requests[-1].content)["tp_size"] == 4


def test_the_render_service_is_read_from_its_own_variable(monkeypatch):
    monkeypatch.setenv("AIMANIFESTS_GATEWAY_URL", "http://from-env.test/")
    monkeypatch.setenv("AISIMULATORS_GATEWAY_URL", "http://simulators.test")
    app = create_app(transport=httpx.MockTransport(_transport))
    captured_requests.clear()

    with TestClient(app) as client:
        client.get("/deploy/targets")

    assert captured_requests[-1].url.host == "from-env.test"


def test_deployment_tools_say_so_when_no_render_service_is_configured(monkeypatch):
    monkeypatch.delenv("AIMANIFESTS_GATEWAY_URL", raising=False)
    monkeypatch.setenv("AISIMULATORS_GATEWAY_URL", "http://simulators.test")
    app = create_app(transport=httpx.MockTransport(_transport))
    captured_requests.clear()
    body = {"target": "llm-d", "engine": {}, "system": "h200_sxm", "isl": 1, "osl": 1}

    with TestClient(app) as client:
        targets = client.get("/deploy/targets")
        deploy = client.post("/deploy", json=body)

    assert targets.status_code == deploy.status_code == 503
    assert "AIMANIFESTS_GATEWAY_URL" in deploy.json()["detail"]
    # It never asks the simulator service, which no longer has these routes.
    assert captured_requests == []
