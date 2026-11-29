/**
 * The board: review what Watchtower learned and what was said.
 *
 * Served at /board by the server itself. Every piece of text from a
 * transcript is untrusted, so the page builds the DOM with textContent
 * only (never innerHTML with data) and is served with a CSP that forbids
 * inline script and every origin but this one.
 */

export const BOARD_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export const BOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Watchtower board</title>
<link rel="stylesheet" href="/board/app.css">
</head>
<body>
<header>
  <h1>Watchtower</h1>
  <nav>
    <button data-tab="lessons" class="tab active">Lessons</button>
    <button data-tab="history" class="tab">History</button>
  </nav>
  <div class="controls">
    <input id="project" placeholder="project (blank = all)" autocomplete="off">
    <input id="q" placeholder="search" autocomplete="off">
    <input id="token" type="password" placeholder="API token (if set)" autocomplete="off">
  </div>
</header>
<main>
  <section id="stats" class="stats"></section>
  <section id="cats" class="cats" hidden></section>
  <section id="list" class="list"></section>
  <p id="status" class="status" role="status"></p>
</main>
<script src="/board/app.js"></script>
</body>
</html>`;

export const BOARD_CSS = `:root{--bg:#fafaf9;--fg:#1c1917;--muted:#78716c;--card:#fff;--line:#e7e5e4;--accent:#2563eb;--good:#15803d;--warn:#b45309;--bad:#b91c1c}
@media (prefers-color-scheme:dark){:root{--bg:#0c0a09;--fg:#e7e5e4;--muted:#a8a29e;--card:#1c1917;--line:#292524;--accent:#60a5fa;--good:#4ade80;--warn:#fbbf24;--bad:#f87171}}
*{box-sizing:border-box}body{margin:0;font:14px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
header{position:sticky;top:0;background:var(--bg);border-bottom:1px solid var(--line);padding:12px 16px;display:flex;flex-wrap:wrap;gap:12px;align-items:center;z-index:1}
h1{font-size:16px;margin:0}nav{display:flex;gap:4px}.controls{display:flex;gap:8px;flex-wrap:wrap;margin-left:auto}
input,select,button{font:inherit;color:inherit;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 10px}
button{cursor:pointer}.tab.active{border-color:var(--accent);color:var(--accent)}
main{max-width:1000px;margin:0 auto;padding:16px}.stats{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px}
.stat{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px 12px}.stat b{display:block;font-size:18px}
.cats{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px}.cats button.on{border-color:var(--accent);color:var(--accent)}
.item{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px;margin-bottom:8px}
.meta{color:var(--muted);font-size:12px;display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.title{margin:4px 0;white-space:pre-wrap;word-break:break-word}.detail{color:var(--muted);white-space:pre-wrap;word-break:break-word;margin:2px 0}
.badge{border:1px solid var(--line);border-radius:999px;padding:0 8px}.open{color:var(--warn)}.resolved{color:var(--good)}.regressed{color:var(--bad);font-weight:600}
.actions{display:flex;gap:6px;margin-top:6px}.actions button,.actions select{padding:2px 8px;font-size:12px}.status{color:var(--muted)}`;

export const BOARD_JS = `'use strict';
(function () {
  var state = { tab: 'lessons', category: null };
  var $ = function (id) { return document.getElementById(id); };
  var CATS = ['personal', 'business', 'code', 'planning', 'idea', 'agent', 'other'];
  try { $('token').value = localStorage.getItem('wt-token') || ''; $('project').value = localStorage.getItem('wt-project') || ''; } catch (e) {}

  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined && text !== null) n.textContent = String(text); return n; }
  function headers(json) { var h = {}; var t = $('token').value.trim(); if (t) h.Authorization = 'Bearer ' + t; if (json) h['Content-Type'] = 'application/json'; return h; }
  function qs(o) { var p = new URLSearchParams(); Object.keys(o).forEach(function (k) { if (o[k] !== null && o[k] !== undefined && o[k] !== '') p.set(k, o[k]); }); var s = p.toString(); return s ? '?' + s : ''; }
  function api(method, path, body) {
    return fetch(path, { method: method, headers: headers(body !== undefined), body: body === undefined ? undefined : JSON.stringify(body) }).then(function (r) {
      if (r.status === 401) throw new Error('401: enter the API token');
      if (!r.ok) return r.text().then(function (t) { throw new Error(r.status + ' ' + t.slice(0, 200)); });
      return r.json();
    });
  }
  function status(t) { $('status').textContent = t || ''; }
  function ago(iso) { var d = (Date.now() - Date.parse(iso)) / 60000; if (!(d >= 0)) return ''; if (d < 60) return Math.round(d) + 'm ago'; if (d < 2880) return Math.round(d / 60) + 'h ago'; return Math.round(d / 1440) + 'd ago'; }

  function stats() {
    var box = $('stats'); box.replaceChildren();
    api('GET', '/api/stats' + qs({ project: $('project').value.trim() })).then(function (s) {
      [['sessions', s.sessions], ['lessons', s.lessons], ['open errors', s.open_errors], ['solved', s.resolved_errors], ['regressions', s.regressions], ['instructions', s.corrections]].forEach(function (p) {
        var c = el('div', 'stat'); c.appendChild(el('b', null, p[1] === undefined ? 0 : p[1])); c.appendChild(document.createTextNode(p[0])); box.appendChild(c);
      });
    }).catch(function (e) { status(e.message); });
  }

  function lessonItem(l) {
    var it = el('div', 'item');
    var meta = el('div', 'meta');
    meta.appendChild(el('span', 'badge', l.kind));
    meta.appendChild(el('span', l.regressed ? 'regressed' : l.status, l.regressed ? 'regressed' : l.status));
    meta.appendChild(el('span', null, (l.project_slug || 'all projects') + ' · ' + l.session_count + ' session(s) · ' + ago(l.last_seen_at) + ' · ' + l.origin));
    it.appendChild(meta);
    it.appendChild(el('div', 'title', l.title));
    if (l.attempted) it.appendChild(el('div', 'detail', 'Tried: ' + l.attempted));
    if (l.resolution) it.appendChild(el('div', 'detail', 'What worked: ' + l.resolution));
    var actions = el('div', 'actions');
    [['resolved', 'Mark solved'], ['dismissed', 'Dismiss (wrong)'], ['open', 'Reopen']].forEach(function (a) {
      if (a[0] === l.status) return;
      var b = el('button', null, a[1]);
      b.addEventListener('click', function () { api('PATCH', '/api/lessons/' + encodeURIComponent(l.id), { status: a[0] }).then(load).catch(function (e) { status(e.message); }); });
      actions.appendChild(b);
    });
    it.appendChild(actions);
    return it;
  }

  function turnItem(t) {
    var it = el('div', 'item');
    var meta = el('div', 'meta');
    meta.appendChild(el('span', 'badge', t.category));
    meta.appendChild(el('span', null, t.occurred_at.slice(0, 16).replace('T', ' ') + ' · ' + t.source + (t.project_slug ? '/' + t.project_slug : '') + ' · ' + t.role + (t.tool ? ':' + t.tool : '') + ' · ' + t.classified_by));
    it.appendChild(meta);
    it.appendChild(el('div', 'title', t.text.length > 1200 ? t.text.slice(0, 1200) + '…' : t.text));
    if (t.role === 'user') {
      var actions = el('div', 'actions');
      var sel = el('select');
      CATS.filter(function (c) { return c !== 'agent'; }).forEach(function (c) { var o = el('option', null, c); o.value = c; if (c === t.category) o.selected = true; sel.appendChild(o); });
      sel.addEventListener('change', function () { api('PATCH', '/api/turns/' + encodeURIComponent(t.id), { category: sel.value }).then(function () { status('relabelled'); }).catch(function (e) { status(e.message); }); });
      actions.appendChild(el('span', 'meta', 'label:')); actions.appendChild(sel); it.appendChild(actions);
    }
    return it;
  }

  function cats() {
    var box = $('cats'); box.replaceChildren();
    [null].concat(CATS).forEach(function (c) {
      var b = el('button', state.category === c ? 'on' : '', c === null ? 'everything' : c);
      b.addEventListener('click', function () { state.category = c; cats(); load(); });
      box.appendChild(b);
    });
  }

  function load() {
    try { localStorage.setItem('wt-token', $('token').value); localStorage.setItem('wt-project', $('project').value); } catch (e) {}
    var list = $('list'); list.replaceChildren(); status('loading…'); stats();
    var project = $('project').value.trim(); var q = $('q').value.trim();
    $('cats').hidden = state.tab !== 'history';
    var req = state.tab === 'lessons'
      ? api('GET', '/api/lessons' + qs({ project: project, q: q, limit: 50 })).then(function (r) { r.lessons.forEach(function (l) { list.appendChild(lessonItem(l)); }); return r.lessons.length; })
      : api('GET', '/api/turns' + qs({ project: project, q: q, category: state.category, limit: 100 })).then(function (r) { r.turns.forEach(function (t) { list.appendChild(turnItem(t)); }); return r.turns.length; });
    req.then(function (n) { status(n === 0 ? 'nothing yet' : n + ' shown'); }).catch(function (e) { status(e.message); });
  }

  Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (b) {
    b.addEventListener('click', function () {
      state.tab = b.getAttribute('data-tab');
      Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (x) { x.classList.toggle('active', x === b); });
      load();
    });
  });
  var timer = null;
  ['project', 'q', 'token'].forEach(function (id) { $(id).addEventListener('input', function () { clearTimeout(timer); timer = setTimeout(load, 300); }); });
  cats(); load();
})();`;
