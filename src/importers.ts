/**
 * Importers for chat exports: conversations you had outside a coding
 * tool, so the brain and the turn history cover them too.
 *
 *   claude_ai  claude.ai / Claude desktop: Settings > Privacy > Export data,
 *              conversations.json (`chat_messages`, `sender`)
 *   chatgpt    ChatGPT: Settings > Data controls > Export, conversations.json
 *              (`mapping` tree, `author.role`, `content.parts`)
 *   deepseek   DeepSeek's export. Its shape is not documented; it is read
 *              by the same tolerant reader as `import`, which understands
 *              both shapes above plus plain `messages` arrays and
 *              `fragments`. Check `watchtower import --dry-run` first.
 *   import     anything else: a JSON array of conversations, one
 *              conversation object, or JSONL of {role, content} lines
 *
 * Pure: file text in, SessionPayloads out. `watchtower import` posts them.
 */

import type { CapturedMessage, SessionPayload } from './types.js';

export type ImportSource = 'claude_ai' | 'chatgpt' | 'deepseek' | 'import';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

function toIso(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  if (typeof v === 'string' && v !== '') {
    const n = Number(v);
    if (!Number.isNaN(n) && /^\d+(\.\d+)?$/.test(v)) return toIso(n);
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  }
  return null;
}

/** Text from any of the content shapes exports use. */
export function textOf(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(textOf).filter((t) => t !== '').join('\n');
  if (!isObj(v)) return '';
  if (typeof v.text === 'string') return v.text;
  if (v.parts !== undefined) return textOf(v.parts);
  if (v.content !== undefined) return textOf(v.content);
  if (v.fragments !== undefined) return textOf(v.fragments);
  return '';
}

function roleOf(m: Obj): string {
  const raw = str(m.sender) ?? str(m.role) ?? (isObj(m.author) ? str(m.author.role) : null) ?? str(m.from) ?? str(m.type) ?? '';
  const r = raw.toLowerCase();
  if (r === 'human' || r === 'user' || r === 'request') return 'user';
  if (r === 'assistant' || r === 'ai' || r === 'bot' || r === 'model' || r === 'response' || r === 'claude' || r === 'chatgpt') return 'assistant';
  return r;
}

function messageOf(m: Obj): CapturedMessage | null {
  const role = roleOf(m);
  if (role !== 'user' && role !== 'assistant') return null; // system, tool scaffolding
  const content = textOf(m.content ?? m.text ?? m.message ?? m.fragments).trim();
  const fromText = str(m.text);
  const text = content !== '' ? content : (fromText ?? '').trim();
  if (text === '') return null;
  const ts = toIso(m.created_at ?? m.create_time ?? m.timestamp ?? m.inserted_at ?? m.updated_at) ?? new Date(0).toISOString();
  return { role, content: text.slice(0, 20_000), timestamp: ts };
}

/** ChatGPT-style mapping tree: walk from current_node up to the root. */
function messagesFromMapping(mapping: Obj, current: string | null): CapturedMessage[] {
  const nodes = mapping as Record<string, Obj>;
  let id = current;
  if (id === null || nodes[id] === undefined) {
    // No current node: take the newest leaf.
    const leaves = Object.entries(nodes).filter(([, n]) => !Array.isArray(n.children) || (n.children as unknown[]).length === 0);
    id = leaves.at(-1)?.[0] ?? null;
  }
  const chain: CapturedMessage[] = [];
  const seen = new Set<string>();
  while (id !== null && !seen.has(id)) {
    seen.add(id);
    const node = nodes[id];
    if (node === undefined) break;
    const msg = isObj(node.message) ? node.message : null;
    if (msg !== null) {
      const m = messageOf(msg);
      if (m !== null) chain.push(m);
    }
    id = str(node.parent);
  }
  return chain.reverse();
}

export interface ImportedConversation {
  id: string;
  title: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  messages: CapturedMessage[];
}

function conversationOf(c: Obj, index: number): ImportedConversation | null {
  let messages: CapturedMessage[] = [];
  if (Array.isArray(c.chat_messages)) messages = (c.chat_messages as unknown[]).filter(isObj).map(messageOf).filter((m): m is CapturedMessage => m !== null);
  else if (isObj(c.mapping)) messages = messagesFromMapping(c.mapping, str(c.current_node));
  else if (Array.isArray(c.messages)) messages = (c.messages as unknown[]).filter(isObj).map(messageOf).filter((m): m is CapturedMessage => m !== null);
  else if (Array.isArray(c.history)) messages = (c.history as unknown[]).filter(isObj).map(messageOf).filter((m): m is CapturedMessage => m !== null);
  if (messages.length === 0) return null;
  const id = str(c.uuid) ?? str(c.id) ?? str(c.conversation_id) ?? `conversation-${index}`;
  return {
    id,
    title: str(c.name) ?? str(c.title),
    createdAt: toIso(c.created_at ?? c.create_time ?? c.inserted_at),
    updatedAt: toIso(c.updated_at ?? c.update_time),
    messages,
  };
}

/** Parse an export file's text into conversations. */
export function parseExport(text: string): ImportedConversation[] {
  const trimmed = text.trim();
  if (trimmed === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // JSONL: one message per line, grouped by conversation id when present.
    const groups = new Map<string, CapturedMessage[]>();
    for (const line of trimmed.split('\n')) {
      try {
        const o = JSON.parse(line) as unknown;
        if (!isObj(o)) continue;
        const m = messageOf(o);
        if (m === null) continue;
        const key = str(o.conversation_id) ?? str(o.session_id) ?? str(o.chat_id) ?? 'conversation-0';
        groups.set(key, [...(groups.get(key) ?? []), m]);
      } catch {
        // torn line
      }
    }
    return [...groups.entries()].map(([id, messages]) => ({ id, title: null, createdAt: messages[0]?.timestamp ?? null, updatedAt: messages.at(-1)?.timestamp ?? null, messages }));
  }
  let list: unknown[];
  if (Array.isArray(parsed)) list = parsed;
  else if (isObj(parsed) && Array.isArray(parsed.conversations)) list = parsed.conversations as unknown[];
  else if (isObj(parsed) && Array.isArray(parsed.data)) list = parsed.data as unknown[];
  else list = [parsed];
  return list.filter(isObj).map(conversationOf).filter((c): c is ImportedConversation => c !== null);
}

/** Guess the source from the file's shape. */
export function detectSource(text: string): ImportSource {
  const head = text.slice(0, 20_000);
  if (/"chat_messages"\s*:/.test(head) && /"sender"\s*:/.test(head)) return 'claude_ai';
  if (/"mapping"\s*:/.test(head) && /"current_node"\s*:/.test(head)) return 'chatgpt';
  if (/deepseek/i.test(head) || /"fragments"\s*:/.test(head)) return 'deepseek';
  return 'import';
}

export function toPayloads(conversations: ImportedConversation[], source: ImportSource, project: string | null): SessionPayload[] {
  return conversations.map((c) => {
    const times = c.messages.map((m) => m.timestamp).filter((t) => !t.startsWith('1970'));
    return {
      session_key: `${source}:${c.id}`,
      source,
      project_slug: project ?? undefined,
      messages: c.messages,
      message_count: c.messages.length,
      session_started_at: c.createdAt ?? times[0],
      session_ended_at: c.updatedAt ?? times.at(-1),
      metadata: { title: c.title, imported: true, import_source: source },
    };
  });
}
