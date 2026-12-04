/* VaniSwasth doctor / staff dashboard: live queue of structured patient notes. */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let notes = [];
  let llm = false;

  async function api(path, opts) {
    const r = await fetch(path, opts);
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(body.message || body.error || 'request failed'), { body });
    return body;
  }

  async function refresh() {
    notes = await api('/api/notes');
    render();
  }

  function ago(iso) {
    const m = Math.round((Date.now() - new Date(iso)) / 60000);
    return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : Math.round(m / 60) + ' h ago';
  }

  function row(k, v) {
    return v && String(v).length ? `<dt>${k}</dt><dd>${esc(v)}</dd>` : '';
  }

  function conditionsText(n) {
    const k = n.known_conditions || {};
    const said = k.patient_reported_text;
    if (!said || said === 'None reported') return 'None reported';
    return [(k.detected || []).join(', '), said].filter(Boolean).join(' | ') + ' (patient-reported)';
  }

  function card(n) {
    const desc = (n.descriptors || []).map((d) => `${d.term} = ${d.meaning}`).join(', ');
    const followUps = (n.follow_ups || []).map((f) => `${f.topic}: ${f.detail}`).join('; ');
    const urgent = n.urgent_flag
      ? `<p class="urgent-reasons">URGENT: ${esc((n.urgent_reasons || []).join('; ') || 'red flag')}</p>`
      : '';
    const transcript = (n.transcript || []).map((t) => `<p><b>Q:</b> ${esc(t.q)}<br><b>A:</b> ${esc(t.a)}</p>`).join('');
    return `
    <article class="note ${n.urgent_flag ? 'is-urgent' : ''} ${n.status === 'reviewed' ? 'is-reviewed' : ''}" data-id="${n.id}">
      <div class="note-head">
        <span class="token">${esc(n.token_id)}</span>
        <span class="chip">${esc(n.patient_language)}</span>
        ${n.urgent_flag ? '<span class="chip red">URGENT</span>' : ''}
        ${n.status === 'reviewed' ? '<span class="chip">Reviewed</span>' : ''}
        <span class="when">${ago(n.created_at)}</span>
      </div>
      ${urgent}
      <p class="quote" lang="${esc(n.language_code)}">${esc(n.chief_complaint_original || 'No complaint recorded')}</p>
      <dl class="grid">
        ${row('Duration (patient words)', n.duration_original)}
        ${row('Descriptors', desc)}
        ${row('Associated symptoms', (n.associated_symptoms || []).join(', '))}
        ${row('Pertinent negatives', (n.pertinent_negatives || []).join(', '))}
        ${row('Known conditions', conditionsText(n))}
        ${row('Allergies', n.allergies)}
        ${row('Follow-up details', followUps)}
        ${row('Unclear / unconfirmed', (n.unclear_items || []).join('; '))}
      </dl>
      ${n.english_summary ? `<div class="ai"><b>English summary (AI)</b>\n${esc(n.english_summary)}</div>` : ''}
      <details class="tr"><summary>Full transcript</summary>${transcript}</details>
      <div class="note-actions">
        ${n.status === 'waiting' ? '<button class="primary" data-act="review">Mark reviewed</button>' : ''}
        <button class="secondary" data-act="summary">${llm ? 'AI English summary' : 'AI English summary (key not set)'}</button>
        <button class="secondary" data-act="delete">Delete data</button>
      </div>
      <div class="msg" hidden></div>
    </article>`;
  }

  function render() {
    const showReviewed = $('showReviewed').checked;
    const visible = notes.filter((n) => showReviewed || n.status === 'waiting');
    $('list').innerHTML = visible.map(card).join('');
    $('empty').hidden = visible.length > 0;
    $('nWaiting').textContent = notes.filter((n) => n.status === 'waiting').length;
    $('nUrgent').textContent = notes.filter((n) => n.status === 'waiting' && n.urgent_flag).length;
  }

  function beep() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const o = ctx.createOscillator();
      o.frequency.value = 880;
      o.connect(ctx.destination);
      o.start();
      o.stop(ctx.currentTime + 0.4);
    } catch (_) {}
  }

  function flashAlert(n) {
    const el = $('alert');
    el.textContent = `URGENT: token ${n.token_id} – ${(n.urgent_reasons || []).join('; ')}`;
    el.hidden = false;
    beep();
    setTimeout(() => (el.hidden = true), 20000);
  }

  $('list').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const art = btn.closest('.note');
    const id = art.dataset.id;
    const msg = art.querySelector('.msg');
    msg.hidden = true;
    try {
      if (btn.dataset.act === 'review') await api(`/api/notes/${id}/review`, { method: 'POST' });
      if (btn.dataset.act === 'delete') {
        if (!confirm('Delete this patient note permanently?')) return;
        await api(`/api/notes/${id}`, { method: 'DELETE' });
      }
      if (btn.dataset.act === 'summary') {
        btn.disabled = true;
        btn.textContent = 'Working…';
        await api(`/api/notes/${id}/summary`, { method: 'POST' });
      }
      await refresh();
    } catch (err) {
      msg.textContent = err.message;
      msg.hidden = false;
      btn.disabled = false;
      if (btn.dataset.act === 'summary') btn.textContent = llm ? 'AI English summary' : 'AI English summary (key not set)';
    }
  });

  $('showReviewed').onchange = render;
  $('seed').onclick = async () => {
    await api('/api/demo/seed', { method: 'POST' });
    refresh();
  };

  function connect() {
    const es = new EventSource('/api/events');
    es.onopen = () => $('live').classList.remove('off');
    es.onerror = () => $('live').classList.add('off');
    es.addEventListener('note', (e) => {
      const n = JSON.parse(e.data);
      if (n.urgent_flag) flashAlert(n);
      refresh();
    });
    es.addEventListener('update', refresh);
    es.addEventListener('delete', refresh);
  }

  (async function boot() {
    try {
      const cfg = await api('/api/config');
      llm = cfg.llm;
      $('llmStatus').textContent = cfg.llm ? '' : cfg.llmMessage;
    } catch (_) {}
    await refresh();
    connect();
    setInterval(render, 60000); // keep "x min ago" fresh
  })();
})();
