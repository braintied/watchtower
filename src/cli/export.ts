/**
 * Where `watchtower export-rules --target auto` writes, per tool.
 *
 * One native file per tool the repo uses, and never two files the same
 * tool reads (it would load the lessons twice):
 *
 *   Claude Code  .claude/rules/watchtower.md. An unscoped rule loads at
 *                launch like .claude/CLAUDE.md and survives compaction,
 *                and unlike a new root CLAUDE.md it does not switch off
 *                Claude Code's AGENTS.md fallback (v2.1.277+).
 *   AGENTS.md    Codex, Cursor, Copilot, Windsurf and others read it.
 *                Claude Code reads it only when no CLAUDE.md exists, so
 *                in that case the Claude rules file is skipped.
 *   Cursor       .cursor/rules/watchtower.mdc, only when AGENTS.md is not
 *                written (Cursor reads AGENTS.md too).
 *   Gemini CLI   a block in GEMINI.md when the repo has one.
 *   Copilot      a block in .github/copilot-instructions.md when the repo
 *                has one and no AGENTS.md.
 *   ruler        a source file in .ruler/, and nothing else: ruler
 *                regenerates the tool files and would wipe a block.
 *
 * Pure: takes an `exists` function so it can be tested without a disk.
 */

import path from 'node:path';

export type ExportFormat = 'block' | 'whole' | 'cursor';

export interface ExportTarget {
  tool: string;
  file: string;
  /** block: managed block inside a shared file; whole: Watchtower owns the file; cursor: .mdc with frontmatter */
  format: ExportFormat;
}

export interface ExportPlan {
  targets: ExportTarget[];
  warnings: string[];
}

export function planExport(dir: string, exists: (p: string) => boolean): ExportPlan {
  const at = (...p: string[]) => path.join(dir, ...p);
  const warnings: string[] = [];
  const targets: ExportTarget[] = [];

  if (exists(at('.ruler'))) {
    targets.push({ tool: 'ruler', file: at('.ruler', 'watchtower.md'), format: 'whole' });
    warnings.push('ruler detected: wrote a source file in .ruler/; run `ruler apply` to regenerate the tool files.');
    return { targets, warnings };
  }
  if (exists(at('.rulesync'))) {
    warnings.push('rulesync detected: it regenerates tool files and would wipe a Watchtower block. Add `watchtower export-rules` output to your rulesync sources instead; nothing was written.');
    return { targets, warnings };
  }

  const hasClaudeMd = exists(at('CLAUDE.md')) || exists(at('.claude', 'CLAUDE.md')) || exists(at('CLAUDE.local.md'));
  const usesClaude = hasClaudeMd || exists(at('.claude'));
  const hasAgents = exists(at('AGENTS.md'));
  const usesCursor = exists(at('.cursor')) || exists(at('.cursorrules'));
  const hasGemini = exists(at('GEMINI.md'));
  const hasCopilot = exists(at('.github', 'copilot-instructions.md'));

  // AGENTS.md is the shared standard: write it when the repo has one, or
  // when nothing more specific is present.
  const writeAgents = hasAgents || (!usesClaude && !usesCursor && !hasGemini && !hasCopilot);
  if (writeAgents) targets.push({ tool: 'agents.md', file: at('AGENTS.md'), format: 'block' });
  if (exists(at('AGENTS.override.md'))) {
    warnings.push('AGENTS.override.md exists: Codex reads it instead of AGENTS.md in this directory, so Codex will not see the block.');
  }

  // Claude Code reads AGENTS.md only as a fallback when there is no CLAUDE.md.
  const claudeReadsAgents = writeAgents && !hasClaudeMd;
  if (usesClaude && !claudeReadsAgents) targets.push({ tool: 'claude-code', file: at('.claude', 'rules', 'watchtower.md'), format: 'whole' });

  if (usesCursor && !writeAgents) targets.push({ tool: 'cursor', file: at('.cursor', 'rules', 'watchtower.mdc'), format: 'cursor' });
  if (hasGemini) targets.push({ tool: 'gemini-cli', file: at('GEMINI.md'), format: 'block' });
  if (hasCopilot && !writeAgents) targets.push({ tool: 'copilot', file: at('.github', 'copilot-instructions.md'), format: 'block' });

  return { targets, warnings };
}

/** The single-target form, for --target claude|claude-md|agents|cursor. */
export function singleTarget(dir: string, target: string): ExportTarget | null {
  switch (target) {
    case 'claude':
      return { tool: 'claude-code', file: path.join(dir, '.claude', 'rules', 'watchtower.md'), format: 'whole' };
    case 'claude-md':
      return { tool: 'claude-code', file: path.join(dir, 'CLAUDE.md'), format: 'block' };
    case 'agents':
      return { tool: 'agents.md', file: path.join(dir, 'AGENTS.md'), format: 'block' };
    case 'cursor':
      return { tool: 'cursor', file: path.join(dir, '.cursor', 'rules', 'watchtower.mdc'), format: 'cursor' };
    default:
      return null;
  }
}
