# Watchtower

Apache-2.0 capture client. Humans: [README.md](./README.md).
Agents: [AGENTS.md](./AGENTS.md). Wiring:
[docs/architecture.md](./docs/architecture.md).

## Do not

- Do not point `WATCHTOWER_SESSION_WEBHOOK_URL` at
  `ora-watchtower.fly.dev`. That host is Braintied's. The hook
  refuses it.
- Do not treat `ora-watchtower` as the product name. The product
  is Watchtower. The public package is
  `@braintied/watchtower-capture`.
- Do not deploy using the Fly app name `ora-watchtower`.
- Do not require a model API key for capture or the brain. Leave
  every model key and `WATCHTOWER_LLM_*` / `WATCHTOWER_EMBED_*`
  empty unless they asked for the optional analyzer.
- Do not let anything write lessons from a browser origin, and do
  not remove redaction on lesson writes: lessons are injected into
  agents' context.

## Verify

```bash
npm run verify                 # typecheck, unit tests, hook tests, build
docker compose up --build -d && npm run test:db
curl -sS 'http://localhost:5003/health?deep=1'
```
