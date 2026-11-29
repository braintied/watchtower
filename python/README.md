# watchtower-memory

Claude's [memory tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool) for the Python SDK, backed by a Watchtower server.

```python
from anthropic import Anthropic
from watchtower_memory import WatchtowerMemoryTool

memory = WatchtowerMemoryTool(project="my-repo", model=MODEL)
runner = Anthropic().beta.messages.tool_runner(model=MODEL, max_tokens=2048, tools=[memory], messages=[...])
```

`/memories/BRIEF.md` is the Watchtower brief, gated for `model`. `/memories/lessons/` is read-only. Notes go in `/memories/notes/`, stored redacted. The server enforces path safety, redaction and the injection check. Configure with `WATCHTOWER_URL` and `WATCHTOWER_API_TOKEN`.
