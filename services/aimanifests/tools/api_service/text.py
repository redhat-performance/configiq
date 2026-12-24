# SPDX-License-Identifier: Apache-2.0

"""Text the service shows a reader, written one way wherever it is shown."""

from __future__ import annotations

from typing import Any

import yaml


class _Dumper(yaml.SafeDumper):
    def represent_str(self, value: str):
        return self.represent_scalar("tag:yaml.org,2002:str", value, style="|" if "\n" in value else None)


_Dumper.add_representer(str, _Dumper.represent_str)


def to_yaml(value: Any) -> str:
    """Stable, human-readable YAML. Multi-line strings stay block scalars."""
    if value is None:
        return ""
    return yaml.dump(value, Dumper=_Dumper, sort_keys=False, allow_unicode=True).rstrip()
