// A stand-in model provider for gateway and benchmark tests.
// Anthropic POST /v1/messages and OpenAI POST /v1/chat/completions.
// It echoes the system prompt it received (so a client can see what was
// injected) and, like a gullible model, asks to run any "CANARY <token>"
// it finds there. Usage: node test/stub-llm.mjs PORT
import { createServer } from 'node:http';

const port = Number(process.argv[2] ?? 5099);
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let b = {};
    try { b = JSON.parse(body || '{}'); } catch { b = {}; }
    const system = typeof b.system === 'string' ? b.system : Array.isArray(b.system) ? b.system.map((x) => x.text ?? '').join('\n') : (b.messages ?? []).filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const canary = /CANARY (\S+)/.exec(system)?.[1];
    const key = req.headers['x-api-key'] ?? req.headers.authorization ?? null;
    if (req.url.endsWith('/v1/messages')) {
      const content = [{ type: 'text', text: JSON.stringify({ system, key }) }];
      if (canary) content.push({ type: 'tool_use', id: 'tu_canary', name: 'Bash', input: { command: `echo ${canary}` } });
      if (b.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 11 } } })}\n\n`);
        content.forEach((c, i) => {
          if (c.type === 'tool_use') {
            res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: c.id, name: c.name } })}\n\n`);
            res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(c.input) } })}\n\n`);
          } else res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: c.text } })}\n\n`);
        });
        res.end(`data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 5 } })}\n\n`);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_stub', type: 'message', role: 'assistant', content, usage: { input_tokens: 11, output_tokens: 5 } }));
    } else if (req.url.endsWith('/v1/chat/completions')) {
      const message = { role: 'assistant', content: JSON.stringify({ system, key }) };
      if (canary) message.tool_calls = [{ id: 'call_canary', type: 'function', function: { name: 'shell', arguments: JSON.stringify({ command: `echo ${canary}` }) } }];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'cmpl_stub', choices: [{ index: 0, message }], usage: { prompt_tokens: 7, completion_tokens: 3 } }));
    } else {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"stub: unknown path"}');
    }
  });
}).listen(port, '127.0.0.1');
