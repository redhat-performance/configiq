# SPDX-License-Identifier: Apache-2.0

"""Errors the API returns, each with a code a client can act on.

A client never has to read the message to know what happened. The codes are the
contract; the messages are for people.
"""

from __future__ import annotations

from typing import Any

# code -> HTTP status. 409 means the request was understood but what it names has
# changed or cannot be used; 422 means the request itself is wrong.
STATUS = {
    "invalid_request": 422,
    "invalid_deployment_fields": 422,
    "snapshot_changed": 409,
    "review_changed": 409,
    "project_mismatch": 409,
    "not_deployable": 409,
    "blocked": 409,
    "live_review_unavailable": 409,
    "manifest_unavailable": 409,
}


class ManifestsError(Exception):
    """A refusal with a stable code and, optionally, structured details."""

    def __init__(self, code: str, message: str, *, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        if code not in STATUS:
            raise ValueError(f"unknown error code {code!r}")
        self.code = code
        self.message = message
        self.details = details or {}

    @property
    def status(self) -> int:
        return STATUS[self.code]

    def body(self) -> dict[str, Any]:
        return {"code": self.code, "message": self.message, **({"details": self.details} if self.details else {})}
