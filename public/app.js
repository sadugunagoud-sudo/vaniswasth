/* VaniSwasth patient kiosk: continuous voice in, chunked voice out, live Gemini AI healthcare conversation. */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const TTS = 'speechSynthesis' in window;
  const HAS_RECORDER = Boolean(
    navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder
  );

  let DATA = null;
  let langCode = 'hi';
  let liveAi = false;
  let aiProvider = '';
  let intake = null; // offline fallback engine (VS.Intake)
  let session = 0; // bumped on stop/restart so stale async callbacks do nothing
  let speakId = 0; // bumped on barge-in or new TTS call
  let micBlocked = false;
  let isProcessing = false;

  // Live AI state
  let chatHistory = [];
  let noteState = null;
  let lastAssistantText = '';
  let lastSpeakText = '';
  let readyForConfirmation = false;
  let currentSuggestedReplies = [];

  // Continuous Web Speech state
  let listenState = null;

  // Direct AI audio recording state
  let recorder = null;
  let recStream = null;
  let recChunks = [];
  let recTimer = null;
  let recStartedAt = 0;

  const L = () => DATA[langCode];
  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const show = (id) => {
    for (const s of ['start', 'talk', 'urgent', 'done']) $('screen-' + s).hidden = s !== id;
    window.scrollTo(0, 0);
  };

  // ---------- boot ----------
  async function boot() {
    DATA = await (await fetch('/api/languages')).json();
    renderLangs();
    applyUI();
    $('startBtn').disabled = !$('consent').checked;
    try {
      const cfg = await (await fetch('/api/config')).json();
      liveAi = Boolean(cfg.liveAi);
      aiProvider = cfg.provider || '';
      $('llmStatus').textContent = cfg.llmMessage || '';
    } catch (_) {
      liveAi = false;
      aiProvider = '';
    }
    updateSupportHint();
    if (TTS) {
      speechSynthesis.getVoices();
      speechSynthesis.onvoiceschanged = () => speechSynthesis.getVoices();
    }
    flushPending();
  }

  function updateSupportHint() {
    if (SR && HAS_RECORDER && liveAi) {
      $('support').textContent =
        'Tip: allow the microphone. Speak naturally without rushing — or use "Record voice clip" / typing anytime.';
    } else if (SR) {
      $('support').textContent = 'Tip: allow the microphone when asked. You can also type any answer.';
    } else if (HAS_RECORDER && liveAi) {
      $('support').textContent = 'Tap the microphone to record a voice clip for AI, or type your answers.';
    } else {
      $('support').textContent =
        'This browser has no speech recognition (use Chrome or Edge for voice). You can still type your answers.';
    }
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
    $('sendBtn').textContent = ui.send;
    $('repeatBtn').textContent = ui.repeat;
    $('stopBtn').textContent = ui.stop;
    $('sendVoiceBtn').textContent = ui.sendVoice || 'Send speech';
    $('recordBtn').textContent = ui.recordAi || 'Record voice clip';
    $('finishBtn').textContent = ui.finishNow || 'Finish & send';
    $('capturedTitle').textContent = ui.captured || 'Captured for doctor';
    $('typeInput').placeholder = ui.typeHint || 'Type your symptoms or health question...';
    $('mic').setAttribute('aria-label', ui.mic);
    $('urgentTitle').textContent = ui.urgentTitle;
    $('doneTitle').textContent = ui.summaryTitle;
  }

  $('consent').onchange = () => ($('startBtn').disabled = !DATA || !$('consent').checked);

  // ---------- speech out (chunked TTS to avoid Chrome 15s cutoff + echo guard) ----------
  function pickVoice(lang) {
    const voices = speechSynthesis.getVoices();
    const want = lang.toLowerCase();
    return (
      voices.find((v) => v.lang.replace('_', '-').toLowerCase() === want) ||
      voices.find((v) => v.lang.toLowerCase().startsWith(want.slice(0, 2)))
    );
  }

  function chunkSpeech(text) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return [];
    const rawParts = clean.split(/(?<=[।.?!])\s+/);
    const chunks = [];
    for (const part of rawParts) {
      if (part.length <= 135) {
        chunks.push(part);
      } else {
        // Further split long sentences at commas/semicolons so Chrome TTS never freezes mid-utterance.
        let buf = '';
        for (const piece of part.split(/(?<=[,;:])\s+/)) {
          if (buf && (buf + ' ' + piece).length > 135) {
            chunks.push(buf);
            buf = piece;
          } else {
            buf = buf ? buf + ' ' + piece : piece;
          }
        }
        if (buf) chunks.push(buf);
      }
    }
    return chunks;
  }

  function cancelSpeech() {
    speakId++;
    if (TTS) {
      try { speechSynthesis.cancel(); } catch (_) {}
    }
  }

  function speakChunk(chunk, lang, mySession, mySpeak) {
    return new Promise((resolve) => {
      if (!TTS || mySession !== session || mySpeak !== speakId) return resolve();
      const u = new SpeechSynthesisUtterance(chunk);
      u.lang = lang;
      const v = pickVoice(lang);
      if (v) u.voice = v;
      u.rate = 0.96;
      let done = false;
      const fin = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(fin, Math.max(3800, chunk.length * 145));
      u.onend = fin;
      u.onerror = fin;
      speechSynthesis.speak(u);
    });
  }

  async function speak(text) {
    const clean = String(text || '').trim();
    if (!TTS || !clean) return;
    stopListening();
    const mySession = session;
    const mySpeak = ++speakId;
    try { speechSynthesis.cancel(); } catch (_) {}
    await new Promise((r) => setTimeout(r, 60));
    if (mySession !== session || mySpeak !== speakId) return;

    $('status').textContent = L().ui.speaking || 'Speaking…';
    const chunks = chunkSpeech(clean);
    for (const c of chunks) {
      if (mySession !== session || mySpeak !== speakId) break;
      await speakChunk(c, L().speech, mySession, mySpeak);
    }
  }

  // ---------- speech in: continuous Web Speech with silence debounce & auto-restart ----------
  function joinSpeech(...parts) {
    let out = '';
    for (const p of parts) {
      const s = String(p || '').trim();
      if (!s) continue;
      if (!out) {
        out = s;
      } else if (!out.toLowerCase().endsWith(s.toLowerCase())) {
        out += ' ' + s;
      }
    }
    return out.trim();
  }

  function stopListening() {
    if (!listenState) {
      $('mic').classList.remove('listening');
      $('sendVoiceBtn').hidden = true;
      return;
    }
    listenState.manualStop = true;
    clearTimeout(listenState.silenceTimer);
    clearTimeout(listenState.restartTimer);
    const r = listenState.rec;
    listenState = null;
    if (r) {
      r.onstart = r.onresult = r.onerror = r.onend = null;
      try { r.abort(); } catch (_) {}
    }
    $('mic').classList.remove('listening');
    $('sendVoiceBtn').hidden = true;
  }

  function submitRecognizedVoice() {
    if (!listenState) return;
    const full = joinSpeech(listenState.committed, listenState.instanceFinal, listenState.instanceInterim);
    stopListening();
    if (full) submitText(full);
    else $('status').textContent = L().ui.mic;
  }

  function resetSilenceTimer() {
    if (!listenState) return;
    clearTimeout(listenState.silenceTimer);
    const current = joinSpeech(listenState.committed, listenState.instanceFinal, listenState.instanceInterim);
    if (!current) return;

    // Wait a comfortable 2.2s pause so patients can think/breathe mid-sentence;
    // slightly faster (1.3s) only when clearly answering a Yes/No prompt.
    const looksQuickYn =
      (currentSuggestedReplies.length > 0 && currentSuggestedReplies.length <= 2 || readyForConfirmation) &&
      VS.yesNo(current, L());
    const delay = looksQuickYn ? 1300 : 2200;

    const stateRef = listenState;
    listenState.silenceTimer = setTimeout(() => {
      if (listenState === stateRef) submitRecognizedVoice();
    }, delay);
  }

  function startRecognitionInstance(stateRef) {
    if (!SR || micBlocked || isProcessing || listenState !== stateRef) return;
    const my = session;
    const r = new SR();
    stateRef.rec = r;
    stateRef.instanceFinal = '';
    stateRef.instanceInterim = '';
    r.lang = L().speech;
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 3;

    r.onstart = () => {
      if (my !== session || listenState !== stateRef) return;
      $('mic').classList.add('listening');
      $('status').textContent = L().ui.listening;
    };

    r.onresult = (e) => {
      if (my !== session || listenState !== stateRef) return;
      let instFinal = '';
      let instInterim = '';
      // Rebuild from 0..length so Android Chrome continuous mode never duplicates phrases.
      for (let i = 0; i < e.results.length; i++) {
        const res = e.results[i];
        const transcript = (res[0] && res[0].transcript) || '';
        if (res.isFinal) instFinal = joinSpeech(instFinal, transcript);
        else instInterim = joinSpeech(instInterim, transcript);
      }
      stateRef.instanceFinal = instFinal;
      stateRef.instanceInterim = instInterim;
      const combined = joinSpeech(stateRef.committed, instFinal, instInterim);
      if (combined) {
        stateRef.lastSpeechAt = Date.now();
        $('heard').textContent = combined;
        $('sendVoiceBtn').hidden = false;
        resetSilenceTimer();
      }
    };

    r.onerror = (e) => {
      if (my !== session || listenState !== stateRef) return;
      stateRef.lastError = e.error;
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        micBlocked = true;
        stopListening();
        $('status').textContent = L().ui.noMic;
      } else if (e.error === 'network' || e.error === 'audio-capture') {
        if (HAS_RECORDER && liveAi) {
          $('status').textContent = 'Live speech hiccup — tap "Record voice clip" or keep typing.';
        }
      }
    };

    r.onend = () => {
      if (my !== session || listenState !== stateRef || stateRef.manualStop) return;
      stateRef.committed = joinSpeech(
        stateRef.committed,
        stateRef.instanceFinal || stateRef.instanceInterim
      );
      stateRef.instanceFinal = '';
      stateRef.instanceInterim = '';

      const elapsedSinceSpeech = stateRef.lastSpeechAt ? Date.now() - stateRef.lastSpeechAt : 0;
      if (stateRef.committed && elapsedSinceSpeech >= 1750) {
        submitRecognizedVoice();
        return;
      }

      // Chrome sometimes closes SpeechRecognition prematurely during a pause or no-speech;
      // seamlessly restart and keep accumulated speech intact.
      if (!micBlocked && stateRef.restarts < 6 && stateRef.lastError !== 'not-allowed') {
        stateRef.restarts++;
        stateRef.lastError = '';
        stateRef.restartTimer = setTimeout(() => {
          if (my === session && listenState === stateRef && !stateRef.manualStop) {
            startRecognitionInstance(stateRef);
          }
        }, 120);
        return;
      }

      if (stateRef.committed) {
        submitRecognizedVoice();
      } else {
        stopListening();
        $('status').textContent = L().ui.mic;
      }
    };

    try {
      r.start();
    } catch (_) {
      stopListening();
    }
  }

  function listen() {
    if (!SR || micBlocked || isProcessing || recorder || isSessionFinished()) return;
    stopListening();
    listenState = {
      rec: null,
      committed: '',
      instanceFinal: '',
      instanceInterim: '',
      silenceTimer: null,
      restartTimer: null,
      lastSpeechAt: 0,
      restarts: 0,
      lastError: '',
      manualStop: false,
    };
    startRecognitionInstance(listenState);
  }

  // ---------- speech in fallback: direct AI voice recording (MediaRecorder -> Gemini audio) ----------
  function pickRecorderMime() {
    const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/ogg'];
    for (const m of candidates) {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m)) return m;
    }
    return '';
  }

  function cleanupStream() {
    clearInterval(recTimer);
    recTimer = null;
    if (recStream) {
      for (const t of recStream.getTracks()) t.stop();
      recStream = null;
    }
  }

  async function startRecording() {
    if (!HAS_RECORDER || !liveAi || isProcessing || recorder || isSessionFinished()) return;
    cancelSpeech();
    stopListening();
    const my = session;
    try {
      recStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (_) {
      micBlocked = true;
      $('status').textContent = L().ui.noMic;
      return;
    }
    if (my !== session) {
      cleanupStream();
      return;
    }
    const mime = pickRecorderMime();
    recChunks = [];
    recStartedAt = Date.now();
    try {
      recorder = mime ? new MediaRecorder(recStream, { mimeType: mime }) : new MediaRecorder(recStream);
    } catch (_) {
      recorder = new MediaRecorder(recStream);
    }
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) recChunks.push(e.data);
    };
    recorder.onstop = () => {
      const activeRecorder = recorder;
      const blob = new Blob(recChunks, { type: (activeRecorder && activeRecorder.mimeType) || mime || 'audio/webm' });
      const sendNow = Boolean(activeRecorder && activeRecorder._shouldSend);
      const sec = Math.max(1, Math.round((Date.now() - recStartedAt) / 1000));
      recorder = null;
      recChunks = [];
      cleanupStream();
      $('recordBtn').classList.remove('recording');
      $('recordBtn').textContent = L().ui.recordAi || 'Record voice clip';
      $('mic').classList.remove('listening');
      if (my !== session || !sendNow || blob.size < 100) {
        if (!isProcessing) $('status').textContent = L().ui.mic;
        return;
      }
      const reader = new FileReader();
      reader.onloadend = () => {
        if (my !== session) return;
        const dataUrl = String(reader.result || '');
        const b64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
        submitAudio(blob.type || 'audio/webm', b64, sec);
      };
      reader.readAsDataURL(blob);
    };
    recorder._shouldSend = false;
    recorder.start(250);
    $('recordBtn').classList.add('recording');
    $('recordBtn').textContent = L().ui.stopRecord || 'Stop & send';
    if (!SR) $('mic').classList.add('listening');
    const tick = () => {
      const s = Math.floor((Date.now() - recStartedAt) / 1000);
      $('status').textContent = `Recording… 0:${String(s).padStart(2, '0')} — tap "${L().ui.stopRecord || 'Stop & send'}" when done`;
    };
    tick();
    recTimer = setInterval(tick, 500);
  }

  function stopRecording(shouldSend) {
    if (!recorder) {
      cleanupStream();
      return;
    }
    recorder._shouldSend = Boolean(shouldSend);
    try {
      if (recorder.state !== 'inactive') recorder.stop();
      else cleanupStream();
    } catch (_) {
      recorder = null;
      cleanupStream();
    }
  }

  function isSessionFinished() {
    if (liveAi) return !noteState;
    return !intake || intake.finished;
  }

  // ---------- chat rendering ----------
  function appendMessage(role, text, opts = {}) {
    const row = document.createElement('div');
    row.className = `msg-row ${role}${opts.warn ? ' is-warn' : ''}`;
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = text;
    row.appendChild(bubble);
    if (opts.note) {
      const note = document.createElement('div');
      note.className = 'msg-note';
      note.textContent = opts.note;
      row.appendChild(note);
    }
    $('chatLog').appendChild(row);
    $('chatLog').scrollTop = $('chatLog').scrollHeight;
    return row;
  }

  function appendThinking() {
    const row = document.createElement('div');
    row.className = 'msg-row bot';
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.innerHTML = '<div class="thinking-dots" aria-label="Thinking"><span></span><span></span><span></span></div>';
    row.appendChild(bubble);
    $('chatLog').appendChild(row);
    $('chatLog').scrollTop = $('chatLog').scrollHeight;
    return row;
  }

  function renderQuickReplies(replies) {
    currentSuggestedReplies = Array.isArray(replies) ? replies : [];
    const box = $('quickReplies');
    box.innerHTML = '';
    if (!currentSuggestedReplies.length) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    for (const label of currentSuggestedReplies) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'quick-btn';
      btn.textContent = label;
      btn.onclick = () => {
        cancelSpeech();
        stopListening();
        submitText(label);
      };
      box.appendChild(btn);
    }
  }

  function renderCapturedPills(n) {
    const pills = [];
    const add = (label, val) => {
      if (val && val !== 'Not stated' && val !== 'None reported') pills.push([label, val]);
    };
    if (n) {
      add('Complaint', n.chief_complaint_original);
      add('Duration', n.duration_original);
      if (n.associated_symptoms && n.associated_symptoms.length) add('Symptoms', n.associated_symptoms.join(', '));
      if (n.known_conditions && n.known_conditions.patient_reported_text) {
        add('Conditions', n.known_conditions.patient_reported_text);
      }
      if (n.allergies) add('Allergies', n.allergies);
    }
    const box = $('capturedBox');
    const wrap = $('capturedPills');
    wrap.innerHTML = '';
    if (!pills.length) {
      box.hidden = true;
      $('finishBtn').hidden = true;
      return;
    }
    box.hidden = false;
    $('finishBtn').hidden = !liveAi;
    for (const [k, v] of pills) {
      const span = document.createElement('span');
      span.className = 'pill';
      span.innerHTML = `<b>${esc(k)}:</b> ${esc(v)}`;
      wrap.appendChild(span);
    }
  }

  function updateProgress(n) {
    const count = n && Array.isArray(n.transcript) ? n.transcript.length : 0;
    $('bar').style.width = Math.min(95, 10 + count * 12) + '%';
  }

  function setBusy(busy) {
    isProcessing = busy;
    $('mic').disabled = busy;
    $('sendBtn').disabled = busy;
    $('typeInput').disabled = busy;
    $('recordBtn').disabled = busy;
    if (busy) $('status').textContent = L().ui.thinking || 'Thinking…';
  }

  // ---------- conversation flow ----------
  function startSession() {
    session++;
    micBlocked = false;
    isProcessing = false;
    chatHistory = [];
    readyForConfirmation = false;
    $('chatLog').innerHTML = '';
    $('heard').textContent = '';
    $('typeInput').value = '';
    $('recordBtn').hidden = !(HAS_RECORDER && liveAi);
    $('sendVoiceBtn').hidden = true;
    show('talk');

    if (liveAi) {
      const label = aiProvider === 'groq' ? 'Groq' : aiProvider === 'openrouter' ? 'OpenRouter' : 'Gemini';
      $('aiBadge').textContent = `Live AI · ${label}`;
      $('aiBadge').classList.remove('offline');
      noteState = {
        patient_language: L().english,
        language_code: langCode,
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
      intake = null;
      const firstQ = L().questions.main;
      const greet = L().intro + ' ' + firstQ;
      lastAssistantText = firstQ;
      lastSpeakText = greet;
      chatHistory.push({ role: 'assistant', text: greet });
      appendMessage('bot', greet);
      renderQuickReplies([]);
      renderCapturedPills(noteState);
      updateProgress(noteState);
      runAsk(greet);
    } else {
      startOfflineFallback();
    }
  }

  function startOfflineFallback(firstInput, skipGreeting) {
    liveAi = false;
    $('aiBadge').textContent = 'Offline guard mode';
    $('aiBadge').classList.add('offline');
    $('recordBtn').hidden = true;
    $('finishBtn').hidden = true;
    intake = new VS.Intake(DATA, langCode);
    if (!firstInput) {
      const first = intake.start();
      const spoken = skipGreeting ? first.text : L().intro + ' ' + first.text;
      lastAssistantText = first.text;
      lastSpeakText = spoken;
      appendMessage('bot', spoken);
      renderOfflineQuickReplies(first);
      renderCapturedPills(null);
      updateProgress(intake.d);
      runAsk(spoken);
    } else {
      handleOfflineAnswer(firstInput);
    }
  }

  function renderOfflineQuickReplies(view) {
    if (view.kind !== 'yn') {
      renderQuickReplies([]);
      return;
    }
    const isConfirm = view.id === 'confirm';
    renderQuickReplies([
      isConfirm ? L().ui.correct : L().ui.yes,
      isConfirm ? L().ui.change : L().ui.no,
    ]);
  }

  async function runAsk(spokenText) {
    const my = session;
    await speak(spokenText);
    if (my !== session || isProcessing) return;
    $('status').textContent = L().ui.mic;
    // Small 300ms echo-guard before automatically reopening the microphone.
    await new Promise((r) => setTimeout(r, 300));
    if (my !== session || isProcessing || isSessionFinished()) return;
    if (SR && !micBlocked) listen();
  }

  async function submitText(raw) {
    const text = String(raw || '').trim();
    if (!text || isProcessing) return;
    const my = session;
    cancelSpeech();
    stopListening();
    stopRecording(false);
    $('heard').textContent = '';
    $('typeInput').value = '';
    renderQuickReplies([]);

    appendMessage('user', text);

    if (!liveAi) {
      handleOfflineAnswer(text);
      return;
    }

    await sendToGemini({ message: text }, my, null);
  }

  async function submitAudio(mimeType, base64, sec) {
    if (!base64 || isProcessing) return;
    const my = session;
    cancelSpeech();
    stopListening();
    $('heard').textContent = '';
    renderQuickReplies([]);
    const userRow = appendMessage('user', `🎤 Voice clip (${sec}s)…`);
    await sendToGemini({ audio: { mimeType, data: base64 } }, my, userRow);
  }

  async function sendToGemini(payload, my, userRowToUpdate) {
    setBusy(true);
    const thinking = appendThinking();
    try {
      const r = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          language_code: langCode,
          ...payload,
          history: chatHistory,
          note_state: noteState,
          last_question: lastAssistantText,
          ready_for_confirmation: readyForConfirmation,
        }),
      });
      const res = await r.json().catch(() => ({}));
      if (my !== session) return;

      thinking.remove();

      if (res.fallback) {
        setBusy(false);
        if (res.error === 'location_blocked') {
          appendMessage(
            'bot',
            'Note: Gemini AI blocked this server region — switched to built-in healthcare guard mode so you can continue smoothly.',
            { warn: true }
          );
        }
        startOfflineFallback(payload.message || '', res.error === 'location_blocked');
        return;
      }
      if (!r.ok) {
        throw new Error(res.message || res.error || 'AI service error');
      }

      if (userRowToUpdate && res.patient_transcript) {
        userRowToUpdate.querySelector('.bubble').textContent = res.patient_transcript;
      }
      if (res.corrected_interpretation) {
        const lastUserRows = $('chatLog').querySelectorAll('.msg-row.user');
        const targetRow = userRowToUpdate || lastUserRows[lastUserRows.length - 1];
        if (targetRow) {
          const noteEl = document.createElement('div');
          noteEl.className = 'msg-note';
          noteEl.textContent = res.corrected_interpretation;
          targetRow.appendChild(noteEl);
        }
      }

      const patientLoggedText = res.patient_transcript || payload.message || '';
      if (patientLoggedText) chatHistory.push({ role: 'user', text: patientLoggedText });
      chatHistory.push({ role: 'assistant', text: res.reply_to_patient });

      noteState = res.note_state || noteState;
      readyForConfirmation = Boolean(res.ready_for_confirmation);
      lastAssistantText = res.reply_to_patient;
      lastSpeakText = res.speak_text || res.reply_to_patient;

      renderCapturedPills(noteState);
      updateProgress(noteState);
      setBusy(false);

      if (res.is_urgent) {
        await showUrgent(
          {
            text: res.reply_to_patient || L().urgent,
            reasons: (res.urgent_reasons || []).map((reason) => ({ reason })),
            note: noteState,
          },
          my
        );
        return;
      }

      if (res.completed) {
        await showDone({ text: L().ui.done, note: noteState }, my);
        return;
      }

      const warn = res.input_category === 'off_topic' || res.input_category === 'unclear_or_misheard';
      appendMessage('bot', res.reply_to_patient, {
        warn,
        note: res.input_category === 'off_topic' ? 'Healthcare info only — not recorded in medical note' : '',
      });
      renderQuickReplies(res.suggested_replies);
      await runAsk(lastSpeakText);
    } catch (err) {
      if (my !== session) return;
      thinking.remove();
      setBusy(false);
      appendMessage('bot', `Connection error: ${err.message}. Please tap mic or send again.`, { warn: true });
      $('status').textContent = L().ui.mic;
    }
  }

  function handleOfflineAnswer(text) {
    const my = session;
    const res = intake.answer(text);
    if (res.type === 'ask') {
      lastAssistantText = res.text;
      lastSpeakText = res.speak || res.text;
      appendMessage('bot', res.speak || res.text, { warn: Boolean(res.offTopic) });
      renderOfflineQuickReplies(res);
      renderCapturedPills(intake.note());
      updateProgress(intake.d);
      runAsk(lastSpeakText);
      return;
    }
    if (res.type === 'urgent') {
      showUrgent(res, my);
      return;
    }
    if (res.type === 'done') {
      showDone(res, my);
    }
  }

  // ---------- save & final screens ----------
  async function saveNote(note) {
    const body = { token_id: $('token').value.trim(), language_code: langCode, note };
    try {
      const r = await fetch('/api/notes', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!r.ok) throw new Error('save failed');
      return await r.json();
    } catch (_) {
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
    try {
      q = JSON.parse(localStorage.getItem('vs_pending') || '[]');
    } catch (_) {
      return;
    }
    if (!q.length) return;
    const left = [];
    for (const body of q) {
      try {
        const r = await fetch('/api/notes', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!r.ok) left.push(body);
      } catch (_) {
        left.push(body);
      }
    }
    try {
      localStorage.setItem('vs_pending', JSON.stringify(left));
    } catch (_) {}
  }
  window.addEventListener('online', flushPending);

  async function showUrgent(res, my) {
    stopListening();
    stopRecording(false);
    noteState = null;
    if (intake) intake.finished = true;
    await saveNote(res.note);
    if (my !== session) return;
    show('urgent');
    $('urgentText').textContent = res.text;
    $('urgentReasons').innerHTML = '';
    for (const r of res.reasons || []) {
      const li = document.createElement('li');
      li.textContent = typeof r === 'string' ? r : r.reason;
      $('urgentReasons').appendChild(li);
    }
    await speak(res.text);
  }

  async function showDone(res, my) {
    stopListening();
    stopRecording(false);
    const finalNote = res.note;
    noteState = null;
    if (intake) intake.finished = true;
    await saveNote(finalNote);
    if (my !== session) return;
    show('done');
    $('doneText').textContent = res.text;
    $('summary').innerHTML = summaryHTML(finalNote);
    await speak(res.text);
  }

  function summaryHTML(n) {
    const row = (k, v) => `<dt>${k}</dt><dd>${esc(v || '-')}</dd>`;
    const desc = (n.descriptors || []).map((d) => `${d.term} = ${d.meaning}`).join(', ');
    const conds = (n.known_conditions && n.known_conditions.patient_reported_text) || 'None reported';
    const followUps = (n.follow_ups || []).map((f) => `${f.topic}: ${f.detail}`).join('; ');
    return (
      '<dl>' +
      row('Complaint', n.chief_complaint_original || 'Not stated') +
      row('Duration', n.duration_original || 'Not stated') +
      row('Descriptors', desc) +
      row('Symptoms', (n.associated_symptoms || []).join(', ')) +
      row('Denied', (n.pertinent_negatives || []).join(', ')) +
      row('Conditions', conds) +
      row('Allergies', n.allergies || 'None reported') +
      (followUps ? row('Details', followUps) : '') +
      '</dl>'
    );
  }

  function reset() {
    session++;
    cancelSpeech();
    stopListening();
    stopRecording(false);
    isProcessing = false;
    intake = null;
    noteState = null;
    chatHistory = [];
    readyForConfirmation = false;
    $('token').value = '';
    $('consent').checked = false;
    $('startBtn').disabled = true;
    show('start');
  }

  // ---------- wiring ----------
  $('startBtn').onclick = startSession;

  $('mic').onclick = () => {
    if (isSessionFinished() || isProcessing) return;
    cancelSpeech();
    if (!SR && HAS_RECORDER && liveAi) {
      if (recorder) stopRecording(true);
      else startRecording();
      return;
    }
    if (listenState) {
      const spoken = joinSpeech(listenState.committed, listenState.instanceFinal, listenState.instanceInterim);
      if (spoken) submitRecognizedVoice();
      else {
        stopListening();
        $('status').textContent = L().ui.mic;
      }
      return;
    }
    micBlocked = false;
    listen();
  };

  $('sendVoiceBtn').onclick = () => submitRecognizedVoice();

  $('recordBtn').onclick = () => {
    if (isSessionFinished() || isProcessing) return;
    if (recorder) stopRecording(true);
    else startRecording();
  };

  $('typeForm').onsubmit = (e) => {
    e.preventDefault();
    const v = $('typeInput').value.trim();
    if (v) submitText(v);
  };

  $('repeatBtn').onclick = () => {
    if (isSessionFinished() || isProcessing) return;
    stopListening();
    runAsk(lastSpeakText || lastAssistantText);
  };

  $('finishBtn').onclick = () => {
    if (!liveAi || isSessionFinished() || isProcessing) return;
    if (readyForConfirmation) {
      submitText(L().ui.correct || L().yes[0]);
    } else {
      submitText(L().ui.finishPrompt || 'That is all I have, please summarize so I can confirm.');
    }
  };

  $('stopBtn').onclick = reset;
  $('newBtn').onclick = reset;
  $('urgentNew').onclick = reset;

  boot();
})();
