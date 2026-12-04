'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-'));
delete process.env.ANTHROPIC_API_KEY;
delete process.env.GEMINI_API_KEY;
delete process.env.GOOGLE_API_KEY;
delete process.env.GROQ_API_KEY;
delete process.env.OPENROUTER_API_KEY;
delete process.env.GEMINI_BASE_URL;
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

test('/api/chat returns fallback 503 when GEMINI_API_KEY is not set', async () => {
  const r = await post('/api/chat', { language_code: 'en', message: 'I have fever' });
  assert.equal(r.status, 503);
  const body = await r.json();
  assert.equal(body.fallback, true);
  assert.match(body.message, /not set/i);
});

test('/api/chat integrates Gemini, rejects off-topic "knowledge", handles audio MIME, and preserves safety layer', async () => {
  process.env.GEMINI_API_KEY = 'test-key-123';
  const calls = [];
  app.locals.fetchFn = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    const reqText = calls[calls.length - 1].body.contents[0].parts[0].text;
    let payload;
    if (reqText.includes('"knowledge"')) {
      payload = {
        patient_transcript: 'knowledge',
        corrected_interpretation: '',
        input_category: 'off_topic',
        reply_to_patient: 'I can only help with health symptoms. What health problem are you facing today?',
        speak_text: 'I can only help with health symptoms. What health problem are you facing today?',
        suggested_replies: [],
        is_urgent: false,
        urgent_reason: '',
        ready_for_confirmation: false,
        readback_summary: '',
        completed: false,
        english_clinical_summary: '',
        note_updates: {
          has_updates: true,
          chief_complaint_original: 'should be ignored because off_topic',
          duration_original: '',
          descriptors: [],
          associated_symptoms_add: [],
          pertinent_negatives_add: [],
          known_conditions_text: '',
          known_conditions_detected_add: [],
          allergies: '',
          follow_up_qa_add: [],
        },
      };
    } else if (calls[calls.length - 1].body.contents[0].parts.some((p) => p.inlineData)) {
      payload = {
        patient_transcript: 'वह बेहोश हो गए हैं',
        corrected_interpretation: '',
        input_category: 'valid_medical',
        reply_to_patient: 'Okay, telling me more.',
        speak_text: 'Okay, telling me more.',
        suggested_replies: [],
        is_urgent: false,
        urgent_reason: '',
        ready_for_confirmation: false,
        readback_summary: '',
        completed: false,
        english_clinical_summary: '',
        note_updates: {
          has_updates: false,
          chief_complaint_original: '',
          duration_original: '',
          descriptors: [],
          associated_symptoms_add: [],
          pertinent_negatives_add: [],
          known_conditions_text: '',
          known_conditions_detected_add: [],
          allergies: '',
          follow_up_qa_add: [],
        },
      };
    } else {
      payload = {
        patient_transcript: 'I have dry cough since 3 days',
        corrected_interpretation: '',
        input_category: 'valid_medical',
        reply_to_patient: 'I understand you have had a dry cough for 3 days. Do you also have fever or throat pain?',
        speak_text: 'I understand you have had a dry cough for 3 days. Do you also have fever or throat pain?',
        suggested_replies: ['Fever', 'Throat pain', 'Neither'],
        is_urgent: false,
        urgent_reason: '',
        ready_for_confirmation: false,
        readback_summary: '',
        completed: false,
        english_clinical_summary: 'Chief complaint: dry cough for 3 days.',
        note_updates: {
          has_updates: true,
          chief_complaint_original: 'dry cough',
          duration_original: '3 days',
          descriptors: [],
          associated_symptoms_add: ['Cough'],
          pertinent_negatives_add: [],
          known_conditions_text: '',
          known_conditions_detected_add: [],
          allergies: '',
          follow_up_qa_add: [{ topic: 'Cough type', detail: 'Dry cough' }],
        },
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] }),
    };
  };

  try {
    // 1. Off-topic "knowledge" must never write to note_state even if note_updates had fields.
    const r1 = await post('/api/chat', { language_code: 'en', message: 'knowledge' });
    assert.equal(r1.status, 200);
    const b1 = await r1.json();
    assert.equal(b1.input_category, 'off_topic');
    assert.equal(b1.note_state.chief_complaint_original, '');

    // 2. Valid symptom updates note_state and persists follow_ups + english_summary on save.
    const r2 = await post('/api/chat', { language_code: 'en', message: 'I have dry cough since 3 days', note_state: b1.note_state });
    assert.equal(r2.status, 200);
    const b2 = await r2.json();
    assert.equal(b2.note_state.chief_complaint_original, 'dry cough');
    assert.equal(b2.note_state.duration_original, '3 days');
    assert.equal(b2.note_state.follow_ups[0].detail, 'Dry cough');
    assert.match(b2.note_state.english_summary, /dry cough/i);

    const saved = await post('/api/notes', { token_id: '888', language_code: 'en', note: b2.note_state });
    assert.equal(saved.status, 201);
    const list = await (await fetch(base + '/api/notes')).json();
    const n888 = list.find((x) => x.token_id === '888');
    assert.equal(n888.follow_ups[0].topic, 'Cough type');
    assert.match(n888.english_summary, /dry cough/i);

    // 3. Audio with ";codecs=opus" strips codec parameter and deterministic red-flag catches transcribed audio.
    const r3 = await post('/api/chat', {
      language_code: 'hi',
      audio: { mimeType: 'audio/webm;codecs=opus', data: 'UklGRg==' },
    });
    assert.equal(r3.status, 200);
    const b3 = await r3.json();
    assert.equal(calls[2].body.contents[0].parts[1].inlineData.mimeType, 'audio/webm');
    assert.equal(b3.is_urgent, true);

    // 4. Deterministic pre-check red flag skips Gemini call completely.
    const countBefore = calls.length;
    const r4 = await post('/api/chat', { language_code: 'hi', message: 'वो बेहोश हो गए हैं' });
    assert.equal(r4.status, 200);
    const b4 = await r4.json();
    assert.equal(b4.is_urgent, true);
    assert.equal(calls.length, countBefore);
  } finally {
    delete process.env.GEMINI_API_KEY;
    app.locals.fetchFn = null;
  }
});

test('/api/notes/:id/summary works with Gemini when GEMINI_API_KEY is set', async () => {
  process.env.GEMINI_API_KEY = 'test-key-summary';
  app.locals.fetchFn = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: 'Chief complaint: Fever for 2 days. Allergies: None reported.' }] } }],
    }),
  });
  try {
    const list = await (await fetch(base + '/api/notes')).json();
    const r = await post(`/api/notes/${list[0].id}/summary`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.match(body.english_summary, /Fever for 2 days/i);
  } finally {
    delete process.env.GEMINI_API_KEY;
    app.locals.fetchFn = null;
  }
});

test('/api/chat returns location_blocked fallback when Gemini rejects region, and auto-fails over to Groq when GROQ_API_KEY is set', async () => {
  process.env.GEMINI_API_KEY = 'test-key-geo';
  app.locals.fetchFn = async (url) => {
    if (String(url).includes('generativelanguage.googleapis.com')) {
      return {
        ok: false,
        status: 400,
        json: async () => ({ error: { message: 'User location is not supported for the API use.' } }),
      };
    }
    if (String(url).includes('api.groq.com/openai/v1/audio/transcriptions')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ text: 'I have headache since morning' }),
      };
    }
    if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  patient_transcript: 'I have headache since morning',
                  corrected_interpretation: '',
                  input_category: 'valid_medical',
                  reply_to_patient: 'Sorry to hear about your headache since morning. Do you also have fever or dizziness?',
                  speak_text: 'Sorry to hear about your headache since morning. Do you also have fever or dizziness?',
                  suggested_replies: ['Fever', 'Dizziness', 'Neither'],
                  is_urgent: false,
                  urgent_reason: '',
                  ready_for_confirmation: false,
                  readback_summary: '',
                  completed: false,
                  english_clinical_summary: 'Headache since morning.',
                  note_updates: {
                    has_updates: true,
                    chief_complaint_original: 'headache',
                    duration_original: 'since morning',
                    descriptors: [],
                    associated_symptoms_add: ['Headache'],
                    pertinent_negatives_add: [],
                    known_conditions_text: '',
                    known_conditions_detected_add: [],
                    allergies: '',
                    follow_up_qa_add: [],
                  },
                }),
              },
            },
          ],
        }),
      };
    }
    throw new Error('Unexpected URL: ' + url);
  };

  try {
    // Without GROQ_API_KEY, returns fallback: true + error: 'location_blocked'.
    const rBlocked = await post('/api/chat', { language_code: 'en', message: 'I have headache' });
    assert.equal(rBlocked.status, 502);
    const bBlocked = await rBlocked.json();
    assert.equal(bBlocked.error, 'location_blocked');
    assert.equal(bBlocked.fallback, true);

    // With GROQ_API_KEY set, seamlessly fails over from blocked Gemini to Groq (including audio).
    process.env.GROQ_API_KEY = 'gsk_test_123';
    const rGroq = await post('/api/chat', {
      language_code: 'en',
      audio: { mimeType: 'audio/webm;codecs=opus', data: 'UklGRg==' },
    });
    assert.equal(rGroq.status, 200);
    const bGroq = await rGroq.json();
    assert.equal(bGroq.note_state.chief_complaint_original, 'headache');
    assert.equal(bGroq.note_state.duration_original, 'since morning');
  } finally {
    delete process.env.GEMINI_API_KEY;
    delete process.env.GROQ_API_KEY;
    app.locals.fetchFn = null;
  }
});

test('/api/chat auto-discovers working Groq model when configured model does not exist', async () => {
  process.env.GROQ_API_KEY = 'gsk_test_discover';
  process.env.GROQ_MODEL = 'deprecated-model';
  app.locals.fetchFn = async (url, opts) => {
    if (String(url).includes('/openai/v1/models')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: 'whisper-large-v3' }, { id: 'discovered-chat-model' }],
        }),
      };
    }
    if (String(url).includes('/openai/v1/chat/completions')) {
      const body = JSON.parse(opts.body);
      if (body.model !== 'discovered-chat-model') {
        return {
          ok: false,
          status: 404,
          json: async () => ({
            error: { message: `The model \`${body.model}\` does not exist or you do not have access to it.` },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  patient_transcript: 'knowledge',
                  corrected_interpretation: '',
                  input_category: 'off_topic',
                  reply_to_patient: 'Please share your health problem or symptoms.',
                  speak_text: 'Please share your health problem or symptoms.',
                  suggested_replies: [],
                  is_urgent: false,
                  urgent_reason: '',
                  ready_for_confirmation: false,
                  readback_summary: '',
                  completed: false,
                  english_clinical_summary: '',
                  note_updates: { has_updates: false },
                }),
              },
            },
          ],
        }),
      };
    }
    throw new Error('Unexpected URL: ' + url);
  };

  try {
    const r = await post('/api/chat', { language_code: 'en', message: 'knowledge' });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.model, 'discovered-chat-model');
    assert.equal(b.input_category, 'off_topic');
    assert.equal(b.note_state.chief_complaint_original, '');
  } finally {
    delete process.env.GROQ_API_KEY;
    delete process.env.GROQ_MODEL;
    app.locals.fetchFn = null;
  }
});

test('/api/chat fails over seamlessly on Groq 429 rate limit and strips transcript from prompt context', async () => {
  process.env.GROQ_API_KEY = 'gsk_test_429';
  let capturedPrompt = '';
  app.locals.fetchFn = async (url, opts) => {
    if (String(url).includes('/openai/v1/chat/completions')) {
      const body = JSON.parse(opts.body);
      capturedPrompt = body.messages[1].content;
      if (body.model === 'openai/gpt-oss-120b') {
        return {
          ok: false,
          status: 429,
          json: async () => ({ error: { message: 'Rate limit reached for model openai/gpt-oss-120b on tokens per minute (TPM)' } }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  patient_transcript: 'Penicillin',
                  corrected_interpretation: '',
                  input_category: 'valid_medical',
                  reply_to_patient: 'Noted Penicillin allergy. Let me summarize for confirmation.',
                  speak_text: 'Noted Penicillin allergy. Let me summarize for confirmation.',
                  suggested_replies: ['Yes, correct', 'No, change'],
                  is_urgent: false,
                  urgent_reason: '',
                  ready_for_confirmation: true,
                  readback_summary: 'Chest pain, fever and cough for 3 days. Allergic to Penicillin.',
                  completed: false,
                  english_clinical_summary: 'Chest pain, fever, cough x3d; Penicillin allergy.',
                  note_updates: { has_updates: true, allergies: 'Penicillin' },
                }),
              },
            },
          ],
        }),
      };
    }
    throw new Error('Unexpected URL: ' + url);
  };

  try {
    const r = await post('/api/chat', {
      language_code: 'en',
      message: 'Penicillin',
      note_state: {
        chief_complaint_original: 'pain, fever and cough',
        transcript: [{ q: 'q1', a: 'LONG_TRANSCRIPT_SHOULD_NOT_REPEAT' }],
      },
    });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.model, 'openai/gpt-oss-20b');
    assert.equal(b.note_state.allergies, 'Penicillin');
    assert.ok(!capturedPrompt.includes('LONG_TRANSCRIPT_SHOULD_NOT_REPEAT'));
  } finally {
    delete process.env.GROQ_API_KEY;
    app.locals.fetchFn = null;
  }
});
