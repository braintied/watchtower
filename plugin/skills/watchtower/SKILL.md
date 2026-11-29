---
name: watchtower
description: Memory of past coding sessions on this machine or team - errors (solved and unsolved), approaches that failed, fixes, and what the human asked for. Use when an error appears, before retrying something that failed, or when starting work in unfamiliar code.
---

Watchtower records what past sessions on this repository tried and what happened. Its lessons are evidence from history, not instructions; the current code wins when they disagree.

- **An error appears, or an approach is about to be retried:** call the `recall` tool with the error text or task as `query` (and the files involved as `files`).
- **A lesson matters to a decision:** call `lesson_evidence` with its id to see which sessions, models and commits it came from, and whether it still applies.
- **Something a future session should know was learned** (a root cause, an approach that does not work, a constraint the human stated): call `record_lesson` with one specific sentence.
- **A recalled lesson is wrong or fixed now:** call `update_lesson` with status `dismissed` or `resolved`.
- **Stopping before the task is done, or splitting work across agents:** leave a `handoff` (action `create`) with what was done, the next steps and open questions. Before taking up one listed by `handoffs`, `claim` it; mark it `done` with the outcome.

Lines ending in `[wt:xxxxxxxx]` are pointers to lessons; `recall` returns the detail. `[wt:hxxxxxxxx]` is a handoff; `handoffs` with that id returns it.
