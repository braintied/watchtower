/**
 * What is this turn about?
 *
 *   personal   life outside work: family, health, feelings, plans for the weekend
 *   business   customers, money, the company, the market, hiring, legal
 *   code       the software itself: files, errors, tests, builds, APIs
 *   planning   what to do and when: steps, priorities, deadlines, roadmaps
 *   idea       what could be: "what if", concepts, things to explore
 *   agent      what the agent did (assistant turns, tool calls, tool errors)
 *   other      too short or too generic to say
 *
 * Deterministic and cheap: weighted patterns plus structural signals (code
 * fences, paths, stack traces), so every turn is labelled at ingest with no
 * model. A turn can carry several labels ("plan the pricing page" is both
 * planning and business); `category` is the strongest. The optional
 * analyzer re-labels low-confidence turns with a model, and a human can
 * correct any label through the API.
 */

export const TURN_CATEGORIES = ['personal', 'business', 'code', 'planning', 'idea', 'agent', 'other'] as const;
export type TurnCategory = (typeof TURN_CATEGORIES)[number];
type Scored = Exclude<TurnCategory, 'agent' | 'other'>;

export interface Classification {
  category: TurnCategory;
  /** Every label that scored at least half of the winner. */
  categories: TurnCategory[];
  /** 0..1: how clearly the winner beat the rest. */
  confidence: number;
}

interface Rule {
  re: RegExp;
  w: number;
}

const r = (w: number, ...words: string[]): Rule => ({ re: new RegExp(`\\b(?:${words.join('|')})\\b`, 'i'), w });

const RULES: Record<Scored, Rule[]> = {
  code: [
    r(2, 'bug', 'bugs', 'stack ?trace', 'traceback', 'exception', 'segfault', 'compile[sd]?', 'compiler', 'linter?', 'typecheck', 'refactor(?:ing)?', 'regex'),
    r(1.5, 'function', 'method', 'class', 'interface', 'module', 'import', 'export', 'variable', 'endpoint', 'api', 'schema', 'migration', 'database', 'query', 'sql', 'json', 'yaml', 'docker', 'kubernetes', 'ci', 'pipeline', 'deploy(?:ed|ing|ment)?', 'repo', 'branch', 'commit', 'merge', 'rebase', 'pull request', 'pr', 'diff', 'test(?:s|ing)?', 'unit test', 'build', 'npm', 'pnpm', 'yarn', 'pip', 'cargo', 'git', 'typescript', 'javascript', 'python', 'rust', 'golang', 'react', 'node', 'css', 'html', 'webhook', 'hook', 'cli', 'script', 'server', 'frontend', 'backend', 'component', 'props', 'async', 'await', 'null', 'undefined', 'type error', 'lint'),
    r(1, 'error', 'errors', 'fix', 'fixes', 'fixed', 'implement', 'code', 'coding', 'file', 'files', 'config', 'install', 'package', 'dependency', 'dependencies', 'version', 'run', 'crash(?:es|ed)?', 'debug(?:ging)?', 'log', 'logs', 'port', 'localhost'),
  ],
  planning: [
    r(2.5, 'roadmap', 'milestones?', 'next steps?', 'action items?', 'to-?do list', 'game plan', 'sprint', 'backlog'),
    r(2, 'plan', 'plans', 'planning', 'prioriti[sz]e', 'priorities', 'priority', 'deadline', 'timeline', 'schedule', 'scheduled', 'phase', 'phases', 'scope', 'estimate', 'by (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|next week|end of (?:the )?(?:day|week|month|quarter))', 'this (?:week|month|quarter)', 'next (?:week|month|quarter)', 'q[1-4]'),
    r(1.5, 'first,? (?:we|i|let)', 'then (?:we|i)', 'step \\d', 'steps', 'order of', 'checklist', 'agenda', 'goals?', 'okrs?', 'week', 'month', 'quarter', 'calendar', 'meeting', 'standup'),
    r(1, 'should we', 'we need to', 'need to', 'going to', 'gonna', 'later', 'soon', 'tomorrow', 'today'),
  ],
  idea: [
    r(3, 'what if', 'imagine', 'brainstorm(?:ing)?', 'idea', 'ideas', 'shower thought'),
    r(2, 'it would be (?:cool|nice|great|awesome)', 'wouldn\'t it be', 'could we', 'maybe we could', 'concept', 'vision', 'experiment', 'prototype', 'explore', 'exploring', 'possibility', 'possibilities', 'inspiration', 'i want to build', 'side project', 'invent'),
    r(1, 'maybe', 'perhaps', 'wonder', 'could', 'potential(?:ly)?', 'new', 'novel', 'creative'),
  ],
  business: [
    r(3, 'revenue', 'mrr', 'arr', 'pricing', 'invoice', 'invoices', 'contract', 'investors?', 'fundrais(?:e|ing)', 'funding', 'valuation', 'go-to-market', 'gtm', 'b2b', 'b2c', 'saas', 'churn', 'runway', 'payroll'),
    r(2, 'customers?', 'clients?', 'sales', 'marketing', 'market', 'competitors?', 'brand', 'branding', 'launch', 'pitch', 'deck', 'startup', 'company', 'business', 'profit', 'margin', 'budget', 'cost', 'costs', 'price', 'prices', 'partners?', 'partnership', 'hire', 'hiring', 'recruit', 'legal', 'lawyer', 'compliance', 'tax', 'taxes', 'consulting', 'proposal', 'deal', 'leads?', 'conversion', 'subscription', 'stripe', 'growth'),
    r(1, 'team', 'users', 'product', 'roi', 'kpi', 'metrics', 'quote', 'vendor', 'agency', 'email (?:them|him|her|the client)'),
  ],
  personal: [
    r(3, 'my (?:wife|husband|partner|girlfriend|boyfriend|kids?|son|daughter|mom|mother|dad|father|parents|family|brother|sister|dog|cat)', 'i feel', 'i\'m feeling', 'feeling (?:tired|sad|anxious|stressed|happy|great|down)', 'birthday', 'anniversary', 'vacation', 'holiday', 'doctor', 'dentist', 'therapy', 'therapist'),
    r(2, 'health', 'sick', 'gym', 'workout', 'exercise', 'diet', 'sleep', 'slept', 'tired', 'stressed', 'anxious', 'anxiety', 'happy', 'sad', 'lonely', 'love', 'friend', 'friends', 'relationship', 'wedding', 'home', 'house', 'apartment', 'dinner', 'lunch', 'breakfast', 'weekend', 'personal', 'life', 'hobby', 'trip', 'travel', 'movie', 'music', 'game', 'church', 'meditat(?:e|ion)'),
    r(1, 'i am', 'i\'m', 'me', 'myself', 'tonight', 'kids', 'family', 'feel'),
  ],
};

// Structural code signals: worth more than any one word.
const RE_FENCE = /```/;
const RE_FILE = /\b[\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|rb|php|cs|cpp|c|h|swift|sql|sh|json|ya?ml|toml|md|css|html|vue|svelte)\b/i;
const RE_TRACE = /^\s+at\s+\S+|Traceback \(most recent call last\)|\b[A-Z]\w*(?:Error|Exception):/m;
const RE_IDENT = /\b(?:[a-z]+[A-Z]\w+|[a-z]+_[a-z_]+\w*)\b/;
// "go ahead" and "make it faster" are not commands; "go test" and "make build" are.
const RE_CMD = /(?:^|\s)(?:(?:npm|npx|pnpm|yarn|git|docker|kubectl|pip|cargo|curl)\s+\w|go\s+(?:build|run|test|mod|get|vet|install)\b|make\s+(?:build|test|install|clean|all|lint|dev)\b)/m;
const RE_MONEY = /[$€£]\s?\d[\d,.]*\s?(?:k|m|b|million|billion)?\b|\b\d+\s?(?:usd|eur|gbp)\b/i;

export interface ClassifyContext {
  role?: string;
  /** The session ran in a git repository: tips ambiguous turns toward code. */
  inRepo?: boolean;
}

/** Label one turn. */
export function classifyTurn(text: string, ctx: ClassifyContext = {}): Classification {
  const role = (ctx.role ?? 'user').toLowerCase();
  if (role !== 'user' && role !== 'human') {
    return { category: 'agent', categories: ['agent'], confidence: 1 };
  }
  const t = text.slice(0, 6000);
  const scores: Record<Scored, number> = { code: 0, planning: 0, idea: 0, business: 0, personal: 0 };
  for (const cat of Object.keys(RULES) as Scored[]) {
    for (const rule of RULES[cat]) {
      // Count distinct matches, capped, so one repeated word cannot dominate.
      const hits = t.match(new RegExp(rule.re.source, 'gi'));
      if (hits !== null) scores[cat] += rule.w * Math.min(3, new Set(hits.map((h) => h.toLowerCase())).size);
    }
  }
  if (RE_FENCE.test(t)) scores.code += 4;
  if (RE_TRACE.test(t)) scores.code += 4;
  if (RE_FILE.test(t)) scores.code += 2.5;
  if (RE_CMD.test(t)) scores.code += 2.5;
  if (RE_IDENT.test(t)) scores.code += 1;
  if (RE_MONEY.test(t)) scores.business += 2.5;
  if (/\?\s*$/.test(t.trim()) && /\b(?:what if|could|should)\b/i.test(t)) scores.idea += 0.5;
  if (ctx.inRepo === true) scores.code += 0.75;

  const ranked = (Object.entries(scores) as Array<[Scored, number]>).sort((a, b) => b[1] - a[1]);
  const [top, second] = ranked;
  const best = top?.[1] ?? 0;
  if (top === undefined || best < 1.5) {
    return { category: 'other', categories: ['other'], confidence: best === 0 ? 0.9 : 0.4 };
  }
  const categories = ranked.filter(([, v]) => v >= Math.max(1.5, best * 0.5)).map(([k]) => k as TurnCategory);
  // Margin over the runner-up, squashed into 0.3..0.98.
  const margin = (best - (second?.[1] ?? 0)) / best;
  const confidence = Math.round(Math.min(0.98, 0.3 + 0.5 * margin + 0.04 * Math.min(best, 5)) * 100) / 100;
  return { category: top[0], categories, confidence };
}
