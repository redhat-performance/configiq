# SPDX-License-Identifier: Apache-2.0

"""Bound what a request may cost, and stop any response from being cached.

The body limit is enforced on the bytes actually received, not only on the
`Content-Length` header, because a chunked request carries no such header and
would otherwise be buffered whole before it is validated. This is a plain ASGI
middleware for that reason: a framework middleware that waits for the body has
already paid for it.
"""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable, MutableMapping
from typing import Any

Message = MutableMapping[str, Any]
Receive = Callable[[], Awaitable[Message]]
Send = Callable[[Message], Awaitable[None]]

TOO_LARGE = json.dumps({"code": "invalid_request", "message": "The request is too large."}).encode()


def _with_no_store(headers: list[tuple[bytes, bytes]]) -> list[tuple[bytes, bytes]]:
    return [*(item for item in headers if item[0].lower() != b"cache-control"), (b"cache-control", b"no-store")]


class BodyLimit:
    def __init__(
        self, app: Callable[..., Awaitable[None]], max_bytes: int, overrides: dict[str, int] | None = None
    ) -> None:
        self.app = app
        self.max_bytes = max_bytes
        # A larger limit for the paths that legitimately carry more, matched by prefix.
        self.overrides = overrides or {}

    def limit_for(self, path: str) -> int:
        return max((limit for prefix, limit in self.overrides.items() if path.startswith(prefix)), default=self.max_bytes)

    async def __call__(self, scope: MutableMapping[str, Any], receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def respond(message: Message) -> None:
            if message["type"] == "http.response.start":
                message = {**message, "headers": _with_no_store(list(message.get("headers", [])))}
            await send(message)

        async def refuse() -> None:
            await respond({
                "type": "http.response.start",
                "status": 413,
                "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(TOO_LARGE)).encode())],
            })
            await respond({"type": "http.response.body", "body": TOO_LARGE})

        limit = self.limit_for(scope.get("path", ""))
        declared = dict(scope["headers"]).get(b"content-length")
        if declared is not None and (not declared.isdigit() or int(declared) > limit):
            await refuse()
            return

        received = 0
        refused = False

        async def limited_receive() -> Message:
            nonlocal received, refused
            message = await receive()
            if message["type"] == "http.request" and not refused:
                received += len(message.get("body", b""))
                if received > limit:
                    refused = True
                    await refuse()
                    # Tell the application the client is gone, so it stops reading.
                    return {"type": "http.disconnect"}
            return message

        async def guarded_send(message: Message) -> None:
            # Once the refusal is sent, whatever the application then tries to
            # answer is dropped.
            if not refused:
                await respond(message)

        try:
            await self.app(scope, limited_receive, guarded_send)
        except Exception:
            # The application fails when it is told the client disconnected.
            if not refused:
                raise
