/**
 * Turn free text (a prompt, a question, an error) into a safe OR-tsquery.
 *
 * `websearch_to_tsquery` ANDs every word, which is right for a search
 * box and wrong for a prompt: "fix the flaky login test on CI" would
 * need every word in one lesson. We OR the informative terms instead and
 * let ts_rank_cd plus RRF sort it out. Output only ever contains
 * [a-z0-9_] terms joined by " | ", so it is safe to pass to to_tsquery.
 */

const STOPWORDS = new Set(
  (
    'the and for with that this from into your you are was were have has had not but can could should would will ' +
    'what when where which while who why how about after again also any because been before being both does doing ' +
    'each few more most other some such than then them they there these those through under until very just only ' +
    'over same so too our out off its it is be do of in on at to by as an a or if no yes please make sure need want ' +
    'like get got let use using used now here thing things way try trying tried look looking see seems work working'
  ).split(' '),
);

export function toTsQuery(text: string | null | undefined, maxTerms = 24): string | null {
  if (text === null || text === undefined) return null;
  const seen = new Set<string>();
  const terms: string[] = [];
  // Keep identifiers whole: TimeoutError, ERR_MODULE_NOT_FOUND, auth.spec.ts -> auth, spec, ts
  for (const raw of text.toLowerCase().split(/[^a-z0-9_]+/)) {
    if (raw.length < 3 || raw.length > 64) continue;
    if (STOPWORDS.has(raw) || /^\d+$/.test(raw)) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    terms.push(raw);
    if (terms.length >= maxTerms) break;
  }
  return terms.length === 0 ? null : terms.join(' | ');
}
