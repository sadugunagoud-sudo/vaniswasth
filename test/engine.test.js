'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const VS = require('../public/shared.js');

const DATA = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'languages.json'), 'utf8'));

function run(code, answers) {
  const it = new VS.Intake(DATA, code);
  let view = it.start();
  const seen = [view.id];
  for (const a of answers) {
    view = it.answer(a);
    if (view.id) seen.push(view.id);
    if (view.type !== 'ask') break;
  }
  return { it, view, seen };
}

test('language data is complete for every language', () => {
  for (const [code, L] of Object.entries(VS.langsOf(DATA))) {
    for (const id of ['main', 'duration', 'chest_check', 'conditions', 'allergy', ...L.askOrder]) {
      assert.ok(L.questions[id], `${code} missing question ${id}`);
    }
    for (const k of L.askOrder) assert.ok(L.symptoms[k], `${code} missing symptom ${k}`);
    for (const k of Object.keys(DATA.en.symptoms)) assert.ok(L.symptoms[k], `${code} missing symptom entry ${k}`);
    for (const id of Object.keys(L.redFlags)) assert.ok(DATA._redFlagReasons[id], `no reason for flag ${id}`);
    for (const k of ['intro', 'retry', 'offTopic', 'redo', 'urgent', 'none']) assert.ok(L[k], `${code} missing ${k}`);
    assert.ok(L.yes.length && L.no.length);
  }
});

test('Hindi happy path: concept example produces a structured, non-urgent note', () => {
  const { it, view, seen } = run('hi', [
    'Meri chhati mein do din se halka dard hai aur raat ko khansi aati hai.',
    'do din se',
    'nahi', // chest_check
    'nahi', // fever
    'nahi', // breathless
    'nahi', // dizzy
    'nahi', // vomit
    'BP ki dawa leta hoon',
    'nahi', // allergy
    'haan', // confirm
  ]);
  assert.equal(view.type, 'done');
  assert.ok(!seen.includes('cough'), 'cough already volunteered, must not be asked again');
  assert.ok(seen.includes('chest_check'));
  const n = view.note;
  assert.equal(n.urgent_flag, false);
  assert.deepEqual(n.associated_symptoms.sort(), ['Chest pain/discomfort', 'Cough']);
  assert.ok(n.pertinent_negatives.includes('Fever'));
  assert.ok(n.pertinent_negatives.includes('Breathlessness'));
  assert.deepEqual(n.descriptors, [{ term: 'halka', meaning: 'mild' }]);
  assert.deepEqual(n.known_conditions.detected, ['Hypertension']);
  assert.equal(n.allergies, 'None reported');
  assert.ok(it.d.transcript.length >= 9);
});

test('Devanagari speech is understood (nukta / chandrabindu normalised)', () => {
  assert.deepEqual(VS.detectSymptoms('मुझे खाँसी और बुखार है', DATA.hi, DATA.en).sort(), ['cough', 'fever']);
  assert.equal(VS.yesNo('हाँ जी', DATA.hi), 'yes');
  assert.equal(VS.yesNo('नहीं है', DATA.hi), 'no', '"no" must win over "is"');
});

test('immediate red flags interrupt the flow in every language', () => {
  const cases = [
    ['hi', 'वो बेहोश हो गए हैं'],
    ['hi', 'mere pita ko saanp ne kaat liya'],
    ['kn', 'ನನಗೆ ಹಾವು ಕಚ್ಚಿದೆ'],
    ['kn', 'ನನಗೆ ಸಾಯಬೇಕು ಅನ್ನಿಸುತ್ತಿದೆ'],
    ['ta', 'எனக்கு வலிப்பு வந்தது'],
    ['ta', 'மூச்சு விட முடியவில்லை'],
    ['en', 'my father is unconscious'],
    ['en', "I can't breathe"],
  ];
  for (const [code, text] of cases) {
    const { view } = run(code, [text]);
    assert.equal(view.type, 'urgent', `${code}: ${text}`);
    assert.equal(view.note.urgent_flag, true);
    assert.ok(view.reasons.length >= 1);
  }
});

test('red flags are caught across languages (mixed speech)', () => {
  const f = VS.detectRedFlags('doctor sahab, mujhe lagta hai usko mirgi ka daura aaya, he is unconscious', DATA);
  assert.deepEqual(f.map((x) => x.id).sort(), ['faint', 'seizure']);
});

test('no false positives on ordinary words', () => {
  assert.equal(VS.detectRedFlags('there was an outbreak of cough in our village', DATA).length, 0);
  assert.deepEqual(VS.detectConditions('outbreak of cough', DATA.en), [], 'tb must not match outbreak');
  assert.equal(VS.detectRedFlags('ವಿಷಯ ಹೇಳುತ್ತೇನೆ', DATA).length, 0);
});

test('chest pain + sweating/radiating pain escalates to urgent', () => {
  const { view } = run('en', ['I have chest pain since morning', 'since morning', 'yes']);
  assert.equal(view.type, 'urgent');
  assert.equal(view.note.urgent_reasons[0], DATA._redFlagReasons.chest_cardiac);
});

test('chest pain + breathlessness answered later escalates to urgent', () => {
  const { view } = run('en', ['chest ache', 'two days', 'no', 'no', 'no', 'yes']);
  assert.equal(view.type, 'urgent');
});

test('chest pain without cardiac signs does not escalate', () => {
  const { view } = run('en', ['mild chest ache and cough', 'two days', 'no', 'no', 'no', 'no', 'no', 'none', 'no', 'yes']);
  assert.equal(view.type, 'done');
  assert.equal(view.note.urgent_flag, false);
});

test('unclear yes/no is re-asked once, then recorded as unclear (never guessed)', () => {
  const it = new VS.Intake(DATA, 'en');
  it.start();
  it.answer('headache');
  let v = it.answer('three days'); // -> fever
  assert.equal(v.id, 'fever');
  v = it.answer('maybe something');
  assert.equal(v.retry, true);
  assert.equal(v.id, 'fever');
  v = it.answer('hmm');
  assert.equal(v.id, 'cough');
  assert.match(it.d.unclear[0], /fever/i);
});

test('"no, change" restarts once, second refusal finishes with an unconfirmed flag', () => {
  const answers = ['fever', 'two days', 'no', 'no', 'no', 'no', 'none', 'no'];
  const it = new VS.Intake(DATA, 'en');
  it.start();
  let v;
  for (const a of answers) v = it.answer(a);
  assert.equal(v.id, 'confirm');
  v = it.answer('no');
  assert.equal(v.restarted, true);
  assert.equal(v.id, 'main');
  for (const a of ['fever again', 'two days', 'no', 'no', 'no', 'no', 'none', 'no']) v = it.answer(a);
  v = it.answer('no');
  assert.equal(v.type, 'done');
  assert.ok(v.note.unclear_items.some((u) => /did not confirm/i.test(u)));
});

test('read-back is spoken in the patient language', () => {
  const it = new VS.Intake(DATA, 'kn');
  it.start();
  it.answer('ನನಗೆ ಜ್ವರ ಇದೆ');
  it.answer('ಮೂರು ದಿನದಿಂದ');
  assert.match(it.readback(), /ನಿಮ್ಮ ತೊಂದರೆ/);
  assert.match(it.readback(), /ಜ್ವರ/);
});

test('off-topic or unrelated words like "knowledge" are rejected and never recorded as medical data', () => {
  const it = new VS.Intake(DATA, 'en');
  it.start();
  let v = it.answer('knowledge');
  assert.equal(v.id, 'main');
  assert.equal(v.retry, true);
  assert.equal(v.offTopic, true);
  assert.equal(it.d.complaint, '');

  v = it.answer('what is the capital of India');
  assert.equal(v.id, 'main');
  assert.equal(v.offTopic, true);
  assert.equal(it.d.complaint, '');
  assert.equal(it.note().chief_complaint_original, 'Not stated');

  // Once a real health symptom is shared, it proceeds normally.
  v = it.answer('fever and body ache');
  assert.equal(v.id, 'duration');
  assert.equal(it.d.complaint, 'fever and body ache');

  // Unrelated text on duration is also rejected before saving.
  v = it.answer('knowledge');
  assert.equal(v.id, 'duration');
  assert.equal(v.offTopic, true);
  assert.equal(it.d.duration, '');

  v = it.answer('two days');
  assert.ok(v.id !== 'duration');
  assert.equal(it.d.duration, 'two days');
});

test('native-script short durations and negatives are accepted cleanly', () => {
  const it = new VS.Intake(DATA, 'hi');
  it.start();
  let v = it.answer('पेट दर्द है');
  assert.equal(v.id, 'duration');
  v = it.answer('दो दिन');
  assert.ok(v.id !== 'duration');
  assert.equal(it.d.duration, 'दो दिन');
});
