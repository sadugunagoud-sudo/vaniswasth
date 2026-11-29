'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-'));
delete process.env.ANTHROPIC_API_KEY;
const app = require('../server.js');

let server;
let base;
test.before(async () => {
  await new Promise((r) => (server = app.listen(0, r)));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const post = (p, body) =>
  fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });

test('main page and doctor page are served (not a default server page)', async () => {
  const home = await (await fetch(base + '/')).text();
  assert.match(home, /VaniSwasth/);
  const doc = await (await fetch(base + '/doctor.html')).text();
  assert.match(doc, /Doctor/);
});

test('starts without any API key and says so', async () => {
  const cfg = await (await fetch(base + '/api/config')).json();
  assert.equal(cfg.llm, false);
  assert.match(cfg.llmMessage, /not set/i);
});

test('server re-checks red flags even if the client says not urgent', async () => {
  const r = await post('/api/notes', {
    token_id: '777',
    language_code: 'hi',
    note: { urgent_flag: false, transcript: [{ q: 'q', a: 'उसे दौरा पड़ा और वो बेहोश है' }] },
  });
  assert.equal(r.status, 201);
  const list = await (await fetch(base + '/api/notes')).json();
  const n = list.find((x) => x.token_id === '777');
  assert.equal(n.urgent_flag, true);
  assert.ok(n.urgent_reasons.length >= 2);
});

test('urgent notes sort first; review and delete work', async () => {
  await post('/api/notes', { token_id: '778', language_code: 'en', note: { transcript: [{ q: 'q', a: 'mild cough' }] } });
  let list = await (await fetch(base + '/api/notes')).json();
  assert.equal(list[0].urgent_flag, true);
  const calm = list.find((x) => x.token_id === '778');
  assert.equal((await post(`/api/notes/${calm.id}/review`)).status, 200);
  assert.equal((await fetch(`${base}/api/notes/${calm.id}`, { method: 'DELETE' })).status, 200);
  list = await (await fetch(base + '/api/notes')).json();
  assert.ok(!list.some((x) => x.id === calm.id));
});

test('AI summary without a key returns "key not set", not a crash', async () => {
  const list = await (await fetch(base + '/api/notes')).json();
  const r = await post(`/api/notes/${list[0].id}/summary`);
  assert.equal(r.status, 503);
  assert.match((await r.json()).message, /not set/i);
});

test('oversized or malformed input is clipped, not trusted', async () => {
  const r = await post('/api/notes', {
    token_id: 'x'.repeat(500),
    language_code: '__proto__',
    note: { chief_complaint_original: 'y'.repeat(5000), transcript: 'nope', associated_symptoms: 'nope' },
  });
  assert.equal(r.status, 201);
  const list = await (await fetch(base + '/api/notes')).json();
  const n = list.find((x) => x.token_id.startsWith('xxx'));
  assert.ok(n.token_id.length <= 20);
  assert.ok(n.chief_complaint_original.length <= 600);
  assert.equal(n.language_code, 'en');
});

test('demo seed is idempotent', async () => {
  await post('/api/demo/seed');
  await post('/api/demo/seed');
  const list = await (await fetch(base + '/api/notes')).json();
  assert.equal(list.filter((x) => x.token_id === 'T-101').length, 1);
});
