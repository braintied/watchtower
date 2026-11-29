"""Claude's memory tool, backed by a Watchtower server.

    from anthropic import Anthropic
    from watchtower_memory import WatchtowerMemoryTool

    memory = WatchtowerMemoryTool(project="my-repo", model="claude-...")
    runner = Anthropic().beta.messages.tool_runner(model=..., tools=[memory], messages=[...])

/memories/BRIEF.md is the brief, gated for `model`; /memories/lessons/ is
read-only; the agent writes under /memories/notes/. Path safety, redaction
and the injection check all run on the server, the same as for the
TypeScript handlers. Only the standard library is used for HTTP.

Environment: WATCHTOWER_URL (default http://localhost:5003) and
WATCHTOWER_API_TOKEN (sent as a bearer token when set).
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from typing import Any, Dict, Optional

from anthropic.lib.tools import BetaAbstractMemoryTool, ToolError

__all__ = ["WatchtowerMemoryTool", "call_memory"]
__version__ = "0.1.0"


def call_memory(
    command: Dict[str, Any],
    *,
    project: Optional[str],
    model: Optional[str] = None,
    harness: Optional[str] = "anthropic-api",
    session_key: Optional[str] = None,
    base_url: Optional[str] = None,
    token: Optional[str] = None,
    timeout: float = 15.0,
) -> str:
    """Run one memory command on the server. Raises ToolError for an is_error result."""
    base = (base_url or os.environ.get("WATCHTOWER_URL") or "http://localhost:5003").rstrip("/")
    tok = token if token is not None else os.environ.get("WATCHTOWER_API_TOKEN", "")
    body = json.dumps({"project": project, "model": model, "harness": harness, "session_key": session_key, "command": command}).encode()
    req = urllib.request.Request(f"{base}/api/memory", data=body, method="POST", headers={"Content-Type": "application/json", "Accept": "application/json"})
    if tok:
        req.add_header("Authorization", f"Bearer {tok}")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            data = json.loads(res.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:300]
        raise ToolError(f"Watchtower returned {e.code}: {detail}") from e
    except urllib.error.URLError as e:
        raise ToolError(f"Watchtower is not reachable at {base}: {e.reason}") from e
    if data.get("is_error"):
        raise ToolError(str(data.get("text", "memory command failed")))
    return str(data.get("text", ""))


class WatchtowerMemoryTool(BetaAbstractMemoryTool):
    """A memory_20250818 tool whose /memories directory is Watchtower."""

    def __init__(
        self,
        *,
        project: Optional[str],
        model: Optional[str] = None,
        harness: Optional[str] = "anthropic-api",
        session_key: Optional[str] = None,
        base_url: Optional[str] = None,
        token: Optional[str] = None,
        **kwargs: Any,
    ) -> None:
        super().__init__(**kwargs)
        self._ctx = {"project": project, "model": model, "harness": harness, "session_key": session_key, "base_url": base_url, "token": token}

    def _run(self, command: Any) -> str:
        cmd = command.model_dump(exclude_none=True) if hasattr(command, "model_dump") else dict(command)
        return call_memory(cmd, **self._ctx)

    def view(self, command: Any) -> str:  # type: ignore[override]
        return self._run(command)

    def create(self, command: Any) -> str:  # type: ignore[override]
        return self._run(command)

    def str_replace(self, command: Any) -> str:  # type: ignore[override]
        return self._run(command)

    def insert(self, command: Any) -> str:  # type: ignore[override]
        return self._run(command)

    def delete(self, command: Any) -> str:  # type: ignore[override]
        return self._run(command)

    def rename(self, command: Any) -> str:  # type: ignore[override]
        return self._run(command)

    def clear_all_memory(self) -> str:  # type: ignore[override]
        raise ToolError("Watchtower does not clear memory from the tool; use `watchtower forget` or delete notes one by one.")
