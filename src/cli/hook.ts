/**
 * One hook vocabulary for every harness.
 *
 * No hook standard exists; every harness names its events and fields
 * differently, and most loosely follow Claude Code's. `watchtower hook
 * EVENT --harness NAME` reads the harness's JSON on stdin, maps it to
 * Watchtower's own events, calls the server, and prints the result in the
 * shape the harness takes (Claude Code-style JSON by default, or plain
 * text, which many harnesses add to context).
 *
 *   Watchtower event   Claude Code          Gemini CLI       Codex / Copilot / Cursor
 *   session-start      SessionStart         SessionStart     SessionStart / sessionStart
 *   prompt             UserPromptSubmit     BeforeAgent      UserPromptSubmit / beforeSubmitPrompt
 *   tool-failure       PostToolUseFailure   AfterTool (err)  PostToolUse (error)
 *   subagent-start     SubagentStart        -                SubagentStart
 *   pre-compact        PreCompact           PreCompress      PreCompact
 *
 * Field names differ too; normalizeHookInput accepts the common variants.
 * It never fails the harness: any error prints nothing and exits 0.
 */

export const HOOK_EVENTS = ['session-start', 'prompt', 'tool-failure', 'subagent-start', 'pre-compact'] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

export interface NormalizedHook {
  session_id: string | null;
  cwd: string | null;
  prompt: string | null;
  tool: string | null;
  tool_input: string | null;
  error: string | null;
  model: string | null;
  agent_type: string | null;
  reason: string | null;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : typeof v === 'number' ? String(v) : null);
function first(o: Obj, ...paths: string[]): string | null {
  for (const p of paths) {
    let cur: unknown = o;
    for (const k of p.split('.')) cur = isObj(cur) ? cur[k] : Array.isArray(cur) ? cur[Number(k)] : undefined;
    const s = str(cur);
    if (s !== null) return s;
    if (isObj(cur) || Array.isArray(cur)) {
      const j = JSON.stringify(cur);
      if (j !== '{}' && j !== '[]') return j;
    }
  }
  return null;
}

export function normalizeHookInput(raw: unknown): NormalizedHook {
  const o = isObj(raw) ? raw : {};
  const toolResponse = isObj(o.tool_response) ? o.tool_response : isObj(o.toolResult) ? o.toolResult : null;
  const failed = toolResponse !== null && (toolResponse.is_error === true || toolResponse.success === false || (typeof toolResponse.exit_code === 'number' && toolResponse.exit_code !== 0) || (typeof toolResponse.exitCode === 'number' && toolResponse.exitCode !== 0));
  const error =
    first(o, 'error', 'error_message', 'tool_response.error', 'toolResult.error', 'tool_error') ??
    (failed && toolResponse !== null ? first(toolResponse, 'stderr', 'output', 'content', 'message') : null);
  return {
    session_id: first(o, 'session_id', 'sessionId', 'conversation_id', 'conversationId', 'thread_id', 'threadId', 'chat_id'),
    cwd: first(o, 'cwd', 'workspaceRoot', 'workspace_root', 'workspace_roots.0', 'workspaceFolder', 'directory', 'project_dir'),
    prompt: first(o, 'prompt', 'user_prompt', 'userPrompt', 'input', 'message', 'text'),
    tool: first(o, 'tool_name', 'toolName', 'tool.name', 'name'),
    tool_input: first(o, 'tool_input.command', 'toolInput.command', 'tool_input.cmd', 'tool_input.file_path', 'tool_input', 'toolInput', 'arguments'),
    error: error === null ? null : error.slice(0, 4000),
    model: first(o, 'model.id', 'model.name', 'model', 'model_id', 'modelId'),
    agent_type: first(o, 'agent_type', 'subagent_type', 'agentType'),
    reason: first(o, 'source', 'reason', 'trigger'),
  };
}

const CLAUDE_EVENT: Record<HookEvent, string> = {
  'session-start': 'SessionStart',
  prompt: 'UserPromptSubmit',
  'tool-failure': 'PostToolUseFailure',
  'subagent-start': 'SubagentStart',
  'pre-compact': 'PreCompact',
};

/** Shape the context for the harness: Claude-style JSON, or plain text. */
export function formatHookOutput(event: HookEvent, context: string, format: 'claude' | 'text'): string {
  if (context === '') return '';
  if (format === 'text' || event === 'pre-compact') return `${context}\n`;
  return `${JSON.stringify({ hookSpecificOutput: { hookEventName: CLAUDE_EVENT[event], additionalContext: context } })}\n`;
}

export const PRE_COMPACT_NOTE = 'In the summary, keep any Watchtower lesson ids ([wt:xxxxxxxx]) that came up in this session, and note for each whether it applied.';
