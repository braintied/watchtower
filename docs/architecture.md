# Capture loop and brain

**Created:** 2026-08-17 (PT)
**Updated:** 2026-11-29 (PT)
**Version:** 5
**Repo:** braintied/watchtower
**What this is:** How the public Apache snapshot is wired

```
agent on their machine (any model)
        |                                   ^
        v                                   |  brief (SessionStart additionalContext)
Stop / SessionStart hook, disk adapter,     |  MCP tools (stdio or /mcp)
or OTLP telemetry (/v1/logs, /v1/traces)    |  memory tool (/api/memory)
        |                                   |
        v                                   |
POST http://localhost:5003/webhooks/session |
        |                                   |
        v                                   |
their Hono server (src/index.ts) -----------+
   | redact -> upsert session
   | extract lessons (src/brain, no model, inline)
   | queue optional analyzer (Inngest, debounced)
        |
        v
their PostgREST  -->  their Postgres
                      coding_sessions, lessons, lesson_sightings
                      (migrations/001_init.sql, 002_brain.sql)
```

Capture and the brain do not call a model. The optional analyzer
goes through local Inngest on port 8288 and whichever provider they
configure in `src/providers/`.

The full contract and a plain-language page for every named
service (Postgres, PostgREST, the `SUPABASE_` names, Inngest, MCP,
Fly.io) live in [README.md](../README.md). Agents:
[AGENTS.md](../AGENTS.md).

| Piece | Runs on | Writes code? | Needs an account? |
|-------|---------|--------------|-------------------|
| This snapshot | their machine | No | No |
| Their webhook server | their laptop or their host | No | No |
| Their Postgres + PostgREST | compose, or a host they pick | No | No |
| Local Inngest | compose port 8288 | No | No |
| A model provider | only if they turn the analyzer on | No | Only for a hosted provider; Ollama needs none |
| Fly.io / Render / a VM | only if they want a public URL | No | Only if they pick that host |
| `ora-watchtower.fly.dev` | Braintied | No | Never. The hook refuses it |

## Where each guarantee lives

| Guarantee | Enforced in |
|-----------|-------------|
| Transcripts never reach Braintied | `hooks/lib/refuse-hosted.sh`; hooks refuse to post when it is missing |
| Successful tool output never leaves the machine | `hooks/lib/transcript-line.jq` |
| Telemetry keeps no identity and no successful tool output | `src/otel/genai.ts` reads only role, text, tool, model and time, and reads `output` only from failed calls |
| Telemetry never replaces a richer capture | `store` in `src/otel/receiver.ts` skips sessions that already hold a transcript |
| A remote client cannot write lessons unless the owner granted it | `mcpGuard` and the read-only server in `src/oauth/routes.ts`, `src/mcp/tools.ts` |
| Two agents cannot claim the same handoff | `watchtower.transition_handoff` (row lock, one state change and its log entry per call) |
| A teammate's lesson reaches you only on approval or two people's evidence | `gateLessons` in `src/brain/service.ts`, `visibleTo` in `src/brain/team.ts`, view `watchtower.lesson_sources` |
| One person's sessions and turns are not readable by another | `viewer_owns` in `migrations/011_team.sql`, `ownsSession` in `src/brain/service.ts`, the webhook's ownership check |
| A guard blocks only if the owner made it and nobody edited it since | `signed` and `decide` in `src/brain/guards.ts`; the key is never stored |
| A slow or absent server never blocks a tool call | `hooks/pre-tool.sh` and `watchtower hook pre-tool` fail open |
| A withdrawn lesson is followed by a notice where it was shown | `revoke` in `src/brain/service.ts`, `renderRevocationNotice` in `src/brain/ledger.ts` |
| An imported record that changed in transit is dropped | `readPam` in `src/brain/ledger.ts` (content_sha256) |
| The gateway never stores a client's API key, and reaches only configured hosts | `createGateway` in `src/gateway/app.ts` (headers forwarded, not recorded; fixed upstream map; path checks) |
| Gateway injection is never silent | `wrapBlock` and the `X-Watchtower-Injected` header in `src/gateway/` |
| A benchmark's memory-on arm cannot see the task's own answer | `benchBrief` (lessons first seen before the session, minus those it saw) and the `bench` brief reason |
| Memory-tool paths stay under `/memories` | `safePath` in `src/brain/memory-tool.ts` |
| Secrets are stripped before storage | `src/lib/redact.ts`, on ingest and on every lesson write |
| A web page cannot write lessons | `rejectCrossOrigin` in `src/api/auth.ts` |
| A repeated Stop does not double count | `watchtower.record_lessons` (sightings keyed by lesson and session) |
| The brief fits the agent's hook budget | `src/brain/brief.ts` (`MAX_BRIEF_CHARS`) |
| No model unless configured | `resolveLlmProviderName` / `resolveEmbedProviderName` default to `none` |

`src/index.ts` is the local server. Sync does not overwrite it. Its
webhook `source` enum matches `CODING_SESSION_SOURCES` in
`src/types.ts`.
