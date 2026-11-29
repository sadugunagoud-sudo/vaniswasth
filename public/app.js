/* VaniSwasth patient kiosk: voice in, voice out, structured note for the doctor. */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const TTS = 'speechSynthesis' in window;

  let DATA = null; // languages.json
  let langCode = 'hi';
  let intake = null;
  let rec = null;
  let session = 0; // bumped on stop/restart so stale async callbacks do nothing
  let micBlocked = false;

  const L = () => DATA[langCode];
  const show = (id) => {
    for (const s of ['start', 'talk', 'urgent', 'done']) $('screen-' + s).hidden = s !== id;
    window.scrollTo(0, 0);
  };

  // ---------- boot ----------
  async function boot() {
    DATA = await (await fetch('/api/languages')).json();
    renderLangs();
    applyUI();
    try {
      const cfg = await (await fetch('/api/config')).json();
      $('llmStatus').textContent = cfg.llm ? '' : 'AI English summary: key not set (optional feature)';
    } catch (_) {}
    $('support').textContent = SR
      ? 'Tip: allow the microphone when the browser asks. You can also type any answer.'
      : 'This browser has no speech recognition (use Chrome or Edge for voice). You can still type your answers.';
    flushPending();
  }

  function renderLangs() {
    const box = $('langs');
    box.innerHTML = '';
    for (const code of Object.keys(DATA).filter((k) => !k.startsWith('_'))) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'lang';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(code === langCode));
      b.innerHTML = `${DATA[code].name}<small>${DATA[code].english}</small>`;
      b.onclick = () => {
        langCode = code;
        renderLangs();
        applyUI();
      };
      box.appendChild(b);
    }
  }

  function applyUI() {
    const ui = L().ui;
    document.documentElement.lang = langCode;
    $('tagline').textContent = ui.tagline;
    $('tokenLabel').textContent = ui.tokenLabel;
    $('consentText').textContent = ui.consent;
    $('startBtn').textContent = ui.start;
    $('typeLabel').textContent = ui.typeInstead;
    $('sendBtn').textContent = ui.send;
    $('repeatBtn').textContent = ui.repeat;
    $('stopBtn').textContent = ui.stop;
    $('mic').setAttribute('aria-label', ui.mic);
    $('urgentTitle').textContent = ui.urgentTitle;
    $('doneTitle').textContent = ui.summaryTitle;
  }

  $('consent').onchange = () => ($('startBtn').disabled = !$('consent').checked);

  // ---------- speech out ----------
  function pickVoice(lang) {
    const voices = speechSynthesis.getVoices();
    const want = lang.toLowerCase();
    return (
      voices.find((v) => v.lang.replace('_', '-').toLowerCase() === want) ||
      voices.find((v) => v.lang.toLowerCase().startsWith(want.slice(0, 2)))
    );
  }

  function speak(text) {
    return new Promise((resolve) => {
      if (!TTS) return resolve();
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = L().speech;
      const v = pickVoice(u.lang);
      if (v) u.voice = v;
      u.rate = 0.92;
      let finished = false;
      const fin = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve();
      };
      // Chrome sometimes never fires onend; do not hang the conversation.
      const timer = setTimeout(fin, Math.max(4000, text.length * 130));
      u.onend = fin;
      u.onerror = fin;
      speechSynthesis.speak(u);
    });
  }

  // ---------- speech in ----------
  function stopListening() {
    if (rec) {
      rec.onend = rec.onresult = rec.onerror = null;
      try { rec.abort(); } catch (_) {}
      rec = null;
    }
    $('mic').classList.remove('listening');
  }

  function listen() {
    if (!SR || micBlocked || !intake || intake.finished) return;
    stopListening();
    const my = session;
    const r = new SR();
    rec = r;
    r.lang = L().speech;
    r.interimResults = true;
    r.continuous = false;
    let finalText = '';
    let error = '';
    r.onstart = () => {
      $('mic').classList.add('listening');
      $('status').textContent = L().ui.listening;
    };
    r.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) finalText += res[0].transcript + ' ';
        else interim += res[0].transcript;
      }
      $('heard').textContent = (finalText + interim).trim();
    };
    r.onerror = (e) => {
      error = e.error;
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        micBlocked = true;
        $('status').textContent = L().ui.noMic;
      }
    };
    r.onend = () => {
      $('mic').classList.remove('listening');
      if (my !== session) return;
      if (finalText.trim()) submit(finalText.trim());
      else if (!micBlocked) $('status').textContent = error && error !== 'no-speech' ? '' : L().ui.mic;
    };
    try { r.start(); } catch (_) {}
  }

  // ---------- conversation ----------
  function startSession() {
    session++;
    micBlocked = false;
    intake = new VS.Intake(DATA, langCode);
    show('talk');
    const first = intake.start();
    render(first);
    runAsk(first, L().intro + ' ' + first.text);
  }

  function render(view) {
    $('qtext').textContent = view.text;
    $('heard').textContent = '';
    $('status').textContent = L().ui.mic;
    const yn = view.kind === 'yn';
    $('ynRow').hidden = !yn;
    if (yn) {
      const confirm = view.id === 'confirm';
      $('yesBtn').textContent = confirm ? L().ui.correct : L().ui.yes;
      $('noBtn').textContent = confirm ? L().ui.change : L().ui.no;
    }
    $('bar').style.width = Math.min(95, intake.d.transcript.length * 9) + '%';
    $('typeInput').value = '';
  }

  async function runAsk(view, spoken) {
    const my = session;
    await speak(spoken || view.speak || view.text);
    if (my !== session) return;
    listen();
  }

  async function submit(text) {
    const my = session;
    stopListening();
    if (!intake || intake.finished) return;
    $('heard').textContent = text;
    const res = intake.answer(text);
    if (res.type === 'ask') {
      render(res);
      $('heard').textContent = text;
      return runAsk(res);
    }
    if (res.type === 'urgent') return showUrgent(res, my);
    if (res.type === 'done') return showDone(res, my);
  }

  async function saveNote(note) {
    const body = { token_id: $('token').value.trim(), language_code: langCode, note };
    try {
      const r = await fetch('/api/notes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error('save failed');
      return await r.json();
    } catch (_) {
      // Offline-tolerant kiosk: keep the note locally and retry later.
      try {
        const q = JSON.parse(localStorage.getItem('vs_pending') || '[]');
        q.push(body);
        localStorage.setItem('vs_pending', JSON.stringify(q));
      } catch (__) {}
      return null;
    }
  }

  async function flushPending() {
    let q;
    try { q = JSON.parse(localStorage.getItem('vs_pending') || '[]'); } catch (_) { return; }
    if (!q.length) return;
    const left = [];
    for (const body of q) {
      try {
        const r = await fetch('/api/notes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        if (!r.ok) left.push(body);
      } catch (_) { left.push(body); }
    }
    try { localStorage.setItem('vs_pending', JSON.stringify(left)); } catch (_) {}
  }
  window.addEventListener('online', flushPending);

  async function showUrgent(res, my) {
    stopListening();
    await saveNote(res.note);
    if (my !== session) return;
    show('urgent');
    $('urgentText').textContent = res.text;
    $('urgentReasons').innerHTML = '';
    for (const r of res.reasons) {
      const li = document.createElement('li');
      li.textContent = r.reason;
      $('urgentReasons').appendChild(li);
    }
    await speak(res.text);
  }

  async function showDone(res, my) {
    await saveNote(res.note);
    if (my !== session) return;
    show('done');
    $('doneText').textContent = res.text;
    $('summary').innerHTML = summaryHTML(res.note);
    await speak(res.text);
  }

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  function summaryHTML(n) {
    const row = (k, v) => `<dt>${k}</dt><dd>${esc(v || '-')}</dd>`;
    const desc = n.descriptors.map((d) => `${d.term} = ${d.meaning}`).join(', ');
    return (
      '<dl>' +
      row('Complaint', n.chief_complaint_original) +
      row('Duration', n.duration_original) +
      row('Descriptors', desc) +
      row('Symptoms', n.associated_symptoms.join(', ')) +
      row('Denied', n.pertinent_negatives.join(', ')) +
      row('Conditions', n.known_conditions.patient_reported_text) +
      row('Allergies', n.allergies) +
      '</dl>'
    );
  }

  function reset() {
    session++;
    stopListening();
    if (TTS) speechSynthesis.cancel();
    intake = null;
    $('token').value = '';
    $('consent').checked = false;
    $('startBtn').disabled = true;
    show('start');
  }

  // ---------- wiring ----------
  $('startBtn').onclick = startSession;
  $('mic').onclick = () => {
    if (!intake || intake.finished) return;
    if (TTS) speechSynthesis.cancel();
    if (rec) { stopListening(); $('status').textContent = L().ui.mic; return; }
    micBlocked = false;
    listen();
  };
  $('yesBtn').onclick = () => submit(L().yes[0]);
  $('noBtn').onclick = () => submit(L().no[0]);
  $('typeForm').onsubmit = (e) => {
    e.preventDefault();
    const v = $('typeInput').value.trim();
    if (v) { if (TTS) speechSynthesis.cancel(); submit(v); }
  };
  $('repeatBtn').onclick = () => {
    if (!intake || intake.finished) return;
    stopListening();
    runAsk(intake.view());
  };
  $('stopBtn').onclick = reset;
  $('newBtn').onclick = reset;
  $('urgentNew').onclick = reset;
  if (TTS) speechSynthesis.onvoiceschanged = () => {};

  boot();
})();
