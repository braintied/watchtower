// A scripted stand-in for a coding agent, for benchmark tests.
// It asks the model (through ANTHROPIC_BASE_URL, i.e. the gateway) once,
// and creates fixed.txt only if what came back shows a lesson containing
// the HINT word, the way memory would help a real agent.
// Usage: node test/bench-agent.mjs PROMPT_FILE MODEL HINT
import { readFileSync, writeFileSync } from 'node:fs';

const [promptFile, model, hint] = process.argv.slice(2);
const res = await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': 'stub-key' },
  body: JSON.stringify({ model, max_tokens: 64, system: 'You are a coding agent.', messages: [{ role: 'user', content: readFileSync(promptFile, 'utf8') }] }),
});
const body = await res.json();
const seen = JSON.parse(body.content[0].text).system;
if (hint && seen.includes(hint)) writeFileSync('fixed.txt', 'done\n');
