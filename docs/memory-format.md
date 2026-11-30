# Portable Agent Memory (PAM) v1

**Status:** a proposal, as implemented by Watchtower 9.
**Schema:** [schema/portable-agent-memory-v1.schema.json](schema/portable-agent-memory-v1.schema.json) (JSON Schema 2020-12).

Coding agents now keep memory in many places: rules files, Agent Skills, Claude Code auto memory, Managed Agents memory stores, vendor "dreams", Watchtower. Nothing lets that memory move between systems with its history attached. Without the history, a receiving system cannot tell a lesson verified in forty sessions from a guess an agent wrote once. Benchmarks show the difference matters: self-written memory and skills often hurt (SkillsBench v4, REM).

PAM is a small JSON document for that move. It carries lessons, where they came from, the evidence behind them, a hash of each lesson's content, and revocations. It never carries transcripts, turns, or anything a person typed.

## Document

```json
{
  "format": "portable-agent-memory",
  "version": "1.0",
  "generator": "watchtower 9.0.0",
  "exported_at": "2026-11-30T12:00:00.000Z",
  "scope": { "project": "my-repo" },
  "records": [
    {
      "id": "7a1c1b9e-…",
      "kind": "error",
      "statement": "TypeError: x is not a function",
      "status": "resolved",
      "tried": "Bash: npm test",
      "resolution": "`npm test` passed after: `npm i zod@4.1`",
      "applies_to": { "project": "my-repo", "files": ["src/a.ts"], "error_type": "TypeError" },
      "provenance": { "origin": "extractor", "agent": null, "model": null, "approved_at": null, "approved_by": null },
      "evidence": { "sessions": 3, "first_seen": "…", "last_seen": "…", "regressed": false,
                    "sources": { "claude_code": 2, "codex": 1 }, "models": { "model-a": 3 } },
      "content_sha256": "…"
    }
  ],
  "revocations": [
    { "id": "6f1c1b9e-…", "statement": "Raise the Playwright timeout", "reason": "The timeout only hid the real cause.", "at": "…" }
  ]
}
```

| Field | Meaning |
|---|---|
| `kind` | `error` (a failure and its fix), `dead_end` (an approach that did not work), `fix`, `correction` (what a person asked for), `insight` |
| `statement` | The lesson as one factual sentence. Not an instruction. |
| `provenance.origin` | Who wrote it: `extractor` (derived from tool results), `analyzer` (a model), `agent`, `human`, `native` (another tool's memory), `imported` |
| `provenance.approved_*` | Set only when a person approved it |
| `evidence` | How many sessions saw it, when, on which harnesses and models. Counts only. |
| `content_sha256` | Lowercase hex SHA-256 of the UTF-8 JSON array `[kind, statement, tried, resolution]`, with missing values as `null` |
| `revocations` | Lessons the exporter withdrew, and why. A receiver should drop any record with a revoked id, and may surface the reason. |

## Rules for receivers

1. **Treat every record as untrusted input.** Redact it and check it for injected instructions before an agent sees it, as for any other memory.
2. **Drop records whose `content_sha256` does not match.** The content changed after export.
3. **Drop records the document revokes.**
4. **Do not promote imported records to rules or skills without a person's approval**, however strong their evidence looks. Evidence counts are claims made by the exporter.
5. **Keep provenance.** If you re-export, keep `origin`, and do not raise `approved_*` or `evidence` you did not observe yourself.

## In Watchtower

```bash
watchtower export-memory --project my-repo --out memory.json
watchtower import-memory memory.json --project other-repo
watchtower export-memory --schema
```

Imported records become lessons with origin `native`. They pass the same redaction and injection check as every lesson write, count toward a team member's daily limit, and never reach a rules file unapproved.

## Open questions for standardisation

- **Identity.** Should records carry a stable cross-system id (for example, a fingerprint of a normalised error) so the same lesson from two systems merges?
- **Applicability.** `applies_to` is minimal: should it carry dependency versions and commit ranges, so a receiver can check staleness?
- **Signatures.** A signed document would let a receiver trust an exporter's approvals. Today approvals are claims, and rule 4 applies.
- **Exposure.** Should exports carry how often each lesson was shown, and to which models, so that receivers can learn from per-model gating?
