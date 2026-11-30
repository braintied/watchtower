# Wiring any harness

Watchtower does not depend on any one agent. Every harness reaches it through the channels it already supports:

1. **MCP tools.** Every MCP client supports tools: `recall`, `expand_intent`, `lesson_evidence`, `search_history`, `record_lesson`, `update_lesson`, `digest`, `get_session`, `stats`. Use stdio (`node dist/mcp/stdio.mjs`) or Streamable HTTP (`http://localhost:5003/mcp`).
2. **Files in the repo.** `watchtower export-rules --write` (AGENTS.md and each tool's native rules file) and `watchtower export-skills --write` (Agent Skills).
3. **Hooks**, through one vocabulary: `watchtower hook EVENT --harness NAME`. It reads the harness's hook JSON on stdin and prints Claude Code-style JSON (`--format claude`, the default) or plain text (`--format text`). If the server is slow or absent, it prints nothing and exits 0.
4. **The gateway** (`watchtower gateway`, or the server's `/gateway`): for agents and apps with no hooks. Set the client's base URL, and failed tool calls become sessions; labelled injection is optional.
5. **Capture**: the Stop hook (Claude Code), `watchtower sync` (Codex, Cursor, OpenCode, Grok, the terminal, Claude Code auto memory), `watchtower import` (chat exports), OpenTelemetry (`/v1/logs`, `/v1/traces`: any agent that exports OTLP/HTTP JSON), or a POST from anything.
6. **Portable Agent Memory**: `watchtower export-memory` / `import-memory` ([memory-format.md](memory-format.md)), for any memory system that reads or writes it.
7. **Anthropic's memory tool**: `POST /api/memory`, or `watchtowerMemory()` with the SDK's `betaMemoryTool`.

## The hook vocabulary

| Watchtower event | What it does | Claude Code | Gemini CLI | Codex | Copilot | Cursor |
|---|---|---|---|---|---|---|
| `session-start` | records the session, prints the brief | SessionStart | SessionStart | SessionStart | sessionStart | sessionStart |
| `prompt` | lessons matching the prompt (opt-in) | UserPromptSubmit | BeforeAgent | UserPromptSubmit | userPromptSubmitted | beforeSubmitPrompt |
| `tool-failure` | has this error been seen before? | PostToolUseFailure | AfterTool (on error) | PostToolUse (on error) | postToolUse (on error) | afterShellExecution (on error) |
| `subagent-start` | a short brief for a subagent | SubagentStart | — | — | — | — |
| `pre-compact` | asks the summary to keep `[wt:id]`s | PreCompact | PreCompress | — | — | — |
| `pre-tool` | guards: deny or ask for owner-approved, signed rules | PreToolUse | BeforeTool | PreToolUse | preToolUse | beforeShellExecution |

**How much is verified:**
- **Claude Code:** the event names, input fields and the `hookSpecificOutput.additionalContext` output come from Anthropic's hook docs. The bundled scripts and the plugin use them directly.
- **Other harnesses:** their event names come from secondary sources and their docs as of late 2026. Their output formats are partly unverified.
- **Copilot** reportedly accepts Claude Code's output shape. For anything else, if a harness ignores the JSON, use `--format text`.
- **Cursor:** user reports say some of its hooks don't fire in the CLI or in cloud agents.

The adapter tolerates the field-name variants we know of:
- `session_id` / `sessionId` / `conversation_id` / `thread_id`;
- `cwd` / `workspaceRoot` / `workspace_roots[0]`;
- `tool_name` / `toolName`;
- `error`, or `tool_response` with a non-zero `exit_code`;
- `model` / `model.id`.

## Guards: deny or ask, only for signed rules

`watchtower hook pre-tool` returns a decision only when a guard matched:
- **Claude Code format** (the default): `permissionDecision` `"deny"` or `"ask"`, with the guard's reason.
- **`--format text`**: a deny prints the reason on stderr and exits 2, the usual "block" convention. An ask cannot be expressed in text, so it prints the reason and lets the call through.

An allowed call prints nothing: Watchtower never pre-approves a tool call. The hook fails open. Within `WATCHTOWER_GUARD_TIMEOUT` (1.5 s), a slow or absent server means the call goes ahead. Other harnesses' blocking formats are less verified than Claude Code's, so test a guard in `ask` mode there first.

## Failure recall: observe, then inform

When a tool call fails, the server fingerprints the error exactly as the extractor does. It looks for a lesson with the same fingerprint in this project, then for the same project-independent signature elsewhere (toolchain knowledge).

| Mode (`WATCHTOWER_FAILURE_RECALL`) | Behaviour |
|---|---|
| `observe` (default) | Matches and logs "would have shown" to the injection log as the withheld arm, and prints nothing. No study has measured "you tried this before" warnings across sessions, so Watchtower first learns how often it would fire. |
| `inform` | Prints a factual note next to the failed tool result, once per lesson per session, subject to per-model gating (`watchtower gating`). |
| `off` | Nothing. |

## Examples

These snippets are illustrative. Check each harness's current hook docs for the exact file and keys.

```jsonc
// Gemini CLI (~/.gemini/settings.json)
{ "hooks": {
  "SessionStart": [{ "command": "watchtower hook session-start --harness gemini" }],
  "AfterTool":    [{ "command": "watchtower hook tool-failure --harness gemini" }],
  "PreCompress":  [{ "command": "watchtower hook pre-compact --harness gemini --format text" }]
} }
```

```toml
# Codex (~/.codex/config.toml)
[[hooks.SessionStart]]
command = "watchtower hook session-start --harness codex"
[[hooks.PostToolUse]]
command = "watchtower hook tool-failure --harness codex"
```

```jsonc
// GitHub Copilot (.github/hooks/watchtower.json)
{ "hooks": {
  "sessionStart": [{ "type": "command", "bash": "watchtower hook session-start --harness copilot" }],
  "postToolUse":  [{ "type": "command", "bash": "watchtower hook tool-failure --harness copilot" }]
} }
```

For Claude Code, use the plugin (`claude plugin install watchtower@watchtower`) or `npm run install-hooks`. Both register every event above with the bundled scripts.
