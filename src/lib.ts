/**
 * Library entry: `import { ... } from '@braintied/watchtower-capture'`.
 *
 * Pure functions only. Importing this does not start a server, open a
 * database connection, or call a model.
 */

export * from './types.js';
export * from './session-adapters.js';
export * from './project-slug.js';
export { redactSecrets } from './lib/redact.js';
export { normalizeErrorMessage, errorType, fingerprintError, fingerprintText } from './brain/fingerprint.js';
export { parseRawContent, turnsFromMessages, type Turn } from './brain/transcript.js';
export { extractLessons, type LessonCandidate, type LessonKind, type LessonStatus } from './brain/extract.js';
export { renderBrief, formatLesson, type RecalledLesson, type RecalledSession } from './brain/brief.js';
export { toTsQuery } from './brain/query.js';
export { classifyTurn, TURN_CATEGORIES, type TurnCategory, type Classification } from './brain/classify.js';
export { buildTurnRows, turnPolicy, type TurnRow } from './brain/turns.js';
export { renderRules, mergeRulesBlock, promotable } from './brain/rules.js';
export { renderDigest, type Digest } from './brain/digest.js';
export { filesIn } from './brain/extract.js';
export { similar, dedupeLessons } from './brain/brief.js';
export { parseExport, detectSource, toPayloads, type ImportSource, type ImportedConversation } from './importers.js';
export { readSpool, spoolToPayloads, isRealFailure, type SpoolLine } from './cli/terminal.js';
export { httpBrain } from './mcp/client.js';
export { WATCHTOWER_VERSION } from './version.js';
export { watchtowerMemory, type MemoryContext } from './brain/memory-handlers.js';
export { runMemoryCommand, safePath as memoryPath, MemoryError, type MemoryCommand, type NoteStore } from './brain/memory-tool.js';
