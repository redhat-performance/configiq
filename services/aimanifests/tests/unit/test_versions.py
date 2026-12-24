# SPDX-License-Identifier: Apache-2.0

import pytest

from tools.api_service.versions import version_group


@pytest.mark.parametrize(
    ("identity", "installed", "expected"),
    [
        (["m", "r", "rhoai", "3.6"], "3.6", "exact"),
        (["m", "r", "rhoai", "3.6"], "3.6.1", "exact"),
        (["m", "r", "rhoai", "3.6"], "v3.6.2", "exact"),
        (["m", "r", "rhoai", "3.5"], "3.6", "older"),
        (["m", "r", "rhoai", "3.10"], "3.9.1", "newer"),
        (["m", "r", "rhoai", "2.25"], "3.0", "older"),
    ],
)
def test_orders_releases_numerically(identity, installed, expected):
    assert version_group(identity, installed) == expected


@pytest.mark.parametrize(
    ("identity", "installed"),
    [
        (["m", "r", "vllm", "3.6"], "3.6.1"),  # another stack has no relation to the installed release
        (["m", "r", "rhoai", "3.6"], None),  # an unknown installed release cannot be compared
        (["m", "r", "rhoai", "3.6"], ""),
        (["m", "r", "rhoai", "latest"], "3.6"),  # an unparsable recipe release cannot be compared
        (["m", "r", "rhoai", "3.6"], "nightly"),
    ],
)
def test_is_not_comparable_rather_than_guessed(identity, installed):
    assert version_group(identity, installed) is None
