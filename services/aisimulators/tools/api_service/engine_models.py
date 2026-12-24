# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""The engine-limit contract, re-exported from the shared package.

The definition moved to ``configiq.engine`` so the deployment service can use it
without depending on this one. The names here are the same objects, so the
routes that produce an engine section, and everything that imports them from
this module, are unchanged. Do not redefine any of them here.
"""

from configiq.engine import EngineField, EngineRole, EngineSection, EngineSource, RouterInput

__all__ = ["EngineField", "EngineRole", "EngineSection", "EngineSource", "RouterInput"]
