/*
 * VaniSwasth shared engine (runs in the browser AND in Node).
 *
 * - Text normalisation for Indic scripts and romanised speech
 * - Deterministic red-flag detection (no LLM involved, works offline)
 * - Rule-based symptom / descriptor / condition extraction
 * - The Intake state machine that drives the voice conversation
 *
 * The server re-runs the red-flag check on every saved transcript, so a
 * tampered or buggy client can never hide an urgent case.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.VS = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------- text helpers ----------
  const norm = (s) =>
    String(s || '')
      .normalize('NFC')
      .toLowerCase()
      .replace(/़/g, '') // Devanagari nukta: ज़ -> ज
      .replace(/ँ/g, 'ं') // chandrabindu -> anusvara: खाँसी -> खांसी
      .replace(/[‘’]/g, "'")
      .replace(/\s+/g, ' ')
      .trim();

  const tokens = (s) => norm(s).split(/[\s,.;:!?।"'()\-]+/).filter(Boolean);

  // Short latin words (bp, tb, ya...) must match whole tokens, otherwise "tb" hits "outbreak".
  function matches(text, tokenList, word) {
    const w = norm(word);
    if (!w) return false;
    if (/^[a-z]{1,3}$/.test(w)) return tokenList.includes(w);
    return text.includes(w);
  }

  const anyMatch = (text, tokenList, words) => words.some((w) => matches(text, tokenList, w));

  const langsOf = (data) =>
    Object.fromEntries(Object.entries(data).filter(([k]) => !k.startsWith('_')));

  // ---------- red flags ----------
  // Checked against EVERY language at once, so mixed speech (Hinglish etc.) is still caught.
  function detectRedFlags(text, data) {
    const t = norm(text);
    const tk = tokens(text);
    const reasons = data._redFlagReasons || {};
    const hit = new Map();
    for (const L of Object.values(langsOf(data))) {
      for (const [id, words] of Object.entries(L.redFlags || {})) {
        if (!hit.has(id) && anyMatch(t, tk, words)) hit.set(id, reasons[id] || id);
      }
    }
    return [...hit].map(([id, reason]) => ({ id, reason }));
  }

  // ---------- extraction ----------
  function detectSymptoms(text, L, EN) {
    const t = norm(text);
    const tk = tokens(text);
    const out = [];
    for (const key of Object.keys(L.symptoms)) {
      const words = [...L.symptoms[key].words, ...(EN && EN !== L ? EN.symptoms[key].words : [])];
      if (anyMatch(t, tk, words)) out.push(key);
    }
    return out;
  }

  function detectDescriptors(text, L) {
    const t = norm(text);
    const tk = tokens(text);
    const seen = new Set();
    const out = [];
    for (const d of L.descriptors || []) {
      if (matches(t, tk, d.w) && !seen.has(d.en)) {
        seen.add(d.en);
        out.push({ term: d.w, meaning: d.en });
      }
    }
    return out;
  }

  function detectConditions(text, L) {
    const t = norm(text);
    const tk = tokens(text);
    return (L.conditions || []).filter((c) => anyMatch(t, tk, c.words)).map((c) => c.en);
  }

  function yesNo(text, L) {
    const tk = new Set(tokens(text));
    const inList = (list) => list.some((w) => tk.has(norm(w)));
    if (inList(L.no)) return 'no'; // "नहीं है" contains both; no wins
    if (inList(L.yes)) return 'yes';
    return null;
  }

  const isShortNo = (text, L) => yesNo(text, L) === 'no' && tokens(text).length <= 3;

  // ---------- the intake conversation ----------
  const YN_STEPS = new Set(['chest_check', 'fever', 'cough', 'breath', 'dizzy', 'vomit', 'confirm']);

  class Intake {
    constructor(data, code) {
      this.data = data;
      this.all = langsOf(data);
      this.L = this.all[code];
      this.EN = this.all.en;
      this.reset();
      this.d.transcript = [];
      this.d.restarts = 0;
      this.d.urgent = [];
      this.d.unclear = [];
      this.finished = false;
    }

    reset() {
      const keep = this.d || {};
      this.d = {
        complaint: '',
        duration: '',
        present: [],
        denied: [],
        descriptors: [],
        conditionsRaw: '',
        conditions: [],
        allergyRaw: '',
        transcript: keep.transcript || [],
        restarts: keep.restarts || 0,
        urgent: keep.urgent || [],
        unclear: keep.unclear || [],
      };
      this.step = 'main';
      this.queue = [];
      this.tries = 0;
    }

    intro() {
      return this.L.intro;
    }

    questionText(step) {
      if (step === 'confirm') return this.readback();
      return this.L.questions[step];
    }

    view(prefix) {
      const text = this.questionText(this.step);
      return {
        type: 'ask',
        id: this.step,
        kind: YN_STEPS.has(this.step) ? 'yn' : 'free',
        text,
        speak: prefix ? prefix + ' ' + text : text,
      };
    }

    start() {
      return this.view();
    }

    readback() {
      const { L, d } = this;
      const labels = d.present.map((k) => L.symptoms[k].label);
      const trim = (s) => String(s).replace(/[\s.।!?]+$/, '');
      return [
        `${L.rb.complaint} ${trim(d.complaint)}.`,
        d.duration ? `${L.rb.duration} ${trim(d.duration)}.` : '',
        labels.length ? `${L.rb.with} ${labels.join(', ')}.` : '',
        L.rb.confirm,
      ]
        .filter(Boolean)
        .join(' ');
    }

    addPresent(keys) {
      for (const k of keys) if (!this.d.present.includes(k)) this.d.present.push(k);
    }

    // Chest pain together with breathlessness is escalated even if neither alone would be.
    compoundFlag() {
      const p = this.d.present;
      if (p.includes('chest') && p.includes('breath')) {
        return [{ id: 'chest_cardiac', reason: this.data._redFlagReasons.chest_cardiac }];
      }
      return null;
    }

    urgent(flags) {
      this.finished = true;
      for (const f of flags) if (!this.d.urgent.some((u) => u.id === f.id)) this.d.urgent.push(f);
      return { type: 'urgent', reasons: this.d.urgent, text: this.L.urgent, note: this.note() };
    }

    advance() {
      this.tries = 0;
      if (!this.queue.length) return this.finish();
      this.step = this.queue.shift();
      return this.view();
    }

    retry() {
      if (this.tries < 1) {
        this.tries++;
        return { ...this.view(this.L.retry), retry: true };
      }
      this.d.unclear.push(`No clear answer to: "${this.questionText(this.step)}"`);
      if (this.step === 'main') {
        this.step = 'duration';
        this.tries = 0;
        return this.view();
      }
      if (this.step === 'duration') this.buildQueue();
      return this.advance();
    }

    finish() {
      this.finished = true;
      return { type: 'done', text: this.L.ui.done, note: this.note() };
    }

    buildQueue() {
      const { L, d } = this;
      const q = [];
      if (d.present.includes('chest')) q.push('chest_check');
      for (const k of L.askOrder) if (!d.present.includes(k)) q.push(k);
      q.push('conditions', 'allergy', 'confirm');
      this.queue = q;
    }

    // Feed one patient utterance, get the next thing to say.
    answer(raw) {
      const text = String(raw || '').trim();
      const asked = this.questionText(this.step);
      this.d.transcript.push({ q: asked, a: text });
      if (!text) return this.retry();

      const flags = detectRedFlags(text, this.data);
      if (flags.length) return this.urgent(flags);

      const { L, d, EN } = this;
      const step = this.step;

      if (step === 'main') {
        d.complaint = text;
        d.descriptors = detectDescriptors(text, L);
        this.addPresent(detectSymptoms(text, L, EN));
        this.step = 'duration';
        this.tries = 0;
        return this.view();
      }

      if (step === 'duration') {
        d.duration = text;
        this.addPresent(detectSymptoms(text, L, EN));
        const c = this.compoundFlag();
        if (c) return this.urgent(c);
        this.buildQueue();
        return this.advance();
      }

      if (step === 'conditions') {
        d.conditionsRaw = isShortNo(text, L) ? '' : text;
        d.conditions = detectConditions(text, L);
        return this.advance();
      }

      if (step === 'allergy') {
        d.allergyRaw = isShortNo(text, L) ? '' : text;
        return this.advance();
      }

      // yes/no steps
      const yn = yesNo(text, L);
      if (!yn) return this.retry();

      if (step === 'chest_check') {
        if (yn === 'yes') return this.urgent([{ id: 'chest_cardiac', reason: this.data._redFlagReasons.chest_cardiac }]);
        return this.advance();
      }

      if (step === 'confirm') {
        if (yn === 'yes') return this.finish();
        d.restarts++;
        if (d.restarts > 1) {
          d.unclear.push('Patient did not confirm the read-back summary');
          return this.finish();
        }
        this.reset();
        return { ...this.view(this.L.redo), restarted: true };
      }

      // associated symptom questions: fever, cough, breath, dizzy, vomit
      if (yn === 'yes') {
        this.addPresent([step]);
        const c = this.compoundFlag();
        if (c) return this.urgent(c);
      } else if (!d.denied.includes(step)) {
        d.denied.push(step);
      }
      return this.advance();
    }

    // Structured note for the doctor (English labels; patient's words kept verbatim).
    note() {
      const { L, d } = this;
      const labelEn = (k) => L.symptoms[k].en;
      const chiefTranscript = d.transcript.find((t) => t.a) || { a: '' };
      return {
        patient_language: L.english,
        language_code: L.code,
        urgent_flag: d.urgent.length > 0,
        urgent_reasons: d.urgent.map((u) => u.reason),
        chief_complaint_original: d.complaint || chiefTranscript.a,
        duration_original: d.duration || 'Not stated',
        descriptors: d.descriptors,
        associated_symptoms: d.present.map(labelEn),
        pertinent_negatives: d.denied.map(labelEn),
        known_conditions: {
          patient_reported_text: d.conditionsRaw || 'None reported',
          detected: d.conditions,
        },
        allergies: d.allergyRaw || 'None reported',
        unclear_items: d.unclear,
        transcript: d.transcript,
        created_at: new Date().toISOString(),
      };
    }
  }

  return { norm, tokens, langsOf, detectRedFlags, detectSymptoms, detectDescriptors, detectConditions, yesNo, Intake, YN_STEPS };
});
