# Contributing

This repository is the public Apache-2.0 capture client for
Watchtower. Open issues and pull requests here.

| Change | Where it lands |
|--------|----------------|
| Adapters, session-key, project-slug, types | `src/` in this repo |
| Webhook-only Stop hook | `hooks/session-ingest.sh` |
| Lesson extraction, fingerprints, recall, the brief | `src/brain/`, `migrations/` |
| MCP tools | `src/mcp/tools.ts` |
| Model providers for the analyzer | `src/providers/` |
| Docs for humans | `README.md` |
| Docs for agents | `AGENTS.md` |

This tree is also generated from a private package. An accepted PR
is folded back into that package and re-synced, so the next
snapshot includes it. You do not need access to the private package
to contribute.

Do not add a connection to `ora-watchtower.fly.dev`. Do not put
secrets in docs, compose, or examples. Local values belong in
`.env.local`.

Before a pull request: `npm run verify`. With Docker:
`docker compose up --build -d && npm run test:db`.
A new extraction pattern needs a test that it fires and one that
ordinary progress text does not (`test/brain.test.ts`).

Setup for a reviewer: [README.md](./README.md).
Agent rules: [AGENTS.md](./AGENTS.md).
