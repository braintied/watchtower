// Minimal stand-in for the Watchtower server, for test/hooks.test.sh.
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';

const [port, log] = process.argv.slice(2);
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let parsed = null;
    try { parsed = body === '' ? null : JSON.parse(body); } catch { parsed = body; }
    appendFileSync(log, JSON.stringify({ method: req.method, url: req.url, path: new URL(req.url, 'http://x').pathname, auth: req.headers.authorization ?? null, body: parsed }) + '\n');
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/webhooks/session-start') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', brief: parsed?.recall ? '## STUB BRIEF\n- something' : '' }));
    } else if (path === '/api/hook/tool-failure') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ mode: 'inform', matched: true, text: parsed?.error?.includes('Exit code 1') ? 'STUB FAILURE NOTE' : '' }));
    } else if (path === '/api/hook/pre-tool') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const cmd = parsed?.input?.command ?? '';
      const d = parsed?.bypass ? 'allow' : cmd.startsWith('npm publish') ? 'deny' : cmd.startsWith('git push') ? 'ask' : 'allow';
      res.end(JSON.stringify({ decision: d, reason: d === 'allow' ? null : `Watchtower guard [wt:gabcdef12]: STUB ${d}`, hits: [], guard_id: null }));
    } else if (path === '/api/brief') {
      res.writeHead(200, { 'Content-Type': 'text/markdown' });
      res.end('## STUB PROMPT BRIEF');
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"status":"ok"}');
    }
  });
}).listen(Number(port), '127.0.0.1');
