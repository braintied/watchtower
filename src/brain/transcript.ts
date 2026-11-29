/**
 * One shape for a transcript, whichever producer sent it.
 *
 * The Stop hook sends `metadata.raw_content`, a flat text of
 * `[role] text` lines. Disk adapters send `messages[]`. The brain reads
 * both as an ordered list of turns.
 *
 * Roles the brain understands:
 *   user, assistant       conversation
 *   tool:<Name>           the input of a tool call whose result failed
 *                         (for Bash, the command)
 *   tool_error:<Name>     the error text that came back
 */

export interface Turn {
  index: number;
  role: 'user' | 'assistant' | 'tool' | 'tool_error' | 'other';
  tool: string | null;
  text: string;
  /** ISO time, when the producer sent one (messages[] does; raw_content does not). */
  timestamp?: string;
}

const RE_ROLE_LINE = /^\[(user|assistant|human|system|tool(?:_error|_result)?(?::[\w.\-/]+)?)\]\s?(.*)$/;

function roleOf(tag: string): { role: Turn['role']; tool: string | null } {
  if (tag === 'user' || tag === 'human') return { role: 'user', tool: null };
  if (tag === 'assistant') return { role: 'assistant', tool: null };
  const [kind, name] = tag.split(':', 2);
  if (kind === 'tool_error') return { role: 'tool_error', tool: name ?? null };
  if (kind === 'tool') return { role: 'tool', tool: name ?? null };
  return { role: 'other', tool: name ?? null };
}

/** Parse the Stop hook's flat `[role] text` transcript. */
export function parseRawContent(raw: string): Turn[] {
  const turns: Turn[] = [];
  let current: Turn | null = null;
  for (const line of raw.split('\n')) {
    const m = RE_ROLE_LINE.exec(line);
    if (m !== null) {
      if (current !== null) turns.push(current);
      const { role, tool } = roleOf(m[1] ?? 'other');
      current = { index: turns.length, role, tool, text: m[2] ?? '' };
    } else if (current !== null) {
      current.text += `\n${line}`;
    }
  }
  if (current !== null) turns.push(current);
  return turns;
}

export interface MessageLike {
  role: string;
  content: string;
  tool_name?: string;
  timestamp?: string;
}

/** Turn adapter `messages[]` into turns. */
export function turnsFromMessages(messages: MessageLike[]): Turn[] {
  return messages.map((m, index) => {
    const r = m.role.toLowerCase();
    let role: Turn['role'] = 'other';
    if (r === 'user' || r === 'human') role = 'user';
    else if (r === 'assistant' || r === 'model') role = 'assistant';
    else if (r === 'tool_error' || r === 'error') role = 'tool_error';
    else if (r === 'tool') role = 'tool';
    return { index, role, tool: m.tool_name ?? null, text: m.content, timestamp: m.timestamp };
  });
}

/** Split prose into sentences without splitting file names or versions. */
export function sentences(text: string): string[] {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/(?<=[.!?])\s+(?=[A-Z`*_(])|\n{1,}/)
    .map((s) => s.replace(/^[\s>*#-]+/, '').trim())
    .filter((s) => s.length >= 12 && s.length <= 600);
}
