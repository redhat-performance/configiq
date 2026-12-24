# SPDX-License-Identifier: Apache-2.0

"""The committed responses are what the service returns, so clients validate real data."""

from tests.responses import DIRECTORY, render


def test_the_committed_responses_are_what_the_service_returns():
    expected = render()

    assert {path.stem for path in DIRECTORY.glob("*.json")} == set(expected)
    for name, text in expected.items():
        assert (DIRECTORY / f"{name}.json").read_text() == text, (
            f"{name}.json is stale. Run: uv run python -m tests.responses"
        )
