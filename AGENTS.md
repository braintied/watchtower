# Watchtower — agent skill

You are standing up Watchtower capture for a company that is not
Braintied. This file is the skill. Follow it in order. Do not
improvise a connection to Braintied machines.

This tree is a generated Apache-2.0 snapshot of the capture client
in `@braintied/watchtower-capture 9.0.0`. Humans read
[README.md](./README.md) for the same setup, with a longer
explanation of every named service.

Watchtower does not call a model and does not select one. Capture
and the brain (lessons, recall, the session-start brief, MCP) work
with every model key empty.

## What you are building

A working capture loop:

```
their agent  -->  hook or disk adapter on their machine  -->  THEIR server :5003  -->  THEIR Postgres
```

Done is not "the repo clones." Done is a row in **their**
`watchtower.coding_sessions` after they stop a session in any
captured tool. Claude Code Stop is the least wiring. It is not a
requirement, and it does not lock them to Anthropic.

The brain rides on the same rows: every ingest also writes
`watchtower.lessons`, and the SessionStart hook prints them back as a
brief. Proving it is step 6.

## What you are not connecting

- `ora-watchtower.fly.dev` or `ora-watchtower.internal`
- Any Braintied-hosted database
- Floor, board, manage, recall, journeys, error fingerprints
- A shared tenancy on our Fly app

`hooks/lib/refuse-hosted.sh` returns 0 for
`ora-watchtower.fly.dev` and `ora-watchtower.internal`. The OSS Stop
hook then skips curl and still exits 0. Do not add a bypass. Do not
set `WATCHTOWER_SESSION_WEBHOOK_URL` to our host "so the demo
works." Do not put our project URL in `.env.example` or compose.

If they want us to host it: [hello@braintied.com](mailto:hello@braintied.com),
**their** host, **their** database. Point them at
[consulting](https://www.braintied.com/consulting). Then stop.

## Terms you must be able to explain

The human may not know these names. Do not skip the sentence.

| Name | What it is here | Do they need an account? |
|------|-----------------|--------------------------|
| Coding agent | The program that edits their repo (Claude Code, Cursor, Codex, Grok CLI, OpenCode, Gemini CLI, …) | n/a |
| Hook | A shell script their tool runs on Stop / SessionStart | no |
| Webhook | `http://localhost:5003/webhooks/session`, an HTTP URL **their** server listens on | no |
| [Postgres](https://www.postgresql.org/) | The database. Schema `watchtower`. Tables in `migrations/001_init.sql` | no (compose runs it) |
| [PostgREST](https://docs.postgrest.org/en/latest/) | HTTP in front of those tables. Host `http://127.0.0.1:54321`, compose `http://rest:3000` | no |
| `WATCHTOWER_REST_URL` | A bare PostgREST: compose sets `http://rest:3000`, or **their** own | no |
| `SUPABASE_URL` / `SUPABASE_SERVICE_KEY` | Names in the `@supabase/supabase-js` convention. `SUPABASE_URL` is a [Supabase project they created](https://supabase.com/docs/guides/getting-started) (the server writes to its `/rest/v1`); the key is whatever their PostgREST accepts | no, unless they choose hosted Supabase |
| [Supabase](https://supabase.com/docs/guides/getting-started) | A hosted Postgres + PostgREST product. Optional. Compose does not use supabase.com | only if they pick that host |
| [Inngest](https://www.inngest.com/docs) | Background jobs. Local UI on port 8288. Leftover analyzer only | no cloud account for localhost |
| [Docker Compose](https://docs.docker.com/get-started/get-docker/) | One command that starts Postgres, PostgREST, local Inngest, and the server | Docker Desktop / Engine |
| [Hono](https://hono.dev/) | The HTTP framework in `src/index.ts` | no |
| [Fly.io](https://fly.io/docs/launch/deploy/) | One company that will rent them a public URL. Not required. Not our app | only if they pick Fly |
| [Render](https://render.com/docs/deploys) | Same job as Fly, different vendor | only if they pick Render |
| `ora-watchtower.fly.dev` | Braintied's hosted indexer. Refuse it | never |

Capture does not call a model. The leftover analyzer currently talks
to Anthropic and Voyage **if** those keys are set. Leave them empty.

## Execute this setup

Copy the commands. Check the verify after each step.

### 1. Clone and install

```bash
git clone https://github.com/braintied/watchtower.git
cd watchtower
npm install
```

Need: [Node 22.18+](https://nodejs.org/en/download),
[Git](https://git-scm.com/downloads),
[jq](https://jqlang.github.io/jq/download/),
`curl`.

Verify: `test -f hooks/session-ingest.sh && test -f src/index.ts`

### 2. Write `.env.local` with their values

Under compose, skip this step: `docker-compose.yml` sets every value
the stack needs. Outside compose the server needs a URL and a key:
`WATCHTOWER_REST_URL` for a bare PostgREST, or `SUPABASE_URL` for a
Supabase project **they** created, plus `SUPABASE_SERVICE_KEY`.
`src/lib/db.ts` throws without them.

Webhook defaults are localhost. Leave them. Never our Fly host.
Leave every model key and `WATCHTOWER_LLM_*` / `WATCHTOWER_EMBED_*`
empty unless they asked to turn the optional analyzer on. If they
did, use the provider **they** name (Anthropic, any
OpenAI-compatible endpoint, or Ollama for fully local).

If the server will be reachable from any other machine, set
`WATCHTOWER_API_TOKEN` to a random value of theirs
(`openssl rand -hex 32`) and export the same value where the hooks
run. Do not paste it into chat, docs, or compose.

Verify: `rg -n 'ora-watchtower\.fly\.dev' .env.local` prints
nothing.

### 3. Start their stack

```bash
docker compose up --build
curl -sS http://localhost:5003/health
```

[Docker](https://docs.docker.com/get-started/get-docker/) if they
use compose. Expect `{"status":"ok","service":"watchtower"}`.
`curl -sS 'http://localhost:5003/health?deep=1'` must show
`"db":true`. `docker compose logs migrate` must end with
`schema current`.
Connection refused: compose is not up. A body from a `*.fly.dev`
host: you pointed at us. Stop and fix the URL.

Optional: `http://127.0.0.1:8288` is the local Inngest UI. They do
not need to open it for capture to work.

### 4. Install hooks if they use Claude Code

[Hook events](https://code.claude.com/docs/en/hooks). This is the
easiest prove path. Skip this step if they only use disk-adapter
tools, and POST from `src/session-adapters.ts` instead.

```bash
npx tsx scripts/install-hooks.ts --dry-run
npx tsx scripts/install-hooks.ts --url http://localhost:5003/webhooks/session
source ~/.zshrc
```

Add `--prompt-recall` only if they want lessons checked on every
prompt. Add `--no-recall` if they want capture without the brief.

Verify: `rg hooks/watchtower/session-ingest ~/.claude/settings.json`
and `test -x ~/.claude/hooks/watchtower/session-ingest.sh`
and `test -f ~/.claude/hooks/watchtower/lib/refuse-hosted.sh`.
The lib must be there: without it the hook refuses to post.

Then give agents the memory as tools (any MCP client):

```bash
npm run build
claude mcp add watchtower -- node "$PWD/dist/mcp/stdio.mjs"
```

Verify: `claude mcp list` shows `watchtower` connected.

### 5. Other tools

`src/webhook/session.ts` `source` is `CODING_SESSION_SOURCES`.
A POST with `source=grok` (or `codex`, `cursor`, `opencode`,
`gemini`) to the server is valid. Adapters live in
`src/session-adapters.ts`. Disk paths:

| Tool | Path |
|------|------|
| Codex | `~/.codex/sessions/**/rollout-*.jsonl` |
| Cursor | `~/.cursor/projects/` |
| OpenCode | `~/.local/share/opencode/opencode.db` |
| Grok CLI | `~/.grok/sessions/` |

### 5b. Other tools, terminal, chat exports (if they want them)

```bash
npm run build && npm link          # puts `watchtower` on PATH
watchtower sync --dry-run          # what Codex/Cursor/OpenCode/Grok sessions it would post
watchtower sync
watchtower install-shell           # terminal capture; ask first, it records commands
watchtower import ~/Downloads/conversations.json --dry-run   # claude.ai / ChatGPT / DeepSeek export
watchtower doctor
```

Ask before `install-shell` and before importing personal chat
exports: both record what the human typed. Tell them the switches:
`WATCHTOWER_TERMINAL=0`, `WATCHTOWER_TURNS_EXCLUDE=personal`,
`WATCHTOWER_RETENTION_DAYS`, and `watchtower forget`.

### 6. Prove a row

Stop a real session in any captured tool, then:

```bash
docker compose exec db psql -U postgres \
  -c "SELECT count(*) FROM watchtower.coding_sessions;"
```

Compose credentials live in `docker-compose.yml`.

Count must be greater than zero. Zero is a failed setup, not a
quiet system.

Then prove the brain on that project (any session with a failed
command or an error is enough; a clean session may produce none):

```bash
curl -sS "http://localhost:5003/api/stats?project=<their-repo>"
curl -sS "http://localhost:5003/api/brief?project=<their-repo>"
```

`lessons` greater than zero, and a brief that names something from
that session, means the loop is closed: the next session starts
with it. An empty brief on a project with errors is a failed setup.

### 7. Deploy only their host

If they need a public webhook, create **their**
[Fly](https://fly.io/docs/launch/deploy/) /
[Render](https://render.com/docs/deploys) / VM.
Set `WATCHTOWER_API_TOKEN` on it first: the API now reads
transcripts back out. Set `WATCHTOWER_SESSION_WEBHOOK_URL` to that
URL. Do not run
`fly deploy` against `ora-watchtower`. Do not reuse our app name.
They do not need Fly if localhost is enough.

## Files

| Path | Contract |
|------|----------|
| `src/session-adapters.ts` | `detect` / `discover` / `parse` for Codex, Cursor, OpenCode, Grok |
| `src/project-slug.ts` | three-rung resolver + `GIT_*` scrub |
| `src/types.ts` | `CODING_SESSION_SOURCES`, `SessionPayload`, localhost default URL |
| `src/index.ts` | Hono server on `:5003`: webhooks, `/api/*`, `/mcp` |
| `src/webhook/session.ts` | `source` is `CODING_SESSION_SOURCES`; extracts lessons inline |
| `src/brain/extract.ts` | deterministic lessons; no model |
| `src/brain/fingerprint.ts` | error normalization; project-scoped fingerprints |
| `src/brain/brief.ts` | the brief; budgeted under Claude Code's 10,000-char cap |
| `src/mcp/` | MCP tools; stdio entry talks HTTP, never to the database |
| `src/providers/` | optional analyzer providers; `none` is the default |
| `src/api/auth.ts` | bearer token, browser-origin refusal |
| `src/brain/classify.ts` | turn labels; deterministic |
| `src/cli/` | `watchtower` CLI; `sync` is the adapter runner |
| `src/importers.ts` | chat exports |
| `hooks/shell/` | terminal capture; never records output |
| `src/lib/db.ts` | throws without a REST URL (`WATCHTOWER_REST_URL` or `SUPABASE_URL`) and `SUPABASE_SERVICE_KEY` |
| `hooks/lib/session-key.sh` | `source:<uuid>`, process walk, no event whitelist |
| `hooks/lib/session-key.test.sh` | must-fire / must-not-fire for the walker |
| `hooks/lib/project-slug.sh` | shell half of the resolver, cache, `cwd_is_repo` |
| `hooks/lib/refuse-hosted.sh` | refuse `ora-watchtower.fly.dev` / `.internal` |
| `hooks/grok/session-event.json` | Grok CLI PostToolUse fragment |
| `hooks/session-ingest.sh` | OSS Stop hook, webhook only; sends failed tool calls |
| `hooks/session-track.sh` | SessionStart: `session-key.sh` key, prints the brief |
| `hooks/prompt-recall.sh` | opt-in UserPromptSubmit recall |
| `hooks/lib/transcript*.jq` | transcript extraction; drops successful tool output |
| `scripts/install-hooks.ts` | copies hooks and `lib/` to `~/.claude/hooks/watchtower/`, patches `settings.json` |
| `migrations/001_init.sql` | `coding_sessions` + `session_chunks` |
| `migrations/002_brain.sql` | `lessons`, `lesson_sightings`, recall functions |
| `scripts/migrate.sh` | applies migrations once each |
| `docker-compose.yml` | local Postgres / PostgREST / Inngest |

## Contracts

### session_key

`hooks/lib/session-key.sh` `watchtower_resolve_session_key`.
Requires `SESSION_ID`. Sets `SESSION_KEY`, `WATCHTOWER_SOURCE`,
`WATCHTOWER_SOURCE_COLUMN`. Shape `${WATCHTOWER_SOURCE}:${SESSION_ID}`.
Walk every event. Do not put the event name back on a whitelist.

### source

`CODING_SESSION_SOURCES` in `src/types.ts`. Keep
`src/webhook/session.ts` on that same list. A POST whose `source`
is missing from a narrower enum returns 400.

### project_slug

`src/project-slug.ts`. Shell half: `hooks/lib/project-slug.sh`.
CLI `watchtower resolve-project` when present. Exit 1 is "no
answer", not an empty slug. `cwd_is_repo` omitted means unknown.
Never coerce to `false`.

### OSS Stop payload

`session_key`, `source`, `project_slug`, `cwd`, `cwd_is_repo`,
`message_count`, `tools_used`, `files_touched`,
`session_started_at`, `session_ended_at`, `metadata.raw_content`,
`metadata.source_hook`. No `messages[]`. A server that requires
`messages` stores an empty transcript.

`raw_content` lines are `[user]`, `[assistant]`, `[tool:<Name>]` (a
failed call's input) and `[tool_error:<Name>]` (its error). Successful
tool output is never sent. `WATCHTOWER_CAPTURE_TOOL_ERRORS=0` drops
the tool lines.

### Lessons

One row per `(project_slug, fingerprint)`. `record_lessons` is the
only writer of counts and status. A repeat POST of a session must not
count twice; `dismissed` is final; a resolved error that returns is
`regressed`. Lessons are context for agents, so anything that writes
them is a prompt-injection surface: keep the browser-origin refusal,
keep redaction on write, and keep the brief's "weigh it against the
code" footer.

### Adapter

`detect` + `discover` + `parse`. `discover` is stat only. Codex
`parse` must stream. Add sources in `src/session-adapters.ts` and
open a pull request on this repository.

### Models

Do not add an Anthropic, OpenAI, xAI, or Gemini key as a setup
requirement. Capture and the brain do not call a model. Do not pin a
model version in docs or compose. The analyzer is opt-in and
provider-agnostic (`src/providers/`).

## Traps

| Trap | Tell | Response |
|------|------|----------|
| Point the hook at our Fly | `WATCHTOWER_SESSION_WEBHOOK_URL` contains `ora-watchtower` | `refuse-hosted.sh` stays; set localhost or their host |
| Treat `SUPABASE_` as "they must sign up" | you opened supabase.com before compose | compose PostgREST is enough |
| Require a model key for capture | setup blocked on `ANTHROPIC_API_KEY` | leave it empty |
| Pin a model version in their docs | "requires vendor X version Y" | delete the pin |
| Share a Braintied database as a default | their data in our project | compose or a project they created |
| Empty `coding_sessions` called success | "setup done" with zero rows | prove a row |
| Inherit `GIT_DIR` | sessions attributed to the hook's repo | keep the scrub |
| Event whitelist on session-key | another vendor's turns land on `claude:` | walk every event |
| Copy an old SessionStart key rule | `encoded-cwd/id` vs `source:uuid` | `session-key.sh` is the writer for every hook |
| Install hooks without `lib/` | refusal guard and key resolver silently missing | `install-hooks.ts` copies the whole directory; hooks refuse to post without it |
| Brief over 10,000 chars | Claude Code shows a file path, not the brief | keep the server-side budget |
| Accept browser-origin writes | a web page plants a lesson in agent context | keep `rejectCrossOrigin` |
| Expose `:5003` without a token | anyone reads recalled transcripts | `WATCHTOWER_API_TOKEN` |
| Install terminal capture or import chats without asking | their typing recorded without consent | ask; name the off switches |
| Treat project-less lessons as global | a stray terminal failure in every brief | only `agent` / `human` origin lessons are global |
| Give agents a delete tool | an agent forgets the human's history | forgetting is CLI/API only |
| Narrow `source` enum | 400 on a listed vendor | `z.enum(CODING_SESSION_SOURCES)` must stay |
| Default `cwd_is_repo` to false | attribution gap shrinks on paper | omit ≠ false |
| `readFileSync` a Codex rollout | silent drop of the largest sessions | stream |
| Deploy Fly from here against our app | `fly deploy` / app name `ora-watchtower` | their app, or stop |
| Secrets in this tree | compose, README, evidence | `.env.local` only |
| Bypass `refuse-hosted.sh` so a demo works | sessions land on our indexer | do not |

## Pull requests

Outsiders open pull requests on
[braintied/watchtower](https://github.com/braintied/watchtower).
That is the door. Capture bugs, adapter fixes, hook fixes, and doc
fixes belong here.

This snapshot is generated from a private package. An accepted PR
is folded back and re-synced. Do not expect access to that package.
Do not add a second capture hook beside `hooks/session-ingest.sh`.
Do not add a connection to `ora-watchtower.fly.dev`.

## Verify

```bash
npm run typecheck
curl -sS http://localhost:5003/health   # after compose
```

`npm run typecheck` still covers the leftover Hono/Inngest server.

Empty the refuse denylist and a POST to `ora-watchtower.fly.dev`
must start succeeding: that is a failed change, not a cleanup.

## Do not

- Do not point `WATCHTOWER_SESSION_WEBHOOK_URL` at `ora-watchtower.fly.dev`.
- Do not treat `ora-watchtower` as the product name.
- Do not deploy using the app name `ora-watchtower`.
- Do not put Braintied credentials in `.env.example`, compose, or docs.
- Do not call an empty `coding_sessions` table a successful setup.
- Do not add a bypass to `hooks/lib/refuse-hosted.sh`.
- Do not require a model API key for capture.
- Do not force-push `main`.

## Escalation

Stop and ask the human when the fix needs a production deploy, a
new npm package name, or deleting a remote. Bring the file:line
and a recommendation, not a menu.

Humans: [README.md](./README.md).
