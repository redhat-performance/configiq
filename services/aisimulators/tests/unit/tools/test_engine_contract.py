# SPDX-License-Identifier: Apache-2.0
"""The engine-limit contract is one definition, in the shared package.

The simulator produces an engine section and the deployment service consumes it.
If each carried its own copy they could drift, and the first sign would be a
render refused, or worse an artifact built from a limit read differently. So the
definition lives in `configiq.engine`, this service re-exports it, and the schema
is committed once for both services to be tested against.
"""

import json
import re
from pathlib import Path

from configiq import engine

from tools.api_service import engine_models

SERVICES = Path(__file__).resolve().parents[4]
GOLDEN = SERVICES / "configiq-py" / "contracts" / "engine-section.schema.json"
NAMES = ("EngineField", "EngineRole", "EngineSection", "EngineSource", "RouterInput")


def test_the_names_this_service_uses_are_the_shared_ones():
    for name in NAMES:
        assert getattr(engine_models, name) is getattr(engine, name), name
    assert set(engine_models.__all__) == set(NAMES)


def test_the_schema_is_the_committed_one():
    assert GOLDEN.is_file(), "the golden schema is missing"
    assert json.loads(GOLDEN.read_text()) == json.loads(engine.schema_json()), (
        "The engine contract changed. If that was intended, rewrite the golden schema from services/configiq-py "
        "with `python -m configiq.engine contracts/engine-section.schema.json` and review the diff: "
        "the deployment service reads it too."
    )


def test_no_second_definition_lives_in_this_service():
    pattern = re.compile(r"^class (EngineField|EngineRole|EngineSection|RouterInput)\b", re.MULTILINE)
    offenders = [
        str(path.relative_to(SERVICES))
        for path in (SERVICES / "aisimulators" / "tools").rglob("*.py")
        if pattern.search(path.read_text())
    ]
    assert offenders == [], f"define the engine contract in configiq.engine only: {offenders}"
