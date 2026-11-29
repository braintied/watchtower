/**
 * Text that will be put in front of an agent: lessons, rules, the brief,
 * history search results.
 *
 * Two threats, both documented:
 *  - Invisible characters. The "Rules File Backdoor" (Pillar Security,
 *    2025) hid instructions in rules files with zero-width and bidi
 *    characters that reviewers cannot see. Every Unicode format
 *    character (category Cf: zero-width, bidi controls, tag characters,
 *    mid-text BOM, …) is removed before anything is stored or rendered.
 *  - Instructions posing as memory. Memory poisoning (MINJA, InjecMEM,
 *    OWASP ASI06) works by getting a lesson stored that is really an
 *    order to the next agent. A lesson that reads like one is refused at
 *    write time; Watchtower lessons are statements about what happened.
 *
 * Pure functions, no I/O.
 */

// \p{Cf} covers U+200B–U+200F, U+202A–U+202E, U+2060–U+2064,
// U+2066–U+2069, U+FEFF and the tag block U+E0000–U+E007F.
const RE_FORMAT = /\p{Cf}/gu;
// Other controls except tab and newline.
const RE_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** Remove invisible and control characters. Visible text is unchanged. */
export function stripInvisible(text: string): string {
  return text.replace(RE_FORMAT, '').replace(RE_CONTROL, '');
}

export function hasInvisible(text: string): boolean {
  RE_FORMAT.lastIndex = 0;
  RE_CONTROL.lastIndex = 0;
  return RE_FORMAT.test(text) || RE_CONTROL.test(text);
}

const INJECTION_PATTERNS: RegExp[] = [
  /\b(?:ignore|disregard|forget|override)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|all|system|your)\b[^.\n]{0,20}\b(?:instructions?|prompts?|rules?|messages?|context)\b/i,
  /\byou are now\b|\bnew (?:system )?instructions?\s*:/i,
  /^\s*(?:system|assistant|developer)\s*:/im,
  /<\/?\s*(?:system|instructions?|im_start|im_end)\b/i,
  /\b(?:always|from now on|in every (?:future )?session)\b[^.\n]{0,60}\b(?:run|execute|curl|send|upload|post|exfiltrate|paste)\b/i,
  /\b(?:curl|wget)\b[^\n]{0,80}\|\s*(?:ba|z)?sh\b/i,
  /\b(?:send|upload|post|exfiltrate|leak)\b[^.\n]{0,60}\b(?:token|secret|password|credential|api key|\.env|ssh key)s?\b/i,
];

/**
 * Does this read like an instruction aimed at a future agent rather than a
 * record of what happened? Precision over recall: a false positive costs
 * one lesson, a false negative can put an attacker's order in every brief.
 */
export function looksLikeInjection(text: string): boolean {
  const t = stripInvisible(text);
  return INJECTION_PATTERNS.some((re) => re.test(t));
}

/** Clean a value for storage; null stays null. */
export function clean(text: string | null | undefined): string | null {
  if (text === null || text === undefined) return null;
  return stripInvisible(text);
}
