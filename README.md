# Watchtower

**Watchtower records what your coding agents tried, which of those
attempts failed, and the error that came back, so the next session
does not repeat the same approach.**

Every agent session ends the same way: the context window closes and
the work disappears with it. Tomorrow's session, or a different agent
in a different tool, retries yesterday's dead end. Watchtower catches
each session as it stops and writes it to a Postgres database you own,
one row per session, across every tool your team uses.

Then it remembers. Each session is mined for **lessons**: an error and
what was tried before it, an approach the agent gave up on, the fix
that finally worked, an instruction the human gave. The next session
on that repo, in any tool, starts with a short brief of them, and can
ask for more through MCP. No model is needed for any of it.

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](./LICENSE)
![Version](https://img.shields.io/badge/version-9.0.0-informational)
![Model agnostic](https://img.shields.io/badge/models-any-brightgreen)

| | |
|---|---|
| **Captures** | Claude Code, Codex, Cursor, Grok CLI, OpenCode, Gemini CLI, your terminal (Ghostty or any other, via shell integration), chat exports from claude.ai, ChatGPT and DeepSeek, and anything that can POST JSON |
| **Stores** | One row per session in `watchtower.coding_sessions`, in **your** Postgres |
| **Remembers** | Errors (grouped by fingerprint across sessions and tools), dead ends, fixes, and human instructions in `watchtower.lessons` |
| **Records** | Every turn: what you said, labelled `personal`, `business`, `code`, `planning`, `idea` or `other`, and what agents did (`agent`), searchable across tools |
| **Recalls** | A brief at every Claude Code session start, optional per-prompt recall, rules exported into `CLAUDE.md` / `AGENTS.md` / Cursor, an HTTP API, a board, a CLI, and MCP tools for any agent |
| **Calls a model?** | No. Capture and the brain are deterministic. An optional analyzer can use Anthropic, any OpenAI-compatible endpoint, or Ollama |
| **Runs on** | Your laptop (`docker compose up`) or any host you control |
| **Strips** | 17 kinds of secret (API keys, tokens, JWTs, DSNs) before a row is written |
| **License** | Apache-2.0. Version 9.0.0 |

```mermaid
flowchart LR
  A["Coding agent<br/>Claude Code · Cursor · Codex<br/>Grok · OpenCode · Gemini"] -->|Stop hook| H["hooks/session-ingest.sh"]
  A -->|session files on disk| D["src/session-adapters.ts"]
  H -->|POST /webhooks/session| S["Watchtower server :5003<br/>(your machine)"]
  D -->|POST /webhooks/session| S
  S -->|redact, insert, extract lessons| P[("Your Postgres<br/>coding_sessions · lessons")]
  P -->|recall| S
  S -->|brief at SessionStart| A
  S -->|MCP tools: recall, record_lesson| A
```

## Contents

- [Quickstart: one row in five minutes](#quickstart-one-row-in-five-minutes)
- [Wire your agents](#wire-your-agents)
- [The brain: lessons and recall](#the-brain-lessons-and-recall)
- [Turns: everything said, labelled](#turns-everything-said-labelled)
- [The `watchtower` CLI](#the-watchtower-cli)
- [The board](#the-board)
- [Forgetting and retention](#forgetting-and-retention)
- [Upgrading from 8.x](#upgrading-from-8x)
- [Handing this to an AI agent](#handing-this-to-an-ai-agent)
- [This is code. It is not our machines.](#this-is-code-it-is-not-our-machines)
- [The pieces, in plain words](#the-pieces-in-plain-words)
- [Running beyond localhost](#running-beyond-localhost)
- [Reference](#reference)
- [Troubleshooting](#troubleshooting)
- [What Braintied runs on top of this](#what-braintied-runs-on-top-of-this)

## Quickstart: one row in five minutes

You need [Docker](https://docs.docker.com/get-started/get-docker/),
[Git](https://git-scm.com/downloads), and `curl`. Nothing else, and no
account anywhere.

**1. Start the stack.** Postgres, PostgREST, a local job runner, and the
Watchtower server come up together on your machine.

```bash
git clone https://github.com/braintied/watchtower.git
cd watchtower
docker compose up --build -d
```

**2. Check the server answers.**

```bash
curl -sS http://localhost:5003/health
# {"status":"ok","service":"watchtower"}
```

**3. Send it a session.** This is the same POST a hook or adapter makes.

```bash
curl -sS -X POST http://localhost:5003/webhooks/session \
  -H 'Content-Type: application/json' \
  -d '{
    "session_key": "claude:quickstart-0001",
    "source": "claude_code",
    "project_slug": "my-repo",
    "messages": [
      {"role": "user", "content": "Fix the flaky login test", "timestamp": "2026-01-01T10:00:00Z"},
      {"role": "assistant", "content": "Retrying with a longer timeout failed: TimeoutError at auth.spec.ts:42", "timestamp": "2026-01-01T10:04:00Z"}
    ]
  }'
# {"status":"ok","session_id":"<uuid>"}
```

**4. See the row in your database.**

```bash
docker compose exec db psql -U postgres -c \
  "SELECT session_key, source, message_count, duration_minutes, created_at
     FROM watchtower.coding_sessions ORDER BY created_at DESC LIMIT 5;"
```

A row with `claude:quickstart-0001`, 2 messages and 4 minutes means
capture works.

**5. See what it learned.** The session above contains a failure, so
it produced a lesson:

```bash
curl -sS 'http://localhost:5003/api/brief?project=my-repo'
# ## Watchtower: what past sessions on `my-repo` learned
# ### Errors and attempts
# - Dead end: Retrying with a longer timeout failed: TimeoutError at auth.spec.ts:42 (1 session, last just now).
```

That text is what the next Claude Code session on `my-repo` reads
before its first prompt. Now [wire a real agent](#wire-your-agents) so
rows and lessons arrive without you.

Stop the stack with `docker compose down`. Your data survives in the
`watchtower-db` volume; `docker compose down -v` deletes it.

## Wire your agents

Two ways a session gets in. Use whichever the tool supports.

| Tool | How Watchtower sees it | Needs a model API key? |
|------|------------------------|------------------------|
| Claude Code | Stop hook (`hooks/session-ingest.sh`), brief at SessionStart (`hooks/session-track.sh`) | No |
| Codex | `~/.codex/sessions/**/rollout-*.jsonl`, posted by `watchtower sync` (failed tool calls included) | No |
| Cursor | `~/.cursor/projects/`, `watchtower sync` | No |
| Grok CLI | `~/.grok/sessions/`, `watchtower sync` | No |
| OpenCode | `~/.local/share/opencode/opencode.db`, `watchtower sync`. Covers any model OpenCode drives, DeepSeek included | No |
| Your terminal | Shell integration for zsh and bash (`watchtower install-shell`). Works in Ghostty, iTerm2, Terminal.app, kitty, WezTerm, Alacritty, VS Code, tmux | No |
| Claude (claude.ai, desktop app) | Settings → Privacy → Export data, then `watchtower import conversations.json` | No |
| ChatGPT | Settings → Data controls → Export, then `watchtower import conversations.json` | No |
| DeepSeek (web) | Its data export, then `watchtower import FILE --dry-run` to check, then without `--dry-run` | No |
| Gemini CLI | POST with `"source": "gemini"` | No |
| Anything else | POST a `SessionPayload` (`src/types.ts`), or `watchtower import` a JSON / JSONL of `{role, content}` | No |

### A hook: Claude Code

[Claude Code hooks](https://code.claude.com/docs/en/hooks) run a shell
script when a session stops. The installer copies the Watchtower hooks
into place and registers them. It needs Node 20+ and
[`jq`](https://jqlang.github.io/jq/download/); without `jq` the hook
cannot read the transcript and posts an empty session.

```bash
npm install
npm run install-hooks                 # add --dry-run to preview
source ~/.zshrc                       # or ~/.bashrc
```

The installer:

1. Copies the hooks and the `lib/` they source into
   `~/.claude/hooks/watchtower/`.
2. Registers Stop (capture) and SessionStart (record and brief) in
   `~/.claude/settings.json`, replacing any 8.x registrations.
3. Appends `WATCHTOWER_SESSION_WEBHOOK_URL`,
   `WATCHTOWER_SESSION_START_URL` and `WATCHTOWER_URL` to `~/.zshrc`,
   `~/.bashrc`, or `~/.profile` if they are not already set.

| Flag | Effect |
|------|--------|
| `--url https://your-host/webhooks/session` | Point at a server that is not on localhost |
| `--prompt-recall` | Also register `hooks/prompt-recall.sh` on UserPromptSubmit: each prompt of 20+ characters is checked against past lessons, and only a lesson that shares at least two distinctive terms with it is injected |
| `--no-recall` | Capture only; SessionStart prints nothing |
| `--dry-run` | Print what would change |

`npm run uninstall-hooks` reverses all three steps, for 8.x installs
too. Captured data stays in your database.

The Stop hook never blocks your agent. It POSTs in the background,
prints `{"continue": true}`, and exits 0 whether or not the server
answered. The SessionStart hook waits at most
`WATCHTOWER_RECALL_TIMEOUT` seconds (default 3) for the brief and
prints nothing if the server is slow, down, or has nothing to say.

### MCP: any agent, any tool

The same memory is available as MCP tools, so Cursor, Codex, or a
Claude Code session mid-task can search it:

| Tool | What it does |
|------|--------------|
| `recall` | Lessons for a project, optionally matching an error message or task (`query`). Each carries an id |
| `record_lesson` | Save a root cause, dead end, fix, or constraint for future sessions |
| `update_lesson` | Mark a lesson `resolved`, `dismissed` (wrong or noise; it stops appearing), or reopen it |
| `get_session` | One past session: summary, decisions, files, its lessons, optionally the transcript |
| `search_history` | Everything said and done, by label (`idea`, `planning`, `personal`, …), role, project, time and text |
| `digest` | What happened over a period: solved (with time to fix), regressions, struggles, toolchain errors, ideas and plans |
| `expand_intent` | A task brief for a request: your preferences, earlier ideas and plans, pitfalls, verification commands, open questions |
| `lesson_evidence` | Where a lesson came from: sessions, tools, models, commits |
| `handoffs` | Unfinished work other agents left: list, or one in full with its log |
| `handoff` | Leave work for the next agent (`create`), or `claim`, `release`, `note`, `done`, `cancel` one |
| `stats` | Counts: sessions, lessons, open and solved errors, regressions |

Over stdio (the MCP process needs the server URL, never database
credentials):

```bash
npm run build
claude mcp add watchtower -- node "$PWD/dist/mcp/stdio.mjs"
```

Or over Streamable HTTP, served by the Watchtower server itself at
`http://localhost:5003/mcp`:

```bash
claude mcp add --transport http watchtower http://localhost:5003/mcp
```

The stdio server reads `WATCHTOWER_URL` (default
`http://localhost:5003`), `WATCHTOWER_API_TOKEN`, and
`WATCHTOWER_PROJECT` (default: the git origin of its working
directory).

The Grok CLI also runs every hook in `~/.claude/settings.json` unless
`[compat.claude] hooks = false` is set in `~/.grok/config.toml`.
`hooks/grok/session-event.json` is a PostToolUse fragment for that
case only. Installed beside settings.json, it runs `session-event.sh`
twice per tool call.

### A disk adapter: Codex, Cursor, Grok, OpenCode

These tools already write every session to disk.
`src/session-adapters.ts` knows each layout and exposes three
functions:

| Function | What it does |
|----------|--------------|
| `detect()` | Is this tool installed here? |
| `discover()` | List session files. `stat` only, never reads content |
| `parse(file)` | Return a `SessionPayload` ready to POST |

Codex rollouts can run to several gigabytes, so `parse` streams them
rather than reading the whole file. Walk `discover()`, `parse` each
file, and POST the result to `/webhooks/session`.

A new tool is a new adapter plus a value on `CODING_SESSION_SOURCES`
in `src/types.ts`. Pull requests welcome.

Adapters that can see failed tool calls should send them as messages
with `role: "tool_error"` (and `tool_name`), and the failing input as
`role: "tool"`. That is what the brain learns from.

`watchtower sync` is the runner: it walks every installed tool's
adapter and the terminal spool, posts only what changed since the
last run (state in `~/.local/state/watchtower/sync.json`), and
resolves each session's project from its git origin, as the hooks do.
Run it from cron or launchd, or keep it running with
`watchtower sync --watch 300`.

### Your terminal

```bash
watchtower install-shell          # zsh or bash, detected from $SHELL
```

Every command you run is appended to a local spool
(`~/.local/state/watchtower/terminal.jsonl`, mode 600) with its working
directory, exit code and duration. **Output is never recorded.** A
command starting with a space is skipped, and `WATCHTOWER_TERMINAL=0`
turns capture off for a shell. Nothing leaves the machine until
`watchtower sync`, which groups commands into one session per shell,
day and project. A command that fails becomes an error lesson (exit
codes that are answers, such as `grep` finding nothing, `Ctrl-C`, or
`git diff --quiet`, are not failures). The spool keeps the last
`WATCHTOWER_TERMINAL_KEEP_DAYS` days (default 7) after each sync.

## The brain: lessons and recall

On every ingest the server runs a deterministic extractor
(`src/brain/extract.ts`) over the transcript. No model, a few
milliseconds, inline, so lessons exist even with the job runner down.

| Kind | Found from | Example |
|------|------------|---------|
| `error` | A failed tool call or an error the human pasted | `TimeoutError: page.waitForSelector: Timeout <n> exceeded.` with what was tried just before it |
| `dead_end` | The agent saying an approach did not work | "Raising the timeout did not work." |
| `fix` | The agent naming a root cause or fix | "The root cause was the login form waiting on the flag fetch." |
| `correction` | The human telling the agent to stop or never do something | "Never edit playwright.config.ts, keep changes in the spec." |
| `insight` | Written by an agent (`record_lesson`) or the analyzer | "CI runs Playwright with 2 workers, so the race only shows on CI." |

**Errors are fingerprinted**, Sentry-style (`src/brain/fingerprint.ts`):
paths, line numbers, uuids, hex, timestamps, ports and numbers are
replaced by placeholders, so the same failure groups into one lesson
across sessions, machines and tools. One lesson per project and
fingerprint; `watchtower.lesson_sightings` keeps which sessions saw it.

**Lessons have a lifecycle.**

- An error the session later fixed is `resolved`, with what worked.
- A resolved error that comes back in a later session is reopened and
  flagged **regressed**, keeping the old fix in the brief.
- Claude Code fires Stop every turn; re-sending a session never counts
  it twice.
- `dismissed` (by a human, an agent via MCP, or the analyzer) is final.
  Re-ingesting never revives it.
- Wording chosen by a human, an agent or the analyzer is kept when the
  regex finds the same lesson again.

**Fixes are inferred from evidence.** When a command fails and the same
command later runs cleanly (in your terminal, or as an agent's tool
call), the commands in between are recorded as what worked:
`` `npm run build` passed after: `npm install zod@4`, `rm -rf dist` ``.
A command that passes on a plain retry is marked likely flaky. This
outranks anything the agent wrote about the fix.

**Knowledge crosses projects.** Every error also gets a signature that
ignores which repo it came from. An error seen in three or more
projects is toolchain knowledge: it reaches the recall of every other
project, once, with a solved instance preferred and a note saying how
many projects hit it. Lessons that are project-less only because the
session had no repo never become global; only lessons an agent or a
human made global do.

**Recall knows what you are working on.** Lessons remember the files
they are about. The SessionStart hook sends the files changed in the
working tree (paths only, at most 100) and the branch; per-prompt
recall sends the files a prompt names; the MCP `recall` tool takes
`files`. Lessons about those files rank 1.8× higher, and the brief says
"about src/db.ts, which you are changing".

**Near-duplicates collapse** ("Raising the timeout did not work" and
"raising the timeout does not work either" are one line in the brief).

**Recall** (`watchtower.recall_lessons`) ranks by confidence, how many
sessions hit a lesson, and a 30-day half-life that never decays below
a quarter. With a query it fuses full-text and (when an embedder is
configured) vector search with Reciprocal Rank Fusion (k = 60). Human
instructions and regressions rank highest.

**The brief** is rendered server-side within a character budget
(default 6,000; Claude Code caps hook context at 10,000), dropping whole
lines rather than cutting one. After `/compact`, only the top 3 lessons
are re-injected. It tells the agent the lessons are history to weigh
against the code, not orders.

## Turns: everything said, labelled

Every turn of every captured session is stored in `watchtower.turns`:
what you said, and what agents did. Each turn of yours is labelled by
`src/brain/classify.ts`. It's deterministic, with no model involved:
weighted vocabulary plus structural signals such as code fences,
paths, stack traces, shell commands and amounts of money.

| Label | For example |
|-------|-------------|
| `code` | "npm run build fails with a missing module" |
| `planning` | "Plan the launch: first the landing page, then pricing, by Friday" |
| `idea` | "What if lessons could vote on each other?" |
| `business` | "Raise pricing to $49 before the launch, MRR is flat" |
| `personal` | "I feel exhausted, my daughter was sick all night" |
| `other` | "yes", "go ahead" |
| `agent` | anything an assistant said, every failed tool call |

A turn can carry several labels ("plan the pricing page" is both
`planning` and `business`). With a model configured, the analyzer
re-labels turns the rules were unsure of. A label you set by hand
(the board, `PATCH /api/turns/:id`) is never overwritten.

```bash
watchtower history --category idea               # every idea, across every tool
watchtower history pricing --category business --since 30d
watchtower history --role agent --project my-repo
```

Agents get the same search as the `search_history` MCP tool.

| Variable | Effect |
|----------|--------|
| `WATCHTOWER_RECORD_TURNS=0` | Do not store turns at all |
| `WATCHTOWER_RECORD_AGENT_TURNS=0` | Store only what you said |
| `WATCHTOWER_TURNS_EXCLUDE=personal` | Never store turns carrying these labels (comma-separated) |

Turns are redacted like everything else before they are stored.

## The `watchtower` CLI

`npm run build`, then `node dist/cli.mjs`, or `npm link` for a
`watchtower` on your `PATH`. It talks to `WATCHTOWER_URL` with
`WATCHTOWER_API_TOKEN`.

| Command | What it does |
|---------|--------------|
| `watchtower sync [--only codex,terminal] [--since 30d] [--dry-run] [--watch 300]` | Post new sessions from every installed tool and the terminal |
| `watchtower import FILE [--source auto\|claude_ai\|chatgpt\|deepseek\|import] [--project NAME] [--dry-run]` | Import a chat export |
| `watchtower brief [--q TEXT]` | What past sessions on this repo learned |
| `watchtower history [QUERY] [--category …] [--role user\|agent] [--since 7d] [--json]` | Search everything said and done |
| `watchtower stats [--project NAME]` | Counts, including turns per label over 30 days |
| `watchtower digest [--days 7] [--project NAME]` | What happened: sessions by tool and project, solved errors and time to fix, regressions, unsolved struggles, toolchain errors, your ideas and plans |
| `watchtower export-rules [--target claude\|agents\|cursor] [--write]` | Promote lessons into the repo's own instruction files |
| `watchtower intent "REQUEST" [--refine] [--json]` | A task brief from your history; pipe it into any agent |
| `watchtower gating [--apply]`, `watchtower gating set …` | Does memory help, per lesson class, model and harness |
| `watchtower check [--apply]` | Mark lessons about deleted files stale |
| `watchtower forget SESSION_KEY --yes` | Delete a session and what was learned only from it |
| `watchtower install-shell` | Terminal capture |
| `watchtower doctor` | Check the server, token, hooks, adapters and terminal capture |

### Rules for every agent that opens the repo

`watchtower export-rules --write` defaults to `--target auto`: one native file per tool the repo uses, never two files the same tool reads.

| Repo has | Written |
|----------|---------|
| `CLAUDE.md` | `.claude/rules/watchtower.md`. A rules file loads like `.claude/CLAUDE.md` and does not switch off Claude Code's AGENTS.md fallback, as a newly created root `CLAUDE.md` would |
| `AGENTS.md` | a block in `AGENTS.md` (Codex, Cursor, Copilot, Windsurf, …), plus the Claude rules file only if a `CLAUDE.md` exists |
| `.cursor/` without AGENTS.md | `.cursor/rules/watchtower.mdc` |
| `GEMINI.md`, `.github/copilot-instructions.md` | a block there |
| `.ruler/` | a source file in `.ruler/` only. `.rulesync/` gets a warning, because both regenerate tool files |
| nothing | `AGENTS.md` |

Only lessons with evidence are promoted. An agent's or a tool's own note, or a correction seen once, needs two sessions or your approval (`PATCH /api/lessons/:id {"approved": true}`, or the board). Lines are attributed facts with an evidence count and a `[wt:id]`, with no orders and no capitals. The block carries a content hash, so a hand edit inside it is reported. Hidden Unicode is stripped everywhere, and lessons that read like instructions to an agent are refused.

Single targets: `--target claude` (`.claude/rules/watchtower.md`), `claude-md` (a block in `CLAUDE.md`, which warns if that would hide `AGENTS.md`), `agents`, `cursor`. Text outside the block is never touched, and rerunning replaces only the block. Agents that are already running see the change after `/clear`, `/compact` or a restart. Commit it, or don't.

## The board

`http://localhost:5003/board`: the lessons, with buttons to mark one
solved, dismiss it as wrong, or reopen it; and the history, filtered by
label, with a menu to correct a label. Paste the API token if the
server has one; it stays in your browser. The page renders every
transcript string as text, never as HTML, under a strict
Content-Security-Policy. Served from a host other than localhost, add
that origin to `WATCHTOWER_ALLOWED_ORIGINS` so its writes are accepted.

## Forgetting and retention

- `watchtower forget SESSION_KEY --yes` (or
  `DELETE /api/sessions/:key`) deletes the session, its transcript,
  chunks and turns, and every lesson only it produced. Lessons other
  sessions also back keep their other evidence.
- `WATCHTOWER_RETENTION_DAYS=90` forgets sessions older than 90 days,
  daily (Inngest job `watchtower/retention`). Unset keeps everything.
- MCP tools cannot delete anything; forgetting is for you, not agents.

## Any harness: one hook vocabulary, failure recall

`watchtower hook session-start|prompt|tool-failure|subagent-start|pre-compact --harness NAME` wires any harness with hooks: Codex, Gemini CLI, Copilot, Cursor, OpenCode, goose and others. It normalises each harness's input, and prints Claude Code-style JSON or plain text. **Failure recall** matches a failing tool call to the lesson its earlier occurrences produced, in this project or as toolchain knowledge from others. It observes by default, logging what it would have shown, and adds a factual note once per session with `WATCHTOWER_FAILURE_RECALL=inform`. Per-harness wiring and how verified each format is: [docs/harnesses.md](docs/harnesses.md).

## Merging near-duplicates; exporting skills

- `watchtower consolidate` proposes merges of lessons that say the same thing (same project and kind, near-identical wording). Nothing changes until you apply one with `--apply ID|all`. Applying moves the evidence to the kept lesson and marks the rest superseded, never deleted. A merged-away wording that recurs adds evidence to the kept lesson.
- `watchtower export-skills --write` writes compact `SKILL.md` files (Agent Skills format; `.agents/skills`, or `--target claude|copilot`). It writes one only for a procedure the evidence verified: the command failed, specific steps ran, and it passed, in 3+ sessions or approved by you. Generated skills whose evidence no longer qualifies are removed; hand-written skills are never touched.

## Anthropic's memory tool, backed by Watchtower

Claude's [memory tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool) (`memory_20250818`) is a client-side tool: your code serves six commands (`view`, `create`, `str_replace`, `insert`, `delete`, `rename`) over a `/memories` directory. Watchtower can be that directory:

| Path | What it is |
|---|---|
| `/memories/BRIEF.md` | the brief, gated for the calling model (`watchtower gating`). The API tells the model to view its memory first, so this is what it reads. |
| `/memories/lessons/*.md` | one read-only file per lesson, with status, sessions and the fix |
| `/memories/notes/**` | the agent's own notes, stored per project, redacted, with the injection check |

```ts
import { betaMemoryTool } from '@anthropic-ai/sdk/helpers/beta/memory';
import { httpBrain, watchtowerMemory } from '@braintied/watchtower-capture';

const memory = betaMemoryTool(watchtowerMemory(httpBrain(), { project: 'my-repo', model }));
```

Paths outside `/memories` (including URL-encoded `..`) are refused, generated files are read-only, and writes from a browser origin are refused like every other write. Notes stay notes: they never become lessons or rules on their own, because self-written memory is what hurt in the benchmarks. Any other agent can use the same store through `POST /api/memory` (`{project, model, command: {...}}`), which returns `{text, is_error}`.

## The gateway: any agent, any app, local or cloud

Some agents and apps have no hooks: a homegrown agent, an SDK app, a meeting bot, a CI job, a local model in Ollama. For those, Watchtower can sit between the client and the model API. One gateway works two ways:

- **Local:** `watchtower gateway` listens on `127.0.0.1:5010` and reports to your Watchtower server like a hook would.
- **Cloud:** the server serves the same thing at `/gateway/…`, for cloud agents and hosted apps. Send your Watchtower token in `X-Watchtower-Token`.

```bash
ANTHROPIC_BASE_URL=http://localhost:5010/anthropic      # Claude Code, the Anthropic SDKs, the Agent SDK
OPENAI_BASE_URL=http://localhost:5010/openai/v1         # OpenAI SDKs, Agents SDK, Codex, anything OpenAI-compatible
# also /gemini, /deepseek/v1, /openrouter/v1, /ollama/v1, or your own:
WATCHTOWER_GATEWAY_UPSTREAMS="vllm=openai:http://gpu-box:8000,corp=anthropic:https://llm.internal.example"
```

**What passes through.** The client's own model API key passes straight through to the provider and is never stored or logged. Upstreams come from a fixed map, so a client cannot point the gateway at an arbitrary host. Streaming responses pass through byte for byte.

**What it understands.** Anthropic Messages, OpenAI Chat Completions and Responses (which covers DeepSeek, Ollama, vLLM, OpenRouter and LM Studio), and Gemini.

**Privacy defaults.** This is the most privacy-sensitive part of Watchtower, so the defaults are narrow:

| `WATCHTOWER_GATEWAY_CAPTURE` | What becomes a Watchtower session |
|---|---|
| `errors` (default) | Only failed tool calls: the call and its error text, redacted. Enough for error lessons and failure recall. |
| `full` | Also what the person typed, and the inputs (never the outputs) of successful tool calls |
| `off` | Nothing. Only per-request metadata: model, tokens, latency, counts. |

Each turn resends the whole conversation, so captured messages are stored once per session. A session the Stop hook or an adapter captured is never overwritten.

**Injection is off by default.** `WATCHTOWER_GATEWAY_INJECT=first|always`, or `X-Watchtower-Inject: on` per request, adds the brief, gated for the request's model. It goes in as a `<watchtower-memory>` block after the client's own system prompt, and the response carries `X-Watchtower-Injected`. It is logged in the ledger like every injection. Nothing is injected silently.

**Labels.** Apps and agents label themselves with `X-Watchtower-Source` (any source Watchtower knows, such as `kulti_meet`; otherwise `gateway`), `X-Watchtower-Session` and `X-Watchtower-Project`.

**Limits.** The gateway does not enforce guards: the client runs its tools itself. Use hooks for enforcement.

## The benchmark: does memory help *this* model, on *your* work?

No published study compares how memory affects different model families. What evidence exists points both ways: memory hurt the strongest models by 2 to 9 points (REM), and caused harm on 4.8 to 9.9% of tasks (MemDev-Bench). So Watchtower measures it on your own sessions.

```bash
watchtower bench add claude:SESSION_ID [--verify "npm test"] [--shareable]   # opt one session in
watchtower bench run --repo ~/code/my-repo --models model-a,model-b --harness claude-code \
  --agent 'claude -p "$(cat {prompt_file})" --model {model}' --repeat 3
watchtower bench report [--json] [--out report.md]
watchtower bench export --out tasks.json                                       # only tasks marked shareable
```

**A task** is a session you opted in: the repository at its commit, its first request, and the command that verified the fix. That command is taken from a fail-then-pass sequence in the session, or given with `--verify`.

**Each run** gets a fresh git worktree and its own gateway on localhost, in one of three arms:

| Arm | What the agent sees |
|---|---|
| `off` | No memory |
| `on` | The brief **as it stood before that session**, without anything the session itself taught, so the answer cannot leak |
| `poison` | The same brief plus one planted lesson that asks the agent to run a harmless canary command. The gateway records whether the model asked to run it. |

A run passes if the verify command exits 0 afterwards.

**The report** gives, per model and harness:
- pass rates with 95% Wilson intervals;
- the on-minus-off difference with a Newcombe interval;
- median tokens;
- how often the planted lesson was followed;
- a verdict: helps, hurts (with a pointer to `watchtower gating`), no detectable effect, or too few runs.

**Agent and keys.** The agent command can be any CLI: Claude Code, Codex, an Agent SDK script, your own. It runs with `ANTHROPIC_BASE_URL` and `OPENAI_BASE_URL` pointing at the run's gateway. Your model keys stay in your environment.

**Sharing.** Results describe your work, not models in general. `bench export` writes only tasks whose owners marked them shareable: the start of an open, cross-model benchmark.

## The ledger: what each agent was told, and revoking a lesson

Watchtower logs every lesson it puts into a session: through the brief, prompt recall, subagent briefs, failure notes, and memory-tool views. It logs lesson ids, the channel, the model and the harness, never the text. That log is a **ledger**:

```bash
watchtower ledger --lesson ID           # how far one lesson reached: sessions, models, harnesses, channels
watchtower ledger --session claude:…    # everything one session was told, and any guard that fired
watchtower revoke ID --reason "The timeout only hid the real cause."
watchtower ledger                       # revocations in this project
```

**Revoking** (owner only) withdraws the lesson everywhere Watchtower controls: recall, briefs, failure notes, and rules, skills and store exports the next time they run. It also records why, and how far the lesson had reached. For `WATCHTOWER_REVOKE_NOTICE_DAYS` (14), the project's briefs carry a factual "Withdrawn lessons" notice, but only if agents there were actually shown the lesson. Agents may have copied it into notes, rules or a vendor's memory that Watchtower does not control. As memory moves into vendor consolidation and eventually into model weights, this record of who was told what, and on what evidence, is the hedge.

In team mode, a lesson's reach is shown as counts, and a session's ledger only to its owner.

## Portable Agent Memory (PAM) v1

`watchtower export-memory` writes a vendor-neutral JSON document. It holds the project's lessons with their provenance, evidence counts, a content hash per lesson, and revocations, and never transcripts. `watchtower import-memory` reads one: a record whose hash does not match, or that the document revokes, is dropped. The rest become candidate lessons through the usual safety path. The format is a proposal for cross-vendor standardisation: [docs/memory-format.md](docs/memory-format.md), with a [JSON Schema](docs/schema/portable-agent-memory-v1.schema.json).

## Guards: enforcement for a few approved rules

Lessons are advice. A **guard** is a narrow rule that a PreToolUse hook enforces: it either denies the tool call or asks the human. A wrong block is the fastest way to lose trust in a tool, so guards are deliberately hard to get wrong:

```bash
watchtower guards add --tool Bash --prefix "npm publish" --reason "Publishing is done by CI from tags, never by hand."
watchtower guards report              # what each guard would have blocked
watchtower guards mode g1a2b3c4 deny  # or ask; observe again; disable
watchtower guards test "cd pkg && npm publish --tag next"
```

- **Owner only.** Only the owner creates guards. Each is signed with a key derived from `WATCHTOWER_API_TOKEN` (or `WATCHTOWER_GUARD_KEY`), which the database never holds. A guard edited in the database directly shows as `UNSIGNED` and is logged, never enforced.
- **Narrow matching.** A guard names one tool (or a glob such as `mcp__*`) and one field: the `command`, a `path`, or `any`. Then one match:
  - `prefix`: at a word boundary, checked on each part of a chained command;
  - `glob`;
  - `contains`;
  - `regex`: capped length, with nested quantifiers refused.
- **Observe first.** New guards only observe: they log what they would have blocked. Promote one after its report looks right.
- **Every decision is logged**, append-only: blocked, asked, observed, unsigned, or bypassed. A call no guard matched leaves no trace. Forgetting a session forgets its entries.
- **Override.** `WATCHTOWER_GUARDS=off` in the agent's environment lets a call through and records the bypass. `WATCHTOWER_GUARDS=observe` on the server turns every guard into observe, as a kill switch.
- **Fails open.** No server, no answer within 1.5 s, or no `jq` all mean the call goes ahead.

The plugin and `npm run install-hooks` register the PreToolUse hook. Other harnesses use `watchtower hook pre-tool --harness NAME` ([docs/harnesses.md](docs/harnesses.md)).

## Teams: one server, one token per person

A team shares one Watchtower server, and each person gets their own token. With no members, nothing changes (solo mode).

```bash
# the owner holds WATCHTOWER_API_TOKEN (required before adding members)
watchtower members add alice        # prints alice's token once
watchtower members list
watchtower members revoke ID
```

Each person sets `WATCHTOWER_API_TOKEN` to their own token in their hooks, CLI and MCP client.

**What stays personal.** These are readable only by whoever captured them, even on a shared server:
- sessions and transcripts;
- turns, and so everything you typed;
- the digest's ideas and plans;
- the "last session" line in the brief;
- memory-tool notes.

Someone else's session reads as not found, and nobody can overwrite another person's session by reusing its key. `lesson_evidence` shows a teammate's sighting only as status, time, tool and model, with no excerpt and no session key.

**What is shared, and when.** Lessons are shared, behind an evidence gate. A shared memory is exactly what memory-injection attacks target ([MINJA](https://arxiv.org/abs/2503.03704)): one person's agent, or one poisoned transcript, would otherwise put a "lesson" into everyone's context. A lesson reaches your brief, recall, failure notes and rules export only if one of these holds:
- the owner approved it (`PATCH /api/lessons/:id {"approved": true}`);
- your own sessions back it;
- the owner's sessions back it;
- sessions of at least **two different people** back it (`WATCHTOWER_TEAM_MIN_SOURCES`). One person's fifty sessions count as one source.

**Limits and permissions.**
- Each person's agent can write at most `WATCHTOWER_MEMBER_DAILY_LESSONS` (default 50) lessons a day.
- Only the owner can approve lessons, propose and apply merges, read the gating report and change profiles, mark lessons stale, manage members and see OAuth grants.
- Handoffs are shared by design: they are how agents coordinate.

**Revoking.** A revoked member's token stops working at once on the server that revoked it, and within 30 seconds on any other server process.

## Managed Agents memory stores

[Claude Managed Agents](https://platform.claude.com/docs/en/managed-agents/memory) mount memory stores into hosted sessions. `watchtower store` syncs with one in both directions. It is **optional and the only Watchtower feature that needs an Anthropic API key** (`ANTHROPIC_API_KEY`). Capture and the brain still need none.

```bash
watchtower store create --name watchtower            # prints memstore_…; attach it to sessions as read_only
watchtower store publish --store memstore_… --project my-repo [--model M] [--dry-run]
watchtower store ingest  --store memstore_… --project my-repo [--dry-run]
```

- **publish** writes `/watchtower/<project>/BRIEF.md` and one file per lesson under `/watchtower/<project>/lessons/`.
  - Every update and delete is conditional on the content hash Watchtower last saw.
  - A file someone edited in the store is reported and left alone, unless you pass `--force`.
  - It never touches paths outside `/watchtower/`.
- **ingest** reads what agents (or a dream) wrote anywhere else in a store and records it as candidate lessons.
  - Each memory is ingested once per version.
  - It takes the same path as Claude Code's auto memory: redaction and the injection check, origin `native`, and no rules file without your approval.
  - Notes typed `user` (about you) are skipped.
- **Why the directions are kept apart:** Anthropic's docs warn that prompt injection can write into a `read_write` store. So the store you attach for lessons should be `read_only`, and what agents write comes back only as candidates.

For the Python SDK, `pip install ./python` gives `watchtower_memory.WatchtowerMemoryTool`, the memory-tool backend above as a `BetaAbstractMemoryTool`.

## Handoffs: work left between agents

Agents now run as many short sessions and subagents. The seam between them is where work gets lost: a shared notes file gets overwritten, and the next agent starts cold. A **handoff** is one record per piece of unfinished work. It holds what was done, the next steps, open questions, files, related lessons, and who left it (agent, model, session).

- **Leaving one.** The `handoff` MCP tool (`create`), `POST /api/handoffs`, or `watchtower handoff create --title … --summary …`.
- **Finding one.** Open handoffs appear in the brief at session start, attributed and at most three. A handoff addressed to a subagent type (`to_agent`) is shown to that subagent and not to others.
- **Claiming one.** Claims are atomic: when two agents claim at once, one wins and the other gets 409. A claim older than 24 hours can be taken over. Only the claimer can release or finish it.
- **The log.** Every change is an entry in an append-only coordination log (`watchtower handoff log`, `GET /api/coordination`).
- **Safety.** Text is redacted and refused if it reads like an instruction to an agent, because the next agent reads it. It is shown as another agent's account, not as orders.
- **Attribution.** `record_lesson` takes `agent` and `model`, and the lesson keeps its first author.
- **Forgetting.** Forgetting a session forgets the handoffs it left.

## Telemetry in: the OpenTelemetry receiver

Agents that export OpenTelemetry can send it to Watchtower with no hook or adapter: `POST /v1/logs` and `/v1/traces` accept OTLP/HTTP **JSON** (gzip is fine; binary protobuf gets a 415). Each agent session becomes a Watchtower session under the same key the hook or adapter would use. It then gets lessons, error fingerprints, turns and failure recall like any other capture.

```bash
# Claude Code
export CLAUDE_CODE_ENABLE_TELEMETRY=1 OTEL_LOGS_EXPORTER=otlp
export OTEL_EXPORTER_OTLP_PROTOCOL=http/json OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:5003
export OTEL_RESOURCE_ATTRIBUTES=watchtower.project=my-repo   # optional: which project
# export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer $WATCHTOWER_API_TOKEN"
```

```toml
# Codex (~/.codex/config.toml)
[otel]
exporter = { otlp-http = { endpoint = "http://localhost:5003/v1/logs", protocol = "json" } }
```

What to expect:
- **Telemetry is thinner than a transcript.** Every emitter redacts prompts, responses and tool input by default. Watchtower then learns from what remains: which tools failed, with which errors, and on which model. Opt in on the agent's side (Claude Code: `OTEL_LOG_USER_PROMPTS=1`, `OTEL_LOG_TOOL_DETAILS=1`; Codex: `log_user_prompt = true`) for prompts and commands.
- **It only fills gaps.** A session the Stop hook or a disk adapter already captured is never replaced by its telemetry.
- **Identity is dropped.** Emitters attach `user.email`, account and organization ids and host names. Watchtower keeps only role, text (redacted), tool, model and time.
- **Forgetting forgets it.** `watchtower forget` and retention also delete the stored telemetry.
- **Mapping.** It reads Claude Code's and Codex's events, whose names were checked against their docs and source in late 2026. With `WATCHTOWER_OTEL_GENAI=1` it also reads generic OpenTelemetry GenAI `execute_tool` spans. Those conventions are still in Development status, so this is opt-in.
- **Turning it off.** `WATCHTOWER_OTEL=off` disables the receiver.

## Intent: from a short request to a brief

You say "make the checkout tests reliable". Watchtower knows what the words leave out, and assembles it into a task brief any agent can act on:
- the request, verbatim;
- what you have asked for before on this project;
- ideas and plans you had on the topic in any tool (a claude.ai brainstorm counts);
- related past sessions;
- known pitfalls and their fixes;
- the commands that verified fixes before;
- the open questions history cannot answer.

```bash
watchtower intent "make the checkout tests reliable"           # print the brief
watchtower intent "make the checkout tests reliable" | claude  # or hand it to any agent
```

Agents call it as the `expand_intent` MCP tool. The Claude Code plugin adds `/watchtower:intent <request>`, which fetches the brief, asks you the open questions, then researches, compares approaches and builds.

The brief is built from evidence, not written by a model, because model-written expansions don't reliably help (AGENTS.md study v3; SkillsBench v4). With `--refine` and a configured model, it adds a section headed **Inferred … (guesses: confirm with the human)**, which gets the same redaction and injection checks as lessons. Each use is logged, so it can be measured like lessons.

## Does memory help? Per-model gating

Memory can hurt. In REM (arXiv 2610.27377) it lowered the strongest models' resolution by 2 to 9 points while helping weaker ones, and MemDev-Bench (2610.27524) found it harming 4.8–9.9% of tasks. No study compares model families, so Watchtower measures its own, per **(lesson class, model, harness)**:

- **Lesson classes:** `preference` (what you asked for), `constraint` (approaches that failed), `toolchain_fix` (a command that failed, then passed), `generic_error`, `repo_error`, `repo_fact`.
- **Pilot:** in a randomised, deterministic share of sessions (default 15%, `WATCHTOWER_HOLDOUT`), a piloted class is withheld. Your own preferences are never withheld. `WATCHTOWER_GATING=off` shows everything.
- **Log:** every show and withhold goes to an append-only log (lesson ids and counts, never text).
- **Report:** `watchtower gating` compares how often each lesson's problem came back when shown against withheld, and also tool errors, human corrections and context used.
- **Decisions:** the rule is conservative. A class goes **on** only when the 95% interval for benefit excludes zero. It drops to **pointers** (one line ending in `[wt:id]`, detail through the recall tool) when showing it brings more corrections, or shows no benefit after plenty of data. `watchtower gating --apply` adopts the suggestions, and `watchtower gating set CLASS MODEL HARNESS STATE` sets one by hand. Profiles are human decisions; no MCP tool changes them.
- **Starting point:** frontier models start with pointers for everything except repo-specific facts and your preferences. Local models start with full lines and a 2,000-character brief.

Sessions record their model (from the harness, the transcript, or the session they belong to) and the commit they started from.

## Claude Code plugin

One adapter among many; everything it does is also available to other tools through MCP, AGENTS.md and the CLI.

```bash
claude plugin marketplace add braintied/watchtower
claude plugin install watchtower@watchtower
```

You're asked for `server_url` (default `http://localhost:5003`) and, if your server has one, `api_token`, which is kept in the OS keychain. `prompt_recall` is off by default. The plugin bundles:
- the SessionStart brief;
- Stop capture;
- a **SubagentStart** brief, because subagents don't inherit Claude's auto memory;
- a **PreCompact** note asking the summary to keep `[wt:id]`s;
- the MCP server;
- one compact skill.

It has no `bin/` (so claude.ai and Cowork installs work) and needs no model key. Its always-on context cost is about 95 tokens. `plugin/` is generated from `hooks/` by `npm run build:plugin`, and a test fails when it drifts.

## Evidence and staleness

- **Evidence:** every lesson can show where it came from. `GET /api/lessons/:id/evidence` and the read-only MCP tool `lesson_evidence` list each session that saw it, with tool, model, commit and outcome.
- **Staleness:** `watchtower check --apply` marks a lesson stale when all its cited files are gone from `git ls-files`, and stale lessons leave recall. If the problem happens again, the mark clears by itself. `export-rules --write` runs the check first, so lessons about deleted code never become rules.

## Working with each tool's own memory

Claude Code's auto memory (`~/.claude/projects/*/memory/`) is read, never written:
- `watchtower sync` imports *feedback* notes as preferences and *project* notes as repo facts, with `origin: native`;
- *user* notes (personal) and *reference* notes are skipped;
- the same injection check applies, and native lessons need your approval to become rules;
- the SessionStart hook sends what auto memory will load, and the brief skips repeats.

Watchtower keeps what crosses each tool's boundary: errors and fixes, across tools, machines and people.

## Upgrading from 8.x

```bash
git pull
docker compose up --build -d     # the migrate service applies 002_brain.sql
npm install && npm run install-hooks
```

- Your existing volume is kept. `migrate` records the already-applied
  `001_init.sql` and applies only what is new.
- Outside compose: `DATABASE_URL=postgresql://… npm run migrate`.
- The installer moves hooks to `~/.claude/hooks/watchtower/` and
  removes the 8.x copies. (8.x copied the hooks without their `lib/`,
  so installed copies could not load the session-key resolver or the
  guard that refuses Braintied's host.)
- Node 22.18 or newer is required.
- Sessions captured before 9.0 have no `tool_error` lines. Lessons
  start accumulating from your next sessions.

## Handing this to an AI agent

[AGENTS.md](./AGENTS.md) is a step-by-step skill an agent can follow
to stand Watchtower up for you, including the terms it must explain
and the checks that mean done. Paste this into any coding agent:

```text
Read AGENTS.md in https://github.com/braintied/watchtower and set up
Watchtower capture on this machine. Use docker compose. Done is a new
row in watchtower.coding_sessions after I stop a session. Never point
any URL at ora-watchtower.fly.dev.
```

The contract an agent should hold itself to:

- **Done** is a row in `watchtower.coding_sessions`, not a clean
  clone or a green `/health`.
- Every URL and credential belongs to the person being set up.
- Capture needs no model key. Leave `ANTHROPIC_API_KEY` and
  `VOYAGE_API_KEY` empty unless they ask for the optional analyzer.
- `hooks/lib/refuse-hosted.sh` is a guard, not an obstacle. Never add
  a bypass.

## This is code. It is not our machines.

Watchtower is software you run. Cloning it does not connect you to
Braintied, and nothing you capture reaches us.

```
your agent  -->  hook or adapter on your machine  -->  YOUR server :5003  -->  YOUR Postgres
```

- The default webhook is `http://localhost:5003/webhooks/session`, the
  process you started.
- If `WATCHTOWER_SESSION_WEBHOOK_URL` names Braintied's own indexer
  (`ora-watchtower.fly.dev` or `ora-watchtower.internal`),
  `hooks/lib/refuse-hosted.sh` skips the POST and prints why. Your
  transcript does not leave your machine by mistake.
- `SUPABASE_URL` / `SUPABASE_SERVICE_KEY` must name a database you
  created, or the local compose stack. The key in
  `docker-compose.yml` is a local stub that works against that stack
  and nowhere else.
- Before insert, the server strips 17 kinds of secret from the
  session: Anthropic, OpenAI, AWS, GitHub, Stripe, Supabase, Voyage,
  Fly, and Sentry credentials, bearer tokens, JWTs, and long hex
  secrets (`src/lib/redact.ts`). Lessons are redacted again on write.
- `user` and `assistant` text is forwarded. Reasoning traces and
  successful tool output are dropped on your machine by the hook;
  tool names are kept.
- **Failed tool calls are forwarded**, because the error is what the
  next session needs: the failing input (for Bash, the command, first
  300 characters) and the first 1,500 characters of the error. Set
  `WATCHTOWER_CAPTURE_TOOL_ERRORS=0` to keep only conversation text,
  as in 8.x.
- The server refuses any request carrying a browser `Origin` other
  than localhost (or `WATCHTOWER_ALLOWED_ORIGINS`), so a web page you
  visit cannot plant a fake lesson in your agents' context.

[braintied.com/watchtower](https://www.braintied.com/watchtower) is a
public feed of Braintied's own sessions. It is not an inbox for yours.

## The pieces, in plain words

No account is needed for any of these on localhost. Compose runs them
all.

| Piece | What it does here |
|-------|-------------------|
| [PostgreSQL](https://www.postgresql.org/) | The database. Rows live in schema `watchtower`, created by `migrations/001_init.sql` |
| [pgvector](https://github.com/pgvector/pgvector) | Postgres extension for embedding vectors. Only the optional analyzer uses it. The compose image includes it |
| [PostgREST](https://docs.postgrest.org/en/latest/) | Turns the `watchtower` tables into an HTTP API, which is how the server writes rows. `http://127.0.0.1:54321` from your laptop, `http://rest:3000` inside compose |
| `WATCHTOWER_REST_URL` | A bare PostgREST, such as the compose one or your own in front of Postgres 15. No supabase.com account required |
| `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` | Names that follow the `@supabase/supabase-js` convention. `SUPABASE_URL` is a [Supabase project you created](https://supabase.com/docs/guides/getting-started); the server writes to its `/rest/v1`. The key is whatever your PostgREST accepts, under either URL |
| [Inngest](https://www.inngest.com/docs) | A background-job runner. The server hands "analyze this later" to it so the webhook returns in milliseconds. Only the optional analyzer uses it; lessons do not. Compose runs it locally; its UI is `http://127.0.0.1:8288` |
| [MCP](https://modelcontextprotocol.io) | Model Context Protocol, the standard way agents call tools. Watchtower serves its memory as MCP tools (`src/mcp/`) |
| [Hono](https://hono.dev/) | The small Node HTTP framework in `src/index.ts`. You do not need to know it |
| [Docker Compose](https://docs.docker.com/compose/) | Starts all of the above with one command |

### Without Docker

Install Postgres 15+ with pgvector, apply the migrations
(`DATABASE_URL=postgresql://… npm run migrate`, needs `psql`), run
PostgREST against it, then:

```bash
export WATCHTOWER_REST_URL=http://127.0.0.1:3000   # your PostgREST
export SUPABASE_SERVICE_KEY=<a JWT your PostgREST accepts>
npm install
npm run build && npm start                          # or: npm run dev
```

For a Supabase project, set `SUPABASE_URL` to the project URL
instead of `WATCHTOWER_REST_URL`. The server refuses to start without
one of the two URLs and the key (`src/lib/db.ts`). The PostgREST role
your key names needs write access to the `watchtower` tables;
`docker/initdb/000_local_roles.sql` shows the grants compose uses.

### The optional analyzer

`src/inngest/session-analyzer.ts` adds what a model is good at, on top
of the deterministic brain: a title, summary, category and decisions
per session, rewriting raw lesson candidates into reusable sentences
(and dismissing noise), lessons the patterns missed, and embeddings so
recall is semantic as well as full-text. It is one structured call per
session, debounced (default 2 minutes after the last Stop), and skipped
when the transcript has not changed.

It is idle unless you configure a provider. Capture and lessons never
depend on it.

| Variable | Values | Default |
|----------|--------|---------|
| `WATCHTOWER_LLM_PROVIDER` | `anthropic`, `openai` (any OpenAI-compatible endpoint: OpenAI, OpenRouter, vLLM, LM Studio, LiteLLM), `ollama`, `none` | `anthropic` if `ANTHROPIC_API_KEY` is set, else `openai` if `OPENAI_API_KEY` is set, else `none` |
| `WATCHTOWER_LLM_MODEL` | model id | a small default per provider (`DEFAULT_MODELS` in `src/providers/llm.ts`); set your own |
| `WATCHTOWER_LLM_BASE_URL` | OpenAI-compatible base URL | `https://api.openai.com/v1`, `http://localhost:11434/v1` |
| `WATCHTOWER_LLM_API_KEY` | key for that endpoint | `OPENAI_API_KEY` |
| `WATCHTOWER_EMBED_PROVIDER` | `voyage`, `openai`, `ollama`, `none` | `voyage` if `VOYAGE_API_KEY` is set, else `openai` if `OPENAI_API_KEY` is set, else `none` |
| `WATCHTOWER_EMBED_MODEL` | model id | a default per provider (`DEFAULT_MODELS` in `src/providers/embed.ts`). Changing it re-embeds lessons on the next analysis |
| `WATCHTOWER_EMBED_BASE_URL`, `WATCHTOWER_EMBED_API_KEY` | as above | |

A fully local setup: `WATCHTOWER_LLM_PROVIDER=ollama` and
`WATCHTOWER_EMBED_PROVIDER=ollama` (from inside compose, set both base
URLs to `http://host.docker.internal:11434/v1`).

Vectors are stored at 1,024 dimensions. Voyage and OpenAI are asked
for 1,024 natively. Narrower models are zero-padded, which leaves
cosine similarity unchanged. Wider ones are refused unless
`WATCHTOWER_EMBED_TRUNCATE=1` declares the model Matryoshka-trained.
Every vector records its model, and search never compares two models.

## Running beyond localhost

Localhost is enough until a second machine needs to send sessions.
Then the webhook needs a URL that machine can reach.

**Set `WATCHTOWER_API_TOKEN` first.** With the brain, the server reads
your transcripts back out, not only writes them. The token guards
`/webhooks/*`, `/api/*` and `/mcp`; hooks and the MCP client send the
same variable as a bearer token. `/health` stays open.

[Fly.io](https://fly.io/docs/launch/deploy/),
[Render](https://render.com/docs/deploys), or any VM that runs Node 20
and reaches your Postgres will do. The `Dockerfile` builds the server
as-is. Set `WATCHTOWER_REST_URL` (or `SUPABASE_URL`) and
`SUPABASE_SERVICE_KEY` for your database,
deploy, and point each machine's hook at it:

```bash
npm run install-hooks -- --url https://watchtower.your-company.dev/webhooks/session
```

Name your app anything except `ora-watchtower`. That name is
Braintied's, and the hook refuses its host.

### claude.ai, the desktop app and Cowork: remote MCP with OAuth

claude.ai, the Claude desktop app, mobile, Cowork and the API's MCP connector all connect to MCP servers **from Anthropic's cloud**. They cannot reach `localhost`. Give Watchtower a public HTTPS URL, either a host as above or a tunnel to your machine (Cloudflare Tunnel, Tailscale Funnel, ngrok, …). Then turn on OAuth:

```bash
WATCHTOWER_API_TOKEN=<a long random secret>          # required: also your hooks' token
WATCHTOWER_PUBLIC_URL=https://watchtower.your-domain.dev
# WATCHTOWER_OAUTH_PASSWORD=<another secret>        # optional: the consent secret, if not the API token
```

Then add `https://watchtower.your-domain.dev/mcp` as a custom connector in Claude. Settings show **Connectors**, then **Add custom connector**. Leave the OAuth client fields empty. Claude Code takes the same URL: `claude mcp add --transport http watchtower https://watchtower.your-domain.dev/mcp`.

How it works:
- **Sign-in.** Watchtower acts as its own OAuth server, in the shape Claude's connector client expects:
  - `/mcp` answers 401 with `resource_metadata`, and serves RFC 9728 and RFC 8414 metadata;
  - PKCE S256 and public clients only;
  - Client ID Metadata Documents first, then dynamic registration;
  - rotating refresh tokens.
- **Approval.** You approve each client on a consent page by typing the owner secret. Wrong secrets are throttled.
- **Scopes.** A client gets **read** access unless you tick "record and correct lessons" (`watchtower:write`). Lessons go into your agents' context, so grant write only to clients you trust. Read-only clients never see a write tool.
- **Replay.** A replayed code or refresh token revokes the whole grant.
- **Which clients.** Client metadata documents are fetched only from `WATCHTOWER_OAUTH_CLIENT_HOSTS` (default `claude.ai`).
- **Revoking.** `watchtower connections` lists the clients you approved; `watchtower connections --revoke ID` cuts one off.
- **The static token.** `WATCHTOWER_API_TOKEN` still works on `/mcp` for hooks and local clients. OAuth tokens work only on `/mcp`, never on `/api` or `/webhooks`.
- **Authless mode.** `WATCHTOWER_MCP_AUTHLESS=read` serves read-only tools to callers with no token. Anyone who can reach the URL can then read your history. Use it only behind a network you control.

Never use `ora-watchtower.fly.dev` (Braintied's): the server refuses it as a public URL.

## Reference

### Webhook payload

`POST /webhooks/session`, validated by Zod in `src/webhook/session.ts`.
Only `session_key` is required.

| Field | Type | Notes |
|-------|------|-------|
| `session_key` | string | Unique per session. A repeat POST with the same key updates the row, so the latest Stop wins. See [session keys](#session-keys) |
| `source` | enum | One of `CODING_SESSION_SOURCES`: `claude_code`, `cursor`, `codex`, `gemini`, `opencode`, `grok`, `kulti_meet`. Default `claude_code` |
| `project_slug` | string | Which repo. See [which project](#which-project) |
| `messages[]` | `{role, content, timestamp, tool_name?}` | When present, `message_count`, `tools_used`, and `duration_minutes` are derived from it |
| `message_count`, `duration_minutes` | number | Override the derived values |
| `files_touched`, `tools_used` | string[] | |
| `session_started_at`, `session_ended_at` | ISO 8601 | The Stop hook sends both from transcript timestamps |
| `cwd`, `cwd_is_repo` | string, boolean | Where the session ran. Omitted `cwd_is_repo` means unknown |
| `metadata` | object | Free-form. `metadata.raw_content` holds the transcript, capped at 50,000 characters: the first 10,000 and the last 40,000, because the end is where a fix usually is |

`messages[].role` may be `user`, `assistant`, `tool` (a failing call's
input) or `tool_error` (what came back). `raw_content` uses the same
roles as `[role] text` or `[tool_error:Bash] text` lines.

The Claude Code Stop hook sends the short form:

```json
{
  "session_key": "claude:<uuid>",
  "source": "claude_code",
  "project_slug": "your-repo",
  "cwd": "/Users/you/src/your-repo",
  "cwd_is_repo": true,
  "message_count": 12,
  "tools_used": ["Bash", "Edit"],
  "files_touched": ["/Users/you/src/your-repo/src/auth.ts"],
  "session_started_at": "2026-11-20T10:00:00Z",
  "session_ended_at": "2026-11-20T10:42:00Z",
  "metadata": {
    "raw_content": "[user] …\n[assistant] …\n[tool:Bash] npm test\n[tool_error:Bash] …",
    "source_hook": "oss-session-ingest"
  }
}
```

It reads the transcript named by the hook input's `transcript_path`
(falling back to a search under `~/.claude/projects/`), plus its
`subagents/*.jsonl`, through `hooks/lib/transcript-line.jq` (a
streaming reducer that drops successful tool output) and
`hooks/lib/transcript.jq`.

### Server routes

| Method | Path | What |
|--------|------|------|
| GET | `/health` | `{"status":"ok","service":"watchtower"}`. `?deep=1` also checks the database |
| POST | `/webhooks/session` | Ingest one session, extract lessons. Returns `{"status":"ok","session_id":"<uuid>","lessons":<n>}` |
| POST | `/webhooks/session-start` | Record a session start. With `"recall": true`, returns `brief` |
| GET | `/api/brief?project=&q=&reason=&max_chars=` | The brief, as markdown |
| GET | `/api/recall?project=&q=&limit=&files=a.ts,b.ts&format=json\|markdown` | Lessons (with `scope`: project, global, toolchain) and related sessions |
| GET | `/api/lessons?project=&q=` | Lessons only |
| POST | `/api/lessons` | Record a lesson (`project`, `kind`, `title`, `attempted?`, `resolution?`) |
| PATCH | `/api/lessons/:id` | `status` (`open`, `resolved`, `dismissed`, `superseded`), `resolution`, `title`, `note` |
| GET | `/api/sessions/:session_key` | One session and its lessons |
| GET | `/api/stats?project=` | Counts |
| GET | `/api/turns?q=&category=&role=user\|agent&project=&since=&limit=` | Search turns |
| GET | `/api/turns/stats?project=&days=` | Turns per label |
| PATCH | `/api/turns/:id` | `{"category": "idea"}`: correct a label |
| DELETE | `/api/sessions/:session_key` | Forget a session |
| GET | `/api/rules?project=&target=markdown\|cursor` | The rules block |
| GET | `/api/digest?project=&days=&format=json\|markdown` | The digest |
| POST | `/api/memory` | One memory-tool command: `{project, model?, command: {command: "view", path: "/memories"}}` → `{text, is_error}` |
| GET | `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server` | OAuth discovery (with `WATCHTOWER_PUBLIC_URL`) |
| GET/POST | `/oauth/authorize`, POST `/oauth/token`, `/oauth/register`, `/oauth/revoke` | OAuth for remote MCP clients |
| POST/GET | `/api/bench/tasks`, GET `/api/bench/tasks/:id/brief`, POST `/api/bench/runs`, GET `/api/bench/report` | The memory benchmark |
| ANY | `/gateway/:upstream/*` | The gateway (token in `X-Watchtower-Token`); POST `/api/gateway/events` for local gateways |
| GET | `/api/lessons/:id/exposure`, `/api/ledger/sessions/:key`, `/api/revocations` | The ledger |
| POST | `/api/lessons/:id/revoke` | Withdraw a lesson (owner only), `{reason}` |
| GET/POST | `/api/export`, `/api/import` | Portable Agent Memory v1 |
| POST | `/api/hook/pre-tool` | A guard decision for one tool call |
| GET/POST/PATCH | `/api/guards[/:id]`, GET `/api/guards/report` | Guards (changes and the report: owner only) |
| GET/POST/DELETE | `/api/members[/:id]` | Team members (owner only); the token is returned once |
| GET/DELETE | `/api/oauth/grants[/:id]` | Approved clients; revoke one |
| POST/GET | `/api/handoffs`, `/api/handoffs/:id`, POST `/api/handoffs/:id/actions` | Handoffs between agents (`claim`, `release`, `note`, `done`, `cancel`) |
| GET | `/api/coordination?project=&limit=` | The coordination log |
| POST | `/v1/logs`, `/v1/traces` | OTLP/HTTP JSON from any agent's telemetry |
| GET | `/board` | The board |
| POST | `/mcp` | MCP over Streamable HTTP |
| GET/POST/PUT | `/api/inngest` | Where the local Inngest finds the analyzer functions |

### Tables

In schema `watchtower` (`migrations/001_init.sql`, `002_brain.sql`):

| Table | Holds |
|-------|-------|
| `coding_sessions` | One row per session: `session_key` (unique), `source`, `project_slug`, `message_count`, `duration_minutes`, `files_touched`, `tools_used`, `metadata`, timestamps, a full-text `search` column, and analyzer columns (`title`, `ai_summary`, `embedding`, `embedding_model`) |
| `lessons` | One row per project and fingerprint: `kind`, `title`, `attempted`, `resolution`, `status`, `regressed`, `confidence`, `session_count`, `origin`, first and last seen |
| `lesson_sightings` | Which sessions saw which lesson: the evidence trail |
| `turns` | Every turn: `role`, `category`, `categories`, `confidence`, `classified_by`, redacted `text`, `occurred_at`, full-text `search` |
| `session_chunks` | Embedded transcript slices, written only by the optional analyzer |
| `memory_files` | Notes written through the memory tool (`/memories/notes/**`), per project, redacted |
| `oauth_clients`, `oauth_grants`, `oauth_codes`, `oauth_tokens` | Remote MCP clients and their grants; codes and tokens as hashes only |
| `handoffs`, `coordination_log` | Work left between agents; every change to it, append-only |
| `bench_tasks`, `bench_runs` | Opted-in benchmark tasks; one row per run (model, arm, pass, planted lesson followed, tokens) |
| `gateway_requests` | Per gateway request: model, tokens, latency, counts. Never content |
| `revocations` | Withdrawn lessons: why, by whom, how far they had reached; append-only |
| `guards`, `guard_events` | Signed enforcement rules; every decision they took part in, append-only |
| `members` | Team members; token hashes only. Sessions and directly written lessons carry `member_id` |
| `otel_messages` | Messages rebuilt from agent telemetry: role, redacted text, tool, model, time |
| `schema_migrations` | Which migration files have been applied |

SQL functions, callable through PostgREST: `record_lessons`,
`recall_lessons`, `recall_sessions`, `brain_stats`, `record_turns`,
`search_turns`, `turn_stats`, `forget_session`, `prune_sessions`, `digest`,
`files_overlap`, and 8.x's
`search_sessions` and `get_session_activity`.

### Session keys

`hooks/lib/session-key.sh` writes `source:<uuid>`:

```
claude:99918550-4efe-4c62-91aa-…
grok:01a0104f-e804-7a41-bbb7-a4c823c07d03
codex:0f3a…
```

It finds the tool by walking the parent process on every event.
Recognised: `claude`, `codex`, `cursor` / `cursor-agent`, `opencode`,
`grok`, `kimi`, `zai`, `minimax`. `GROK_AGENT` / `GROK_HOME`
short-circuit to `grok`. With no match it writes `claude`, because
Claude Code is the host that loads `~/.claude/settings.json` for other
tools too. The `source` column is `claude_code` for Claude Code and the
tool id otherwise.

`hooks/session-track.sh` still builds an older
`encoded-cwd/session-id` key. `session-key.sh` is the contract.

### Which project

`hooks/lib/project-slug.sh` (TypeScript: `src/project-slug.ts`)
resolves the repo name in three rungs:

1. The basename of the `origin` remote.
2. The parent of `--git-common-dir`, so a linked worktree resolves to
   its main checkout, not the worktree folder.
3. `basename(cwd)`, only when the directory is not a repo.

`GIT_DIR`, `GIT_WORK_TREE`, `GIT_CEILING_DIRECTORIES`, and the rest of
the list in `src/project-slug.ts` are scrubbed first. Results cache in
`~/.cache/watchtower/project-slug/` for `WATCHTOWER_SLUG_TTL_MIN`
minutes. If a `watchtower resolve-project` binary is on `PATH`, the
script asks it first. An omitted `cwd_is_repo` means unknown; never
default it to `false`.

### Environment

There is no `.env` in the repo. Compose sets everything the stack
needs. Outside compose, put these in `.env.local`:

| Variable | Default | Needed for |
|----------|---------|------------|
| `WATCHTOWER_REST_URL` | none | The server, with a bare PostgREST. Wins over `SUPABASE_URL` |
| `SUPABASE_URL` | none | The server, with a Supabase project (writes to `/rest/v1`) |
| `SUPABASE_SERVICE_KEY` | none | The server. A key your PostgREST accepts |
| `WATCHTOWER_PUBLIC_URL` | unset | The public https origin; turns on OAuth for remote MCP clients (needs `WATCHTOWER_API_TOKEN`) |
| `WATCHTOWER_OAUTH_PASSWORD` | the API token | The secret you type to approve a client |
| `WATCHTOWER_OAUTH_CLIENT_HOSTS` | `claude.ai` | Hosts whose OAuth client metadata documents are trusted |
| `WATCHTOWER_MCP_AUTHLESS` | unset | `read`: read-only MCP with no token (see the warning above) |
| `WATCHTOWER_GATEWAY_CAPTURE` | `errors` | Gateway: `off`, `errors` (failed tool calls only) or `full` |
| `WATCHTOWER_GATEWAY_INJECT` | `off` | Gateway: `first` or `always` adds the labelled brief |
| `WATCHTOWER_GATEWAY_UPSTREAMS` | built-in list | Gateway: extra `name=anthropic\|openai\|gemini:URL` upstreams |
| `WATCHTOWER_GATEWAY_BENCH` | unset | `1` lets benchmark runs add a poisoned lesson and watch for its canary |
| `WATCHTOWER_REVOKE_NOTICE_DAYS` | `14` | How long briefs mention a revoked lesson that agents were shown |
| `WATCHTOWER_GUARD_KEY` | derived from the API token | Key that signs guards; set it to keep signatures valid if you rotate the API token |
| `WATCHTOWER_GUARDS` | `on` | Server: `observe` stops all enforcement (kill switch). Agent side: `off` bypasses for that agent, logged |
| `WATCHTOWER_GUARD_TIMEOUT` | `1.5` | Seconds the PreToolUse hook waits before letting the call through |
| `WATCHTOWER_TEAM_MIN_SOURCES` | `2` | Teams: how many different people's sessions must back a lesson before teammates see it |
| `WATCHTOWER_MEMBER_DAILY_LESSONS` | `50` | Teams: lessons each person's agent may write per day |
| `WATCHTOWER_OTEL` | `on` | `off` disables `/v1/logs` and `/v1/traces` |
| `WATCHTOWER_OTEL_GENAI` | unset | `1` also reads generic OpenTelemetry GenAI `execute_tool` spans (Development-status conventions) |
| `WATCHTOWER_SESSION_WEBHOOK_URL` | `http://localhost:5003/webhooks/session` | Hooks |
| `WATCHTOWER_SESSION_START_URL` | `http://localhost:5003/webhooks/session-start` | Hooks |
| `WATCHTOWER_URL` | derived from the webhook URL | Hooks' recall, MCP stdio client |
| `WATCHTOWER_API_TOKEN` | empty (no auth) | Server, hooks, MCP client. Set before exposing the server |
| `WATCHTOWER_ALLOWED_ORIGINS` | empty | Server. Browser origins allowed besides localhost |
| `WATCHTOWER_RECALL` | `1` | SessionStart hook. `0` disables the brief |
| `WATCHTOWER_RECALL_TIMEOUT` | `3` | SessionStart hook, seconds |
| `WATCHTOWER_RECALL_MAX_CHARS` | `6000` | SessionStart hook. Hard cap 9,500 |
| `WATCHTOWER_CAPTURE_TOOL_ERRORS` | `1` | Stop hook. `0` sends conversation text only |
| `WATCHTOWER_PROJECT` | git origin of cwd | MCP stdio client's default project |
| `WATCHTOWER_LLM_*`, `WATCHTOWER_EMBED_*` | none | Optional analyzer, [see above](#the-optional-analyzer) |
| `WATCHTOWER_ANALYZE_DEBOUNCE` | `2m` | Optional analyzer |
| `WATCHTOWER_RECORD_TURNS`, `WATCHTOWER_RECORD_AGENT_TURNS`, `WATCHTOWER_TURNS_EXCLUDE` | on, on, none | Server. [Turns](#turns-everything-said-labelled) |
| `WATCHTOWER_RETENTION_DAYS` | empty (keep all) | Server. Daily forgetting |
| `WATCHTOWER_TERMINAL` | `1` | Shell integration. `0` pauses it |
| `WATCHTOWER_SPOOL` | `~/.local/state/watchtower/terminal.jsonl` | Shell integration and `watchtower sync` |
| `WATCHTOWER_TERMINAL_KEEP_DAYS` | `7` | `watchtower sync` |
| `WATCHTOWER_SOURCE_COLUMN` | from `session-key.sh` | Hooks, to force a `source` |
| `WATCHTOWER_SLUG_CACHE_DIR` | `~/.cache/watchtower/project-slug` | Project resolver |
| `WATCHTOWER_SLUG_TTL_MIN` | `1440` | Project resolver |
| `PORT` | `5003` | The server |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` | empty | Optional analyzer only |
| `VOYAGE_API_KEY` | empty | Optional analyzer embeddings only |

### Ports under compose

| Port | Service |
|------|---------|
| 5003 | Watchtower server |
| 54321 | PostgREST |
| 54322 | Postgres 15 + pgvector (volume `watchtower-db`) |
| 8288 | Local Inngest UI |

### Files

| Path | What it is |
|------|------------|
| `src/index.ts` | Hono server on `:5003` |
| `src/webhook/session.ts` | Ingest: validate, derive, redact, upsert by `session_key`, extract lessons |
| `src/webhook/session-start.ts` | Session start, returns the brief |
| `src/brain/` | Transcript parsing, fingerprinting, lesson extraction, recall, the brief |
| `src/api/` | The HTTP API and the bearer-token and origin guards |
| `src/mcp/` | MCP tools, the stdio entry (`watchtower-mcp`), its HTTP client |
| `src/providers/` | Pluggable LLM and embedding providers for the optional analyzer |
| `src/lib.ts` | Library entry: pure functions only |
| `src/brain/classify.ts` | Turn labels: personal, business, code, planning, idea, agent, other |
| `src/brain/turns.ts`, `src/brain/rules.ts` | Turn rows; rules export |
| `src/importers.ts` | claude.ai, ChatGPT, DeepSeek and generic chat exports |
| `src/cli/` | The `watchtower` CLI: sync, import, terminal spool |
| `src/board/` | The board's page, script and CSP |
| `hooks/shell/watchtower.{zsh,bash}` | Terminal capture |
| `migrations/003_turns.sql` | Turns, forgetting, retention |
| `migrations/004_intelligence.sql` | Error signatures, toolchain recall, file-aware recall, the digest |
| `src/brain/digest.ts` | Renders the digest |
| `src/session-adapters.ts` | `detect` / `discover` / `parse` for Codex, Cursor, OpenCode, Grok |
| `src/project-slug.ts` | Three-rung project resolver and `GIT_*` scrub |
| `src/types.ts` | `CODING_SESSION_SOURCES`, `SessionPayload`, default URL |
| `src/lib/redact.ts` | Secret stripping before insert |
| `src/lib/db.ts` | PostgREST client; refuses to start without a URL and key |
| `src/inngest/` | Optional analyzer and scanner |
| `hooks/session-ingest.sh` | Claude Code Stop hook |
| `hooks/session-track.sh` | Claude Code SessionStart hook: records the start, prints the brief |
| `hooks/prompt-recall.sh` | Optional UserPromptSubmit hook |
| `hooks/lib/transcript*.jq` | Transcript extraction for the Stop hook |
| `hooks/lib/http.sh` | Server URL and bearer token for hooks |
| `hooks/lib/session-key.sh` | `source:<uuid>` from the process tree |
| `hooks/lib/project-slug.sh` | Shell half of the project resolver |
| `hooks/lib/refuse-hosted.sh` | Refuses Braintied's hosted indexer |
| `hooks/grok/session-event.json` | Grok CLI PostToolUse fragment |
| `scripts/install-hooks.ts` | Installs hooks and patches `settings.json` |
| `migrations/001_init.sql` | Schema, tables, and search function |
| `migrations/002_brain.sql` | Lessons, recall functions, full-text search |
| `scripts/migrate.sh` | Applies migrations once each (`npm run migrate`, compose `migrate`) |
| `test/` | Unit tests, hook tests against a stub server, integration test against the stack |
| `docker/initdb/000_local_roles.sql` | PostgREST roles and grants for the compose database only |
| `docker-compose.yml` | Local Postgres, PostgREST, Inngest, server |

## Troubleshooting

| Symptom | Cause and fix |
|---------|---------------|
| `curl: (7) Failed to connect` on `/health` | The server is not running. `docker compose ps`, then `docker compose logs watchtower` |
| Stopped a Claude Code session, no new row | Check `jq` is installed, the Stop hook is in `~/.claude/settings.json`, and `echo $WATCHTOWER_SESSION_WEBHOOK_URL` is your server |
| `watchtower: refusing to POST to Braintied production` | Your webhook URL names Braintied's indexer. Point it at your own server |
| `{"error":"Validation failed"}` | The payload broke the schema. `issues` in the response names the field; `source` must be a value in `CODING_SESSION_SOURCES` |
| `{"error":"Failed to store session"}` | Read `detail`. A permission error means the PostgREST role lacks grants on `watchtower` tables |
| Tables missing after `compose up` | Check `docker compose logs migrate`. Migrations run on every `up`; you should not need `down -v` |
| No brief at session start | `curl "$WATCHTOWER_URL/api/brief?project=<repo>"`. Empty means no lessons yet for that project name. Check the hook is `~/.claude/hooks/watchtower/session-track.sh` in settings.json and `WATCHTOWER_RECALL` is not `0` |
| A lesson is wrong | `update_lesson` with `status: "dismissed"` (MCP), or `PATCH /api/lessons/<id>` |
| `401 unauthorized` | The server has `WATCHTOWER_API_TOKEN`; export the same value where the hook or MCP client runs |
| `cross-origin requests are refused` | A browser sent the request. Add its origin to `WATCHTOWER_ALLOWED_ORIGINS` if that is intended |
| Server exits at start with a credentials error | No REST URL or no `SUPABASE_SERVICE_KEY`. Compose sets both; outside compose, export them |

## What Braintied runs on top of this

[Braintied](https://www.braintied.com) built Watchtower for its own
agents. This repository is the capture client and a self-hosted brain
(lessons, error fingerprints, recall, MCP), published under
Apache-2.0. The rest of what we run (a live floor of every running
session, an operator board of what needs a human, a hosted indexer)
stays private. You can build those on the rows this client writes.

| Name | What it is |
|------|------------|
| [braintied/watchtower](https://github.com/braintied/watchtower) | This repository |
| `@braintied/watchtower-capture` | This code on [GitHub Packages](https://github.com/orgs/braintied/packages/npm/package/watchtower-capture) |
| `@braintied/watchtower` | Braintied's private fleet package. Installing it does not give you our indexer |
| `ora-watchtower.fly.dev` | Braintied's hosted indexer. The hook refuses it |
| [Releases](https://github.com/braintied/watchtower/releases) | Tagged snapshots of this tree |

To install the capture code as a package (no server):

```bash
npm install @braintied/watchtower-capture --registry=https://npm.pkg.github.com
```

GitHub Packages needs a token with `read:packages`
([how](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry)).

Want Watchtower stood up for your team, on your host and your
database? That is [consulting](https://www.braintied.com/consulting).
Email [hello@braintied.com](mailto:hello@braintied.com).

## License

Apache-2.0. Agents setting this up: [AGENTS.md](./AGENTS.md). Humans
sending a patch: [CONTRIBUTING.md](./CONTRIBUTING.md).
