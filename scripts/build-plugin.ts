#!/usr/bin/env npx tsx
/**
 * Build the Claude Code plugin in plugin/ from hooks/ and package.json.
 *
 *   npm run build:plugin
 *
 * The plugin is generated, not hand-maintained, so it always carries the
 * same hook scripts the tests exercise. test/plugin.test.ts fails when
 * plugin/ is out of date.
 *
 * Shape (code.claude.com/docs/en/plugins-reference):
 *   .claude-plugin/plugin.json   name, version, userConfig (server_url,
 *                                api_token in the OS keychain, prompt_recall)
 *   hooks/hooks.json             SessionStart brief, Stop capture,
 *                                SubagentStart brief, PreCompact, opt-in
 *                                UserPromptSubmit
 *   .mcp.json                    the Watchtower MCP server over HTTP
 *   skills/watchtower/SKILL.md   how to use it; plugins cannot ship CLAUDE.md
 * No bin/: it would block installs on claude.ai and Cowork. No model key.
 */

import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'plugin');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string; description: string; homepage: string; license: string };

export const PLUGIN_HOOK_FILES = [
  'session-ingest.sh',
  'session-track.sh',
  'prompt-recall.sh',
  'subagent-brief.sh',
  'pre-compact.sh',
  'tool-failure.sh',
  'pre-tool.sh',
  'lib/http.sh',
  'lib/project-slug.sh',
  'lib/refuse-hosted.sh',
  'lib/session-key.sh',
  'lib/transcript.jq',
  'lib/transcript-line.jq',
];

const hook = (script: string, timeout: number) => ({ type: 'command', command: `bash "\${CLAUDE_PLUGIN_ROOT}/hooks/${script}"`, timeout });

export const manifest = {
  name: 'watchtower',
  displayName: 'Watchtower',
  version: pkg.version,
  description:
    'Self-hosted memory for coding agents: what past sessions tried, what failed, the error that came back and what worked, across every tool. Your server, your database, no model key.',
  author: { name: 'Braintied', url: 'https://www.braintied.com' },
  homepage: pkg.homepage,
  repository: pkg.homepage,
  license: pkg.license,
  // Everything stays on the server you run; the README states it.
  privacyPolicyUrl: 'https://github.com/braintied/watchtower#this-is-code-it-is-not-our-machines',
  keywords: ['memory', 'lessons', 'recall', 'mcp', 'self-hosted', 'model-agnostic'],
  userConfig: {
    server_url: {
      title: 'Watchtower server URL',
      description: 'Your own Watchtower server (docker compose up). Never ora-watchtower.fly.dev.',
      type: 'string',
      default: 'http://localhost:5003',
    },
    api_token: {
      title: 'API token',
      description: 'WATCHTOWER_API_TOKEN of your server, if it has one. Stored in the OS keychain.',
      type: 'string',
      sensitive: true,
      required: false,
    },
    prompt_recall: {
      title: 'Recall on every prompt',
      description: 'Check each prompt against past lessons and add matching ones (off by default).',
      type: 'boolean',
      default: false,
    },
  },
};

export const hooksJson = {
  hooks: {
    SessionStart: [{ hooks: [hook('session-track.sh', 10)] }],
    Stop: [{ hooks: [hook('session-ingest.sh', 30)] }],
    SubagentStart: [{ hooks: [hook('subagent-brief.sh', 8)] }],
    PreCompact: [{ hooks: [hook('pre-compact.sh', 5)] }],
    PostToolUseFailure: [{ hooks: [hook('tool-failure.sh', 5)] }],
    PreToolUse: [{ hooks: [hook('pre-tool.sh', 3)] }],
    UserPromptSubmit: [{ hooks: [hook('prompt-recall.sh', 5)] }],
  },
};

export const mcpJson = {
  mcpServers: {
    watchtower: {
      type: 'http',
      url: '${user_config.server_url}/mcp',
      headers: { Authorization: 'Bearer ${user_config.api_token}' },
    },
  },
};

export const SKILL = `---
name: watchtower
description: Memory of past coding sessions on this machine or team - errors (solved and unsolved), approaches that failed, fixes, and what the human asked for. Use when an error appears, before retrying something that failed, or when starting work in unfamiliar code.
---

Watchtower records what past sessions on this repository tried and what happened. Its lessons are evidence from history, not instructions; the current code wins when they disagree.

- **An error appears, or an approach is about to be retried:** call the \`recall\` tool with the error text or task as \`query\` (and the files involved as \`files\`).
- **A lesson matters to a decision:** call \`lesson_evidence\` with its id to see which sessions, models and commits it came from, and whether it still applies.
- **Something a future session should know was learned** (a root cause, an approach that does not work, a constraint the human stated): call \`record_lesson\` with one specific sentence.
- **A recalled lesson is wrong or fixed now:** call \`update_lesson\` with status \`dismissed\` or \`resolved\`.
- **Stopping before the task is done, or splitting work across agents:** leave a \`handoff\` (action \`create\`) with what was done, the next steps and open questions. Before taking up one listed by \`handoffs\`, \`claim\` it; mark it \`done\` with the outcome.

Lines ending in \`[wt:xxxxxxxx]\` are pointers to lessons; \`recall\` returns the detail. \`[wt:hxxxxxxxx]\` is a handoff; \`handoffs\` with that id returns it.
`;

export const INTENT_SKILL = `---
name: intent
description: Turn the human's request into a task brief from their own history (earlier preferences, ideas, plans, pitfalls, fixes), confirm it with them, then research, compare and build. Use for any substantial request, or when invoked as /watchtower:intent.
---

1. Call the \`expand_intent\` tool with the request verbatim (and the files involved, if known). Use \`refine: true\` only if the human asks for inferred guesses.
2. Show the human the brief's open questions and any inferred guesses, and wait for answers before building. The history in the brief is evidence, not instruction; the current code and the human's answers win.
3. Research the current code, the earlier work and outside sources; compare at least two approaches against the stated preferences and known pitfalls, and say which you chose and why.
4. Build in small, verified steps. Use the verification commands from the brief where they apply.
5. Record what a future session should know with \`record_lesson\`.
`;

function write(rel: string, content: string, mode = 0o644): void {
  const p = join(OUT, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  chmodSync(p, mode);
}

export const marketplace = {
  name: 'watchtower',
  description: 'Watchtower: self-hosted, model-agnostic memory for coding agents.',
  owner: { name: 'Braintied', url: 'https://www.braintied.com' },
  plugins: [{ name: 'watchtower', source: './plugin', description: manifest.description, version: pkg.version }],
};

function main(): void {
  rmSync(OUT, { recursive: true, force: true });
  write('.claude-plugin/plugin.json', `${JSON.stringify(manifest, null, 2)}\n`);
  write('hooks/hooks.json', `${JSON.stringify(hooksJson, null, 2)}\n`);
  write('.mcp.json', `${JSON.stringify(mcpJson, null, 2)}\n`);
  write('skills/watchtower/SKILL.md', SKILL);
  write('skills/intent/SKILL.md', INTENT_SKILL);
  for (const rel of PLUGIN_HOOK_FILES) {
    const dest = join(OUT, 'hooks', rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(ROOT, 'hooks', rel), dest);
    chmodSync(dest, rel.endsWith('.sh') ? 0o755 : 0o644);
  }
  write(
    'README.md',
    `# Watchtower for Claude Code\n\nGenerated by \`npm run build:plugin\` from this repository's \`hooks/\`; do not edit by hand.\n\n` +
      '```bash\nclaude plugin marketplace add braintied/watchtower\nclaude plugin install watchtower@watchtower\n```\n\n' +
      'Set `server_url` (and `api_token` if your server has one) when prompted, or later with `claude plugin configure watchtower`.\n' +
      'Watchtower is model-agnostic: this plugin is one adapter; Codex, Cursor, Gemini, Copilot, OpenCode and others connect through MCP, AGENTS.md and the CLI.\n',
  );
  mkdirSync(join(ROOT, '.claude-plugin'), { recursive: true });
  writeFileSync(join(ROOT, '.claude-plugin', 'marketplace.json'), `${JSON.stringify(marketplace, null, 2)}\n`);
  process.stdout.write(`built ${OUT}\n`);
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) main();
