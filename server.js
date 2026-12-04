'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const VS = require('./public/shared.js');
const gemini = require('./lib/gemini.js');

// Lightweight .env loader (no external dependency required; skipped during node --test).
if (!process.env.NODE_TEST_CONTEXT) {
  try {
    const envPath = path.join(__dirname, '.env');
    if (fs.existsSync(envPath)) {
      for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
        if (!m || process.env[m[1]] !== undefined) continue;
        process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2').trim();
      }
    }
  } catch (_) {}
}

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'storage');
const RETENTION_HOURS = Number(process.env.RETENTION_HOURS) || 24;

function getAnthropicConfig() {
  const rawKey = (process.env.ANTHROPIC_API_KEY || '').trim();
  const key = /^your-/i.test(rawKey) ? '' : rawKey;
  return { key, model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5' };
}

const LANG_DATA = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'languages.json'), 'utf8'));
const NOTES_FILE = path.join(DATA_DIR, 'notes.json');

// ---------- tiny persistent store (JSON file; swap for Postgres in production) ----------
let notes = [];
function load() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    notes = JSON.parse(fs.readFileSync(NOTES_FILE, 'utf8'));
  } catch (_) {
    notes = [];
  }
}
function save() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(NOTES_FILE, JSON.stringify(notes, null, 2));
  } catch (err) {
    console.error('Could not persist notes:', err.message);
  }
}
function purgeExpired() {
  const cutoff = Date.now() - RETENTION_HOURS * 3600 * 1000;
  const before = notes.length;
  notes = notes.filter((n) => new Date(n.created_at).getTime() >= cutoff);
  if (notes.length !== before) save();
}
load();
purgeExpired();
setInterval(purgeExpired, 10 * 60 * 1000).unref();

// ---------- live alerts (Server-Sent Events) ----------
const clients = new Set();
function broadcast(event, payload) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) res.write(msg);
}

// ---------- helpers ----------
const clip = (s, n) => String(s == null ? '' : s).slice(0, n);

function sanitizeNote(body) {
  const lang = LANG_DATA[body.language_code] && !String(body.language_code).startsWith('_') ? body.language_code : 'en';
  const note = body.note && typeof body.note === 'object' ? body.note : {};
  const transcript = (Array.isArray(note.transcript) ? note.transcript : [])
    .slice(0, 60)
    .map((t) => ({ q: clip(t && t.q, 600), a: clip(t && t.a, 1000) }));

  // Defence in depth: re-run the deterministic red-flag rules on the raw transcript & complaint server-side.
  const combinedText = [note.chief_complaint_original, ...transcript.map((t) => t.a)].filter(Boolean).join(' . ');
  const flags = VS.detectRedFlags(combinedText, LANG_DATA);
  const reasons = new Set((Array.isArray(note.urgent_reasons) ? note.urgent_reasons : []).map((r) => clip(r, 200)));
  for (const f of flags) reasons.add(f.reason);

  const list = (v) => (Array.isArray(v) ? v.slice(0, 30).map((x) => clip(x, 120)) : []);
  const followUps = (Array.isArray(note.follow_ups) ? note.follow_ups : [])
    .slice(0, 20)
    .map((f) => ({ topic: clip(f && f.topic, 80), detail: clip(f && f.detail, 240) }))
    .filter((f) => f.topic && f.detail);

  return {
    id: crypto.randomUUID(),
    token_id: clip(body.token_id, 20).trim() || 'T-' + String(100 + notes.length + 1),
    patient_language: clip(note.patient_language || LANG_DATA[lang].english, 40),
    language_code: lang,
    urgent_flag: Boolean(note.urgent_flag) || reasons.size > 0,
    urgent_reasons: [...reasons],
    chief_complaint_original: clip(note.chief_complaint_original, 600),
    duration_original: clip(note.duration_original, 300),
    descriptors: (Array.isArray(note.descriptors) ? note.descriptors : [])
      .slice(0, 10)
      .map((d) => ({ term: clip(d && d.term, 40), meaning: clip(d && d.meaning, 40) })),
    associated_symptoms: list(note.associated_symptoms),
    pertinent_negatives: list(note.pertinent_negatives),
    known_conditions: {
      patient_reported_text: clip(note.known_conditions && note.known_conditions.patient_reported_text, 600),
      detected: list(note.known_conditions && note.known_conditions.detected),
    },
    allergies: clip(note.allergies, 300),
    follow_ups: followUps,
    unclear_items: list(note.unclear_items),
    transcript,
    status: 'waiting',
    english_summary: clip(note.english_summary, 2000),
    created_at: new Date().toISOString(),
  };
}

function sorted() {
  return [...notes].sort((a, b) => {
    if (a.status !== b.status) return a.status === 'waiting' ? -1 : 1;
    if (a.urgent_flag !== b.urgent_flag) return a.urgent_flag ? -1 : 1;
    return new Date(b.created_at) - new Date(a.created_at);
  });
}

// ---------- app ----------
const app = express();
const chatJsonParser = express.json({ limit: '8mb' });
const defaultJsonParser = express.json({ limit: '100kb' });
app.use((req, res, next) => (req.path === '/api/chat' ? chatJsonParser(req, res, next) : defaultJsonParser(req, res, next)));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/health', (_req, res) => res.json({ ok: true }));

app.get('/api/config', (_req, res) => {
  const geminiKey = gemini.getGeminiKey(process.env);
  const groqKey = gemini.getGroqKey(process.env);
  const openRouterKey = gemini.getOpenRouterKey(process.env);
  const { key: anthropicKey } = getAnthropicConfig();
  const hasChatAi = Boolean(geminiKey || groqKey || openRouterKey);
  const provider = geminiKey ? 'gemini' : groqKey ? 'groq' : openRouterKey ? 'openrouter' : anthropicKey ? 'anthropic' : null;
  const activeNames = [geminiKey && 'Gemini', groqKey && 'Groq', openRouterKey && 'OpenRouter'].filter(Boolean).join(' + ');
  res.json({
    llm: Boolean(hasChatAi || anthropicKey),
    liveAi: hasChatAi,
    provider,
    model: geminiKey
      ? gemini.getGeminiModels(process.env)[0]
      : groqKey
        ? process.env.GROQ_MODEL || 'llama-3.3-70b-versatile'
        : openRouterKey
          ? process.env.OPENROUTER_MODEL || 'meta-llama/llama-3.3-70b-instruct:free'
          : null,
    llmMessage: hasChatAi
      ? `Live AI intake & summary enabled (${activeNames})`
      : anthropicKey
        ? 'AI English summary enabled (Anthropic). Set GEMINI_API_KEY or GROQ_API_KEY for live conversational intake.'
        : 'AI API key not set. Live AI conversation and AI English summary are off (offline guard mode active).',
    retentionHours: RETENTION_HOURS,
  });
});

app.get('/api/languages', (_req, res) => res.json(LANG_DATA));

// Live AI conversational intake endpoint (supports Gemini, Groq, or OpenRouter + text/audio).
app.post('/api/chat', async (req, res) => {
  const geminiKey = gemini.getGeminiKey(process.env);
  const groqKey = gemini.getGroqKey(process.env);
  const openRouterKey = gemini.getOpenRouterKey(process.env);
  if (!geminiKey && !groqKey && !openRouterKey) {
    return res.status(503).json({
      error: 'key not set',
      fallback: true,
      message: 'AI API key not set. Add GEMINI_API_KEY or GROQ_API_KEY to .env or Render environment variables.',
    });
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const langCode = LANG_DATA[body.language_code] && !String(body.language_code).startsWith('_') ? body.language_code : 'en';
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  const audio = body.audio && typeof body.audio === 'object' ? body.audio : null;

  if (!message && !(audio && audio.data)) {
    return res.status(400).json({ error: 'empty input', message: 'Provide message text or audio.' });
  }

  try {
    const result = await gemini.runChatTurn({
      apiKey: geminiKey,
      models: gemini.getGeminiModels(process.env),
      env: process.env,
      langData: LANG_DATA,
      langCode,
      message,
      audio,
      history: body.history,
      noteState: body.note_state,
      lastAssistantQuestion: body.last_question,
      readyForConfirmation: Boolean(body.ready_for_confirmation),
      fetchFn: app.locals.fetchFn || fetch,
    });
    res.json(result);
  } catch (err) {
    const status = err.status || 502;
    const isLoc = err.code === 'location_blocked' || gemini.isLocationBlockedError(err);
    res.status(status).json({
      error: isLoc ? 'location_blocked' : 'ai error',
      fallback: isLoc,
      message: err.message || 'AI chat failed',
    });
  }
});

app.get('/api/notes', (_req, res) => res.json(sorted()));

app.post('/api/notes', (req, res) => {
  const note = sanitizeNote(req.body || {});
  notes.push(note);
  save();
  broadcast('note', note);
  res.status(201).json({ id: note.id, token_id: note.token_id, urgent_flag: note.urgent_flag });
});

app.post('/api/notes/:id/review', (req, res) => {
  const n = notes.find((x) => x.id === req.params.id);
  if (!n) return res.status(404).json({ error: 'not found' });
  n.status = 'reviewed';
  save();
  broadcast('update', n);
  res.json(n);
});

app.delete('/api/notes/:id', (req, res) => {
  const before = notes.length;
  notes = notes.filter((x) => x.id !== req.params.id);
  if (notes.length === before) return res.status(404).json({ error: 'not found' });
  save();
  broadcast('delete', { id: req.params.id });
  res.json({ deleted: true });
});

// Optional: LLM-written English summary of the transcript. Uses Gemini/Groq/OpenRouter first, or Anthropic.
app.post('/api/notes/:id/summary', async (req, res) => {
  const n = notes.find((x) => x.id === req.params.id);
  if (!n) return res.status(404).json({ error: 'not found' });
  const geminiKey = gemini.getGeminiKey(process.env);
  const groqKey = gemini.getGroqKey(process.env);
  const openRouterKey = gemini.getOpenRouterKey(process.env);
  const { key: anthropicKey, model: anthropicModel } = getAnthropicConfig();

  if (!geminiKey && !groqKey && !openRouterKey && !anthropicKey) {
    return res.status(503).json({
      error: 'key not set',
      message: 'AI API key not set. Add GEMINI_API_KEY or GROQ_API_KEY to .env or Render environment variables to enable AI English summaries.',
    });
  }

  const fetchFn = app.locals.fetchFn || fetch;
  try {
    if (geminiKey || groqKey || openRouterKey) {
      n.english_summary = await gemini.summarizeTranscriptWithGemini({
        apiKey: geminiKey,
        models: gemini.getGeminiModels(process.env),
        env: process.env,
        note: n,
        fetchFn,
      });
    } else {
      const r = await fetchFn('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': anthropicKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: anthropicModel,
          max_tokens: 600,
          system:
            'You turn a patient symptom-intake transcript (regional Indian language) into a short English clinical note for a doctor. ' +
            'Use only what the patient said. Never diagnose, never suggest medicines. ' +
            'Format: Chief complaint; Duration; Associated symptoms; Pertinent negatives; Conditions/medicines (patient-reported); Allergies; Unclear items.',
          messages: [{ role: 'user', content: JSON.stringify({ language: n.patient_language, transcript: n.transcript }) }],
        }),
      });
      const j = await r.json();
      if (!r.ok) return res.status(502).json({ error: 'llm error', message: (j.error && j.error.message) || 'LLM request failed' });
      n.english_summary = (j.content || []).map((c) => c.text || '').join('\n').trim();
    }
    save();
    broadcast('update', n);
    res.json({ english_summary: n.english_summary });
  } catch (err) {
    res.status(502).json({ error: 'llm error', message: err.message });
  }
});

// Demo data so judges see the doctor dashboard populated.
app.post('/api/demo/seed', (_req, res) => {
  const mk = (language_code, token_id, note) => {
    const L = LANG_DATA[language_code];
    return sanitizeNote({ language_code, token_id, note: { patient_language: L.english, ...note } });
  };
  const demo = [
    mk('hi', 'T-101', {
      chief_complaint_original: 'मेरी छाती में दो दिन से हल्का दर्द है और रात को खांसी आती है',
      duration_original: 'दो दिन से',
      descriptors: [{ term: 'हल्का', meaning: 'mild' }],
      associated_symptoms: ['Chest pain/discomfort', 'Cough'],
      pertinent_negatives: ['Fever', 'Breathlessness', 'Dizziness'],
      known_conditions: { patient_reported_text: 'बीपी की दवा रोज़ लेता हूँ', detected: ['Hypertension'] },
      allergies: 'None reported',
      transcript: [{ q: 'बताइए, आज आपको क्या तकलीफ़ है?', a: 'मेरी छाती में दो दिन से हल्का दर्द है और रात को खांसी आती है' }],
    }),
    mk('kn', 'T-102', {
      chief_complaint_original: 'ಮೂರು ದಿನದಿಂದ ಜ್ವರ ಮತ್ತು ತಲೆನೋವು ಇದೆ',
      duration_original: 'ಮೂರು ದಿನದಿಂದ',
      associated_symptoms: ['Fever', 'Headache'],
      pertinent_negatives: ['Cough', 'Vomiting'],
      known_conditions: { patient_reported_text: 'ಸಕ್ಕರೆ ಕಾಯಿಲೆ ಇದೆ', detected: ['Diabetes'] },
      allergies: 'None reported',
      transcript: [{ q: 'ಹೇಳಿ, ಇಂದು ನಿಮಗೆ ಏನು ತೊಂದರೆ ಇದೆ?', a: 'ಮೂರು ದಿನದಿಂದ ಜ್ವರ ಮತ್ತು ತಲೆನೋವು ಇದೆ' }],
    }),
    mk('hi', 'T-103', {
      chief_complaint_original: 'सीने में दर्द है, पसीना आ रहा है और साँस फूल रही है',
      duration_original: 'आधे घंटे से',
      associated_symptoms: ['Chest pain/discomfort', 'Breathlessness'],
      urgent_flag: true,
      urgent_reasons: ['Chest pain with sweating / breathlessness / radiating pain'],
      transcript: [{ q: 'बताइए, आज आपको क्या तकलीफ़ है?', a: 'सीने में दर्द है, पसीना आ रहा है और साँस फूल रही है' }],
    }),
  ];
  const have = new Set(notes.map((n) => n.token_id));
  for (const d of demo) {
    if (!have.has(d.token_id)) {
      notes.push(d);
      broadcast('note', d);
    }
  }
  save();
  res.json({ seeded: demo.length });
});

app.get('/api/events', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  clients.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(ping);
    clients.delete(res);
  });
});

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => console.log(`VaniSwasth running on http://localhost:${PORT}`));
}

module.exports = app;
