'use strict';

const VS = require('../public/shared.js');

const ALLOWED_AUDIO_MIMES = new Set([
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/m4a',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/aac',
]);

const CHAT_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    patient_transcript: { type: 'STRING' },
    corrected_interpretation: { type: 'STRING' },
    input_category: {
      type: 'STRING',
      enum: [
        'valid_medical',
        'medical_question',
        'off_topic',
        'unclear_or_misheard',
        'confirmation_yes',
        'confirmation_no',
        'urgent_red_flag',
      ],
    },
    reply_to_patient: { type: 'STRING' },
    speak_text: { type: 'STRING' },
    suggested_replies: { type: 'ARRAY', items: { type: 'STRING' } },
    is_urgent: { type: 'BOOLEAN' },
    urgent_reason: { type: 'STRING' },
    ready_for_confirmation: { type: 'BOOLEAN' },
    readback_summary: { type: 'STRING' },
    completed: { type: 'BOOLEAN' },
    english_clinical_summary: { type: 'STRING' },
    note_updates: {
      type: 'OBJECT',
      properties: {
        has_updates: { type: 'BOOLEAN' },
        chief_complaint_original: { type: 'STRING' },
        duration_original: { type: 'STRING' },
        descriptors: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              term: { type: 'STRING' },
              meaning: { type: 'STRING' },
            },
            required: ['term', 'meaning'],
          },
        },
        associated_symptoms_add: { type: 'ARRAY', items: { type: 'STRING' } },
        pertinent_negatives_add: { type: 'ARRAY', items: { type: 'STRING' } },
        known_conditions_text: { type: 'STRING' },
        known_conditions_detected_add: { type: 'ARRAY', items: { type: 'STRING' } },
        allergies: { type: 'STRING' },
        follow_up_qa_add: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              topic: { type: 'STRING' },
              detail: { type: 'STRING' },
            },
            required: ['topic', 'detail'],
          },
        },
      },
      required: [
        'has_updates',
        'chief_complaint_original',
        'duration_original',
        'descriptors',
        'associated_symptoms_add',
        'pertinent_negatives_add',
        'known_conditions_text',
        'known_conditions_detected_add',
        'allergies',
        'follow_up_qa_add',
      ],
    },
  },
  required: [
    'patient_transcript',
    'corrected_interpretation',
    'input_category',
    'reply_to_patient',
    'speak_text',
    'suggested_replies',
    'is_urgent',
    'urgent_reason',
    'ready_for_confirmation',
    'readback_summary',
    'completed',
    'english_clinical_summary',
    'note_updates',
  ],
};

function cleanEnvKey(raw) {
  const k = String(raw || '').trim();
  if (!k || /^your-/i.test(k) || /^paste-/i.test(k) || k === 'undefined') return '';
  return k;
}

function getGeminiKey(env = process.env) {
  return cleanEnvKey(env.GEMINI_API_KEY) || cleanEnvKey(env.GOOGLE_API_KEY);
}

function getGroqKey(env = process.env) {
  return cleanEnvKey(env.GROQ_API_KEY);
}

function getOpenRouterKey(env = process.env) {
  return cleanEnvKey(env.OPENROUTER_API_KEY);
}

function getGeminiBaseUrl(env = process.env) {
  return String(env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com')
    .trim()
    .replace(/\/+$/, '');
}

function getGeminiModels(env = process.env) {
  const custom = String(env.GEMINI_MODEL || '').trim();
  const defaults = ['gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-3.5-flash-lite'];
  return [...new Set([custom, ...defaults].filter(Boolean))];
}

function getGroqModels(env = process.env) {
  const custom = String(env.GROQ_MODEL || '').trim();
  const defaults = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'];
  return [...new Set([custom, ...defaults].filter(Boolean))];
}

function isLocationBlockedError(err) {
  const msg = String((err && err.message) || err || '');
  return /location is not supported|region.*not.*supported|country.*not.*supported|FAILED_PRECONDITION/i.test(msg);
}

function normalizeAudioMime(mime) {
  const base = String(mime || '').split(';')[0].trim().toLowerCase();
  if (base === 'audio/x-wav') return 'audio/wav';
  if (base === 'audio/x-m4a') return 'audio/m4a';
  return ALLOWED_AUDIO_MIMES.has(base) ? base : '';
}

function buildIntakeSystemPrompt(langMeta) {
  const langName = `${langMeta.english} (${langMeta.name})`;
  return [
    `You are VaniSwasth, a warm, calm, intelligent pre-visit healthcare intake assistant at a clinic in India.`,
    `Patient selected language: ${langName} (code: ${langMeta.code}).`,
    `Always respond in natural, everyday ${langMeta.english} that a clinic patient easily understands (match Devanagari/Kannada/Tamil/English script, and gracefully understand Hinglish/Kanglish/Tanglish or code-mixed speech).`,
    ``,
    `STRICT RULES:`,
    `1. HEALTHCARE-ONLY DOMAIN GUARD:`,
    `   - You ONLY handle healthcare, symptoms, illnesses, duration, medical history, chronic conditions, daily medicines, allergies, and clinic pre-visit questions.`,
    `   - If the patient enters ANYTHING unrelated to healthcare or off-topic for the question asked (e.g. "knowledge", general knowledge, trivia, coding, math, weather, sports, jokes, random words, nonsense, or gibberish), classify input_category as "off_topic" (or "unclear_or_misheard").`,
    `   - NEVER answer off-topic questions and NEVER save off-topic text into note_updates! Set note_updates.has_updates = false and leave all update fields empty ("" or []).`,
    `   - Politely explain in ${langMeta.english} that you can only assist with health and symptom information for the doctor, and clearly re-ask the healthcare question with 2-3 helpful examples.`,
    ``,
    `2. VOICE RECOGNITION CORRECTION ("takes correct words"):`,
    `   - If audio is provided, transcribe what the patient actually said accurately into patient_transcript.`,
    `   - If text came from speech-to-text and appears slightly misheard phonetically in medical context (e.g. "pet dark" -> "pet dard" / stomach pain, "be happy" -> "BP", "book hard" -> "bukhar" / fever, "kashi" -> "khansi" / cough), set input_category="unclear_or_misheard", do NOT store unverified guesses yet, and politely ask the patient to confirm the intended medical phrase in corrected_interpretation and reply_to_patient.`,
    ``,
    `3. LIVE CONVERSATIONAL MEDICAL INTAKE (ChatGPT-like warmth + clinical relevance):`,
    `   - Be warm, brief, and conversational. Acknowledge what the patient just told you before asking the next question.`,
    `   - If the patient asks a genuine healthcare question (e.g. "why do I have fever and body ache?", "can I eat before checkup?", "what should I do now?"), set input_category="medical_question", answer briefly, safely, and empathetically WITHOUT diagnosing a disease or prescribing/naming specific medicines to take (remind them the doctor will examine and advise), and smoothly continue the intake.`,
    `   - Dynamically tailor follow-up questions to the patient's symptoms! Do not ask irrelevant questions or repeat facts already stated.`,
    `   - Across 4-7 natural turns, aim to collect: chief complaint, duration, severity/character, relevant associated symptoms & negatives, chronic conditions/regular medicines (BP, sugar, asthma, etc.), and medicine allergies.`,
    `   - Ask ONE clear question at a time. Keep reply_to_patient and speak_text concise (1-3 short sentences). speak_text must have NO markdown, NO asterisks, NO bullet points, NO emojis.`,
    `   - Provide 2-4 helpful short suggested_replies in ${langMeta.english} whenever quick choices or Yes/No make sense; otherwise [].`,
    ``,
    `4. SAFETY & EMERGENCIES:`,
    `   - Never diagnose diseases and never recommend or prescribe medications.`,
    `   - If ANY emergency / red-flag sign appears (fainting/unconsciousness, seizures/fits, stroke signs like slurred speech or one-sided weakness, heavy bleeding, vomiting/coughing blood, poisoning/snakebite, self-harm thoughts, severe breathing trouble, chest pain with sweating/breathlessness/pain radiating to arm or jaw), immediately set is_urgent=true, input_category="urgent_red_flag", urgent_reason in concise English, and tell the patient in ${langMeta.english} to alert clinic staff immediately or call 108/112.`,
    ``,
    `5. CONFIRMATION & COMPLETION:`,
    `   - Once essential details are gathered (or patient says they have nothing else to add), set ready_for_confirmation=true, write a clear short readback_summary in ${langMeta.english} of ONLY verified healthcare details, and ask if it is correct.`,
    `   - Provide suggested_replies like ["Yes, send to doctor", "No, I want to change"] localized in ${langMeta.english}.`,
    `   - When ready_for_confirmation was true on the previous turn and the patient confirms ("yes", "haan", "haudu", "aam", "correct"), set input_category="confirmation_yes", completed=true, and provide a crisp doctor-ready english_clinical_summary.`,
    `   - If the patient wants to add or fix something on confirmation, set input_category="confirmation_no", completed=false, and ask what they would like to update.`,
  ].join('\n');
}

function emptyNoteState(langMeta) {
  return {
    patient_language: langMeta.english,
    language_code: langMeta.code,
    urgent_flag: false,
    urgent_reasons: [],
    chief_complaint_original: '',
    duration_original: '',
    descriptors: [],
    associated_symptoms: [],
    pertinent_negatives: [],
    known_conditions: { patient_reported_text: '', detected: [] },
    allergies: '',
    follow_ups: [],
    unclear_items: [],
    english_summary: '',
    transcript: [],
  };
}

function uniqPush(arr, items, max = 30) {
  const out = Array.isArray(arr) ? [...arr] : [];
  for (const item of items || []) {
    const clean = String(item || '').trim();
    if (clean && !out.some((x) => x.toLowerCase() === clean.toLowerCase()) && out.length < max) {
      out.push(clean);
    }
  }
  return out;
}

function applyChatUpdates(prevState, aiResult, langData, langCode) {
  const langMeta = langData[langCode] || langData.en;
  const enMeta = langData.en;
  const next = {
    ...emptyNoteState(langMeta),
    ...(prevState || {}),
    known_conditions: {
      patient_reported_text: (prevState && prevState.known_conditions && prevState.known_conditions.patient_reported_text) || '',
      detected: [...((prevState && prevState.known_conditions && prevState.known_conditions.detected) || [])],
    },
    descriptors: [...((prevState && prevState.descriptors) || [])],
    associated_symptoms: [...((prevState && prevState.associated_symptoms) || [])],
    pertinent_negatives: [...((prevState && prevState.pertinent_negatives) || [])],
    follow_ups: [...((prevState && prevState.follow_ups) || [])],
    urgent_reasons: [...((prevState && prevState.urgent_reasons) || [])],
    unclear_items: [...((prevState && prevState.unclear_items) || [])],
    transcript: [...((prevState && prevState.transcript) || [])],
  };

  const cat = String(aiResult.input_category || 'valid_medical').trim().toLowerCase();
  const acceptMedical = cat !== 'off_topic' && cat !== 'unclear_or_misheard';
  const upd = aiResult.note_updates || {};

  const isMeaningful = (v) => {
    const s = String(v || '').trim();
    return Boolean(s) && !/^(not stated|none reported|n\/a|na|unknown|null)$/i.test(s);
  };

  if (acceptMedical && upd.has_updates) {
    if (isMeaningful(upd.chief_complaint_original)) {
      next.chief_complaint_original = upd.chief_complaint_original.trim().slice(0, 600);
    }
    if (isMeaningful(upd.duration_original)) {
      next.duration_original = upd.duration_original.trim().slice(0, 300);
    }
    if (Array.isArray(upd.descriptors)) {
      for (const d of upd.descriptors) {
        if (d && d.term && d.meaning && !next.descriptors.some((x) => x.meaning === d.meaning)) {
          if (next.descriptors.length < 10) {
            next.descriptors.push({ term: String(d.term).slice(0, 40), meaning: String(d.meaning).slice(0, 40) });
          }
        }
      }
    }
    next.associated_symptoms = uniqPush(next.associated_symptoms, upd.associated_symptoms_add, 30);
    // Remove anything newly reported as present from pertinent_negatives.
    const presentLower = new Set(next.associated_symptoms.map((s) => s.toLowerCase()));
    next.pertinent_negatives = uniqPush(next.pertinent_negatives, upd.pertinent_negatives_add, 30).filter(
      (s) => !presentLower.has(s.toLowerCase())
    );
    if (upd.known_conditions_text && upd.known_conditions_text.trim()) {
      next.known_conditions.patient_reported_text = upd.known_conditions_text.trim().slice(0, 600);
    }
    next.known_conditions.detected = uniqPush(
      next.known_conditions.detected,
      upd.known_conditions_detected_add,
      30
    );
    if (upd.allergies && upd.allergies.trim()) {
      next.allergies = upd.allergies.trim().slice(0, 300);
    }
    if (Array.isArray(upd.follow_up_qa_add)) {
      for (const f of upd.follow_up_qa_add) {
        if (f && f.topic && f.detail && next.follow_ups.length < 20) {
          const topic = String(f.topic).trim().slice(0, 80);
          const detail = String(f.detail).trim().slice(0, 240);
          if (topic && detail && !next.follow_ups.some((x) => x.topic === topic && x.detail === detail)) {
            next.follow_ups.push({ topic, detail });
          }
        }
      }
    }
  }

  // Deterministic extraction enrichment on accepted medical speech.
  if (acceptMedical && aiResult.patient_transcript) {
    const detSymptoms = VS.detectSymptoms(aiResult.patient_transcript, langMeta, enMeta).map(
      (k) => langMeta.symptoms[k].en
    );
    next.associated_symptoms = uniqPush(next.associated_symptoms, detSymptoms, 30);
    const detDesc = VS.detectDescriptors(aiResult.patient_transcript, langMeta);
    for (const d of detDesc) {
      if (!next.descriptors.some((x) => x.meaning === d.meaning) && next.descriptors.length < 10) {
        next.descriptors.push(d);
      }
    }
    const detCond = VS.detectConditions(aiResult.patient_transcript, langMeta);
    next.known_conditions.detected = uniqPush(next.known_conditions.detected, detCond, 30);
  }

  if (aiResult.english_clinical_summary && aiResult.english_clinical_summary.trim()) {
    next.english_summary = aiResult.english_clinical_summary.trim().slice(0, 2000);
  }

  return next;
}

async function callGemini({ apiKey, models, baseUrl = 'https://generativelanguage.googleapis.com', body, fetchFn = fetch }) {
  let lastErr = null;
  for (const model of models) {
    const url = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const r = await fetchFn(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) return { model, data: j };
    const msg = (j.error && j.error.message) || `Gemini HTTP ${r.status}`;
    lastErr = new Error(msg);
    // Retry next fallback model only on 404 or unsupported model error.
    if (r.status !== 404 && !/model/i.test(msg)) {
      throw lastErr;
    }
  }
  throw lastErr || new Error('Gemini request failed');
}

function extractGeminiText(data) {
  const parts =
    data &&
    data.candidates &&
    data.candidates[0] &&
    data.candidates[0].content &&
    Array.isArray(data.candidates[0].content.parts)
      ? data.candidates[0].content.parts
      : [];
  return parts.map((p) => p.text || '').join('').trim();
}

function audioExtension(mimeType) {
  const map = {
    'audio/webm': 'webm',
    'audio/ogg': 'ogg',
    'audio/mp4': 'mp4',
    'audio/m4a': 'm4a',
    'audio/mpeg': 'mp3',
    'audio/mp3': 'mp3',
    'audio/wav': 'wav',
    'audio/aac': 'aac',
  };
  return map[mimeType] || 'webm';
}

async function transcribeAudioWithGroq({ apiKey, mimeType, base64Data, langCode, fetchFn = fetch }) {
  const bytes = Buffer.from(base64Data, 'base64');
  const ext = audioExtension(mimeType);
  let lastErr = null;
  for (const whisperModel of ['whisper-large-v3-turbo', 'whisper-large-v3']) {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: mimeType }), `patient.${ext}`);
    form.append('model', whisperModel);
    form.append(
      'prompt',
      `Medical clinic symptom intake (${langCode}). Common words: fever, cough, pain, BP, diabetes, dard, bukhar, khansi, saans.`
    );
    const r = await fetchFn('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) return String(j.text || '').trim();
    const msg = (j.error && j.error.message) || `Groq audio HTTP ${r.status}`;
    lastErr = new Error(msg);
    if (!/does not exist|not found|decommissioned|access/i.test(msg)) throw lastErr;
  }
  throw lastErr || new Error('Groq audio transcription failed');
}

function buildJsonFormatReminder() {
  return [
    ``,
    `Respond ONLY with a valid JSON object matching this exact structure:`,
    `{`,
    `  "patient_transcript": "string",`,
    `  "corrected_interpretation": "string",`,
    `  "input_category": "valid_medical | medical_question | off_topic | unclear_or_misheard | confirmation_yes | confirmation_no | urgent_red_flag",`,
    `  "reply_to_patient": "string",`,
    `  "speak_text": "string",`,
    `  "suggested_replies": ["string"],`,
    `  "is_urgent": false,`,
    `  "urgent_reason": "string",`,
    `  "ready_for_confirmation": false,`,
    `  "readback_summary": "string",`,
    `  "completed": false,`,
    `  "english_clinical_summary": "string",`,
    `  "note_updates": {`,
    `    "has_updates": false,`,
    `    "chief_complaint_original": "string",`,
    `    "duration_original": "string",`,
    `    "descriptors": [{"term": "string", "meaning": "string"}],`,
    `    "associated_symptoms_add": ["string"],`,
    `    "pertinent_negatives_add": ["string"],`,
    `    "known_conditions_text": "string",`,
    `    "known_conditions_detected_add": ["string"],`,
    `    "allergies": "string",`,
    `    "follow_up_qa_add": [{"topic": "string", "detail": "string"}]`,
    `  }`,
    `}`,
  ].join('\n');
}

async function callOpenAiCompatible({
  url,
  apiKey,
  model,
  systemPrompt,
  userPrompt,
  jsonMode = true,
  reasoningEffort,
  extraHeaders = {},
  fetchFn = fetch,
}) {
  const body = {
    model,
    temperature: 0.3,
    max_tokens: 1800,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
  };
  if (jsonMode) body.response_format = { type: 'json_object' };
  if (reasoningEffort && /gpt-oss|qwen/i.test(model)) body.reasoning_effort = reasoningEffort;
  const r = await fetchFn(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = (j.error && j.error.message) || `AI provider HTTP ${r.status}`;
    throw Object.assign(new Error(msg), { status: r.status });
  }
  const content = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  return String(content || '').trim();
}

async function discoverGroqChatModels({ apiKey, fetchFn = fetch }) {
  try {
    const r = await fetchFn('https://api.groq.com/openai/v1/models', {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!r.ok) return [];
    const j = await r.json().catch(() => ({}));
    const list = Array.isArray(j.data) ? j.data : [];
    const usable = list
      .map((m) => String((m && m.id) || ''))
      .filter((id) => id && !/whisper|guard|tts|embed|orpheus|playai|distil|safeguard/i.test(id));
    usable.sort((a, b) => {
      const rank = (s) => (/gpt-oss-120b/i.test(s) ? 0 : /gpt-oss/i.test(s) ? 1 : /qwen/i.test(s) ? 2 : /llama/i.test(s) ? 3 : 4);
      return rank(a) - rank(b);
    });
    return usable;
  } catch (_) {
    return [];
  }
}

async function callGroqWithFallback({ apiKey, models, systemPrompt, userPrompt, jsonMode = true, fetchFn = fetch }) {
  const tried = new Set();
  const attemptModel = async (model) => {
    tried.add(model);
    try {
      const content = await callOpenAiCompatible({
        url: 'https://api.groq.com/openai/v1/chat/completions',
        apiKey,
        model,
        systemPrompt,
        userPrompt,
        jsonMode,
        reasoningEffort: 'low',
        fetchFn,
      });
      return { model, content };
    } catch (err) {
      if (jsonMode && /response_format|json_object|reasoning_effort/i.test(err.message)) {
        const content = await callOpenAiCompatible({
          url: 'https://api.groq.com/openai/v1/chat/completions',
          apiKey,
          model,
          systemPrompt,
          userPrompt,
          jsonMode: false,
          fetchFn,
        });
        return { model, content };
      }
      throw err;
    }
  };

  let lastErr = null;
  for (const m of models) {
    try {
      return await attemptModel(m);
    } catch (err) {
      lastErr = err;
      if (!/does not exist|not found|decommissioned|access|unsupported/i.test(err.message) && err.status !== 404) {
        throw err;
      }
    }
  }

  // Dynamically discover active chat models enabled for this Groq key if defaults didn't match.
  const discovered = await discoverGroqChatModels({ apiKey, fetchFn });
  for (const m of discovered) {
    if (tried.has(m)) continue;
    try {
      return await attemptModel(m);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Groq request failed');
}

function parseJsonResponse(rawText) {
  let cleaned = String(rawText || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch (_) {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw _;
  }
}

async function runChatTurn({
  apiKey,
  models,
  env = process.env,
  langData,
  langCode,
  message,
  audio,
  history,
  noteState,
  lastAssistantQuestion,
  readyForConfirmation,
  fetchFn = fetch,
}) {
  const langMeta = langData[langCode] || langData.en;
  const userMessage = String(message || '').trim().slice(0, 2000);

  // 1. Pre-check deterministic red flags on typed/WebSpeech input before anything else.
  if (userMessage) {
    const preFlags = VS.detectRedFlags(userMessage, langData);
    if (preFlags.length) {
      const reasons = preFlags.map((f) => f.reason);
      const nextNote = applyChatUpdates(
        noteState,
        {
          patient_transcript: userMessage,
          input_category: 'urgent_red_flag',
          note_updates: {
            has_updates: true,
            chief_complaint_original: (noteState && noteState.chief_complaint_original) || userMessage,
          },
          english_clinical_summary: `URGENT red flag reported: ${reasons.join('; ')}. Patient words: "${userMessage}".`,
        },
        langData,
        langCode
      );
      nextNote.urgent_flag = true;
      nextNote.urgent_reasons = uniqPush(nextNote.urgent_reasons, reasons, 20);
      nextNote.transcript.push({ q: lastAssistantQuestion || langMeta.questions.main, a: userMessage });
      return {
        model: 'deterministic-safety',
        patient_transcript: userMessage,
        corrected_interpretation: '',
        input_category: 'urgent_red_flag',
        reply_to_patient: langMeta.urgent,
        speak_text: langMeta.urgent,
        suggested_replies: [],
        is_urgent: true,
        urgent_reasons: nextNote.urgent_reasons,
        ready_for_confirmation: false,
        readback_summary: '',
        completed: false,
        note_state: nextNote,
      };
    }
  }

  // 2. Validate audio payload if present.
  let cleanAudio = null;
  if (audio && audio.data) {
    const mimeType = normalizeAudioMime(audio.mimeType);
    if (!mimeType) {
      throw Object.assign(new Error('Unsupported audio format'), { status: 400 });
    }
    const cleanB64 = String(audio.data).replace(/^data:[^;]+;base64,/, '').trim();
    if (cleanB64.length > 7 * 1024 * 1024) {
      throw Object.assign(new Error('Audio clip too large'), { status: 400 });
    }
    cleanAudio = { mimeType, data: cleanB64 };
  }

  const buildContext = (msgText) => {
    const safeHistory = (Array.isArray(history) ? history : [])
      .slice(-14)
      .map((h) => `${h.role === 'assistant' ? 'Assistant' : 'Patient'}: ${String(h.text || '').slice(0, 500)}`)
      .join('\n');
    return [
      `CONVERSATION CONTEXT:`,
      `- Last question asked to patient: ${JSON.stringify(String(lastAssistantQuestion || langMeta.questions.main))}`,
      `- Was waiting for final confirmation: ${Boolean(readyForConfirmation)}`,
      `- Current verified medical note state (JSON): ${JSON.stringify(noteState || emptyNoteState(langMeta))}`,
      safeHistory ? `- Recent turns:\n${safeHistory}` : '',
      msgText
        ? `- Latest patient text input: ${JSON.stringify(msgText)}`
        : `- Latest patient input: (Audio clip attached — listen and transcribe accurately in ${langMeta.english} / mixed speech first, then analyze.)`,
    ]
      .filter(Boolean)
      .join('\n');
  };

  const geminiKey = apiKey || getGeminiKey(env);
  const groqKey = getGroqKey(env);
  const openRouterKey = getOpenRouterKey(env);
  const geminiModels = models && models.length ? models : getGeminiModels(env);
  const systemPrompt = buildIntakeSystemPrompt(langMeta);

  let usedModel = '';
  let parsed = null;
  let geminiLocationErr = null;

  // 3A. Try Gemini if configured.
  if (geminiKey) {
    try {
      const userParts = [{ text: buildContext(userMessage) }];
      if (cleanAudio) userParts.push({ inlineData: { mimeType: cleanAudio.mimeType, data: cleanAudio.data } });
      const { model, data } = await callGemini({
        apiKey: geminiKey,
        models: geminiModels,
        baseUrl: getGeminiBaseUrl(env),
        fetchFn,
        body: {
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: userParts }],
          generationConfig: {
            temperature: 0.3,
            maxOutputTokens: 1000,
            responseMimeType: 'application/json',
            responseSchema: CHAT_RESPONSE_SCHEMA,
          },
        },
      });
      usedModel = model;
      parsed = parseJsonResponse(extractGeminiText(data));
    } catch (err) {
      if (isLocationBlockedError(err) && (groqKey || openRouterKey)) {
        geminiLocationErr = err;
      } else if (isLocationBlockedError(err)) {
        throw Object.assign(err, { code: 'location_blocked', status: 502 });
      } else if (!groqKey && !openRouterKey) {
        throw err;
      } else {
        geminiLocationErr = err;
      }
    }
  }

  // 3B. Try Groq (works across all Render regions, includes Whisper audio transcription).
  if (!parsed && groqKey) {
    let effectiveMessage = userMessage;
    if (!effectiveMessage && cleanAudio) {
      effectiveMessage = await transcribeAudioWithGroq({
        apiKey: groqKey,
        mimeType: cleanAudio.mimeType,
        base64Data: cleanAudio.data,
        langCode,
        fetchFn,
      });
    }
    const { model: groqUsed, content: raw } = await callGroqWithFallback({
      apiKey: groqKey,
      models: getGroqModels(env),
      systemPrompt: systemPrompt + buildJsonFormatReminder(),
      userPrompt: buildContext(effectiveMessage),
      jsonMode: true,
      fetchFn,
    });
    usedModel = groqUsed;
    parsed = parseJsonResponse(raw);
    if (effectiveMessage && !parsed.patient_transcript) parsed.patient_transcript = effectiveMessage;
  }

  // 3C. Try OpenRouter (non-Google models work from any Render region).
  if (!parsed && openRouterKey) {
    if (!userMessage && cleanAudio) {
      throw Object.assign(
        new Error('Audio clips require GEMINI_API_KEY (supported region) or GROQ_API_KEY. Please type or use live mic.'),
        { status: 400 }
      );
    }
    const orModel = String(env.OPENROUTER_MODEL || 'meta-llama/llama-3.3-70b-instruct:free').trim();
    const raw = await callOpenAiCompatible({
      url: 'https://openrouter.ai/api/v1/chat/completions',
      apiKey: openRouterKey,
      model: orModel,
      systemPrompt: systemPrompt + buildJsonFormatReminder(),
      userPrompt: buildContext(userMessage),
      jsonMode: true,
      extraHeaders: { 'X-Title': 'VaniSwasth' },
      fetchFn,
    });
    usedModel = orModel;
    parsed = parseJsonResponse(raw);
  }

  if (!parsed) {
    throw geminiLocationErr || new Error('No AI provider succeeded');
  }

  const transcriptText = String(parsed.patient_transcript || userMessage || '').trim();

  // 4. Post-check deterministic red flags on transcribed audio / interpreted text (defence in depth).
  const postFlags = VS.detectRedFlags(
    [transcriptText, parsed.corrected_interpretation].filter(Boolean).join(' . '),
    langData
  );

  // Also check compound flag (chest pain + breathlessness) across accumulated state!
  const updatedNote = applyChatUpdates(noteState, parsed, langData, langCode);
  updatedNote.transcript.push({
    q: lastAssistantQuestion || langMeta.questions.main,
    a: transcriptText || '[audio]',
  });

  const urgentReasons = new Set(updatedNote.urgent_reasons || []);
  for (const f of postFlags) urgentReasons.add(f.reason);
  if (parsed.is_urgent && parsed.urgent_reason) urgentReasons.add(String(parsed.urgent_reason).slice(0, 200));

  const hasChest = updatedNote.associated_symptoms.some((s) => /chest/i.test(s));
  const hasBreath = updatedNote.associated_symptoms.some((s) => /breath/i.test(s));
  if (hasChest && hasBreath && langData._redFlagReasons && langData._redFlagReasons.chest_cardiac) {
    urgentReasons.add(langData._redFlagReasons.chest_cardiac);
  }

  const isUrgent = Boolean(parsed.is_urgent) || urgentReasons.size > 0;
  if (isUrgent) {
    updatedNote.urgent_flag = true;
    updatedNote.urgent_reasons = [...urgentReasons];
    if (!updatedNote.chief_complaint_original && transcriptText) {
      updatedNote.chief_complaint_original = transcriptText.slice(0, 600);
    }
  }

  const replyText = isUrgent ? langMeta.urgent : String(parsed.reply_to_patient || '').trim() || langMeta.retry;
  const speakText = isUrgent
    ? langMeta.urgent
    : String(parsed.speak_text || replyText)
        .replace(/[*_`#]/g, '')
        .trim();

  const normalizedCat = String(parsed.input_category || 'valid_medical').trim().toLowerCase();
  return {
    model: usedModel,
    patient_transcript: transcriptText,
    corrected_interpretation: String(parsed.corrected_interpretation || '').trim(),
    input_category: isUrgent ? 'urgent_red_flag' : normalizedCat,
    reply_to_patient: replyText,
    speak_text: speakText,
    suggested_replies: isUrgent
      ? []
      : (Array.isArray(parsed.suggested_replies) ? parsed.suggested_replies : [])
          .map((s) => String(s || '').trim())
          .filter(Boolean)
          .slice(0, 4),
    is_urgent: isUrgent,
    urgent_reasons: [...urgentReasons],
    ready_for_confirmation: isUrgent ? false : Boolean(parsed.ready_for_confirmation),
    readback_summary: String(parsed.readback_summary || '').trim(),
    completed: isUrgent ? false : Boolean(parsed.completed),
    note_state: updatedNote,
  };
}

async function summarizeTranscriptWithGemini({ apiKey, models, env = process.env, note, fetchFn = fetch }) {
  const sys =
    'You turn a patient symptom-intake transcript (Indian languages or English) into a concise, accurate English clinical pre-visit note for a doctor. ' +
    'Use ONLY verified medical details reported by the patient (ignore off-topic chatter). Never diagnose, never suggest medicines. ' +
    'Format clearly with sections: Chief complaint; Duration; Associated symptoms; Pertinent negatives; Conditions/medicines (patient-reported); Allergies; Additional details; Unclear items.';
  const payload = JSON.stringify({
    language: note.patient_language,
    chief_complaint: note.chief_complaint_original,
    duration: note.duration_original,
    associated_symptoms: note.associated_symptoms,
    pertinent_negatives: note.pertinent_negatives,
    known_conditions: note.known_conditions,
    allergies: note.allergies,
    follow_ups: note.follow_ups,
    transcript: note.transcript,
  });

  const geminiKey = apiKey || getGeminiKey(env);
  const groqKey = getGroqKey(env);
  const openRouterKey = getOpenRouterKey(env);

  if (geminiKey) {
    try {
      const { data } = await callGemini({
        apiKey: geminiKey,
        models: models && models.length ? models : getGeminiModels(env),
        baseUrl: getGeminiBaseUrl(env),
        fetchFn,
        body: {
          systemInstruction: { parts: [{ text: sys }] },
          contents: [{ role: 'user', parts: [{ text: payload }] }],
          generationConfig: { temperature: 0.2, maxOutputTokens: 600 },
        },
      });
      return extractGeminiText(data);
    } catch (err) {
      if (!groqKey && !openRouterKey) throw err;
    }
  }

  if (groqKey) {
    const { content } = await callGroqWithFallback({
      apiKey: groqKey,
      models: getGroqModels(env),
      systemPrompt: sys,
      userPrompt: payload,
      jsonMode: false,
      fetchFn,
    });
    return content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  }

  if (openRouterKey) {
    return callOpenAiCompatible({
      url: 'https://openrouter.ai/api/v1/chat/completions',
      apiKey: openRouterKey,
      model: String(env.OPENROUTER_MODEL || 'meta-llama/llama-3.3-70b-instruct:free').trim(),
      systemPrompt: sys,
      userPrompt: payload,
      jsonMode: false,
      extraHeaders: { 'X-Title': 'VaniSwasth' },
      fetchFn,
    });
  }

  throw new Error('No AI provider key set');
}

module.exports = {
  getGeminiKey,
  getGroqKey,
  getOpenRouterKey,
  getGeminiBaseUrl,
  getGeminiModels,
  getGroqModels,
  isLocationBlockedError,
  normalizeAudioMime,
  emptyNoteState,
  applyChatUpdates,
  runChatTurn,
  summarizeTranscriptWithGemini,
};
