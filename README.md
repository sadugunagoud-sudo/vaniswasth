# VaniSwasth: voice-first pre-visit symptom intake

Patients at busy public clinics in India often cannot describe their symptoms clearly before the doctor calls their number. Forms are in English or formal scripts, full of jargon, and need typing.

**VaniSwasth** lets the patient *speak* in their own language (Hindi, Kannada, Tamil, English in this prototype). A calm voice interview asks a few plain follow-up questions, reads the answer back for confirmation, and attaches a structured note (chief complaint, duration, associated symptoms, negatives, red flags) to the patient's token. The doctor sees it on a live dashboard.

It is **not a doctor**: it never diagnoses, never names a disease, never suggests medicine.

## Run it (one command)

```bash
docker compose up --build
```

Then open **http://localhost:3000** (patient kiosk) and **http://localhost:3000/doctor.html** (doctor dashboard).

- **Live AI mode (recommended):** Set **`GROQ_API_KEY`** (recommended on Render in *any* region including Singapore/Frankfurt — free at `console.groq.com`, supports both live chat and Whisper voice clips) **or** **`GEMINI_API_KEY`** (works locally and on Render **US Oregon / US Ohio / US Virginia** regions; Google AI Studio restricts some non-US cloud server IPs). You can also set both so Gemini automatically fails over to Groq if a server IP is region-blocked.
- **No-key / offline fallback mode:** Even without API keys, the deterministic intake engine, continuous Web Speech voice capture, off-topic word guard, red-flag alerts, and doctor dashboard still run.

Without Docker: `npm install && npm start` (Node 18+), then open http://localhost:3000.

### Browser notes

- Use **Chrome or Edge** for voice input and spoken questions (Web Speech API). Microphone access works on `localhost` and on HTTPS pages.
- If the browser has no speech recognition, or no voice for a language, the app falls back to on-screen text and a "type instead" box, so it is always usable.
- Indian-language TTS voices depend on the device (Android tablets usually have Hindi, Kannada and Tamil; desktop Chrome may only have some).

## Try it in 60 seconds

1. Open the kiosk, pick **हिन्दी**, tick the consent box, press **Start**.
2. Say (or type): *"Meri chhati mein do din se halka dard hai aur raat ko khansi aati hai."*
3. Answer the follow-ups (*"do din se"*, then *nahi* / *haan*).
4. Open the doctor dashboard: the note is there, with the patient's own words, mapped symptoms, and descriptors like `halka = mild`.
5. Try a red flag, e.g. *"वो बेहोश हो गए हैं"* or answer *haan* to the chest-pain check. The kiosk tells the patient to alert staff and call 108/112, and the dashboard shows a red alert with a beep.

Dashboard button **Load demo patients** fills the queue with sample notes.

## How it works

```
Patient (Chrome / tablet)                         Doctor dashboard
  mic ─ Web Speech API (STT, per language)          live queue (SSE)
  speaker ─ speechSynthesis (TTS)                   urgent first, beep on red flag
        │                                                ▲
        ▼                                                │
  Intake engine (public/shared.js)  ── POST /api/notes ──► Express server (server.js)
   - one question at a time                              - re-runs red-flag rules (defence in depth)
   - adaptive follow-ups (skips what was already said)   - input clipping / validation
   - deterministic red-flag rules, all languages         - JSON store, auto-delete after N hours
   - read-back + confirmation                            - optional LLM English summary
```

Design choices:

- **Deterministic safety layer.** Red flags (fainting, seizure, stroke signs, heavy bleeding, poisoning/snakebite, self-harm, severe breathing trouble, chest pain with sweating/breathlessness) are matched by rules in every language at once, so mixed speech is caught. No LLM is involved, so it works offline and cannot be "talked out of" a flag. The server re-checks every saved transcript.
- **Never guesses.** An unclear yes/no is re-asked once, then recorded under "unclear / unconfirmed" instead of being assumed.
- **Patient's words are preserved** next to English labels, with regional descriptors translated literally (`halka` = mild, `जलन` = burning).
- **Pluggable.** STT/TTS use the browser today. The engine is plain JS and the language packs are JSON (`data/languages.json`), so adding Marathi, Telugu or Bengali is a config change, and server-side STT (e.g. Sarvam, Bhashini) can be swapped in.
- **Privacy.** Explicit consent before the interview, minimum data (no Aadhaar/phone required), "Delete data" on every note, automatic deletion after `RETENTION_HOURS` (default 24).
- **Offline-tolerant kiosk.** If the server is unreachable when a note is saved, it is kept in the browser and retried when the connection returns.

## Tests

```bash
npm test
```

19 tests: language-pack completeness, the concept's Hindi example end to end, red flags in all four languages, false-positive guards, escalation rules, unclear-answer handling, the restart flow, and the API (including server-side red-flag re-check, input clipping, and "key not set").

## Project layout

| Path | What it is |
|---|---|
| `server.js` | Express API, SSE live alerts, JSON store, optional LLM summary |
| `public/shared.js` | Intake engine + red-flag rules (runs in browser and Node) |
| `public/app.js`, `index.html`, `style.css` | Patient kiosk (voice-first UI) |
| `public/doctor.*` | Doctor dashboard |
| `data/languages.json` | Language packs: questions, keywords, red flags |
| `test/` | Engine and API tests |

## Limits of this prototype

- Symptom extraction is keyword-based; it maps common terms, it does not understand free-form medical speech. The optional LLM summary fills that gap when a key is set.
- Browser speech recognition quality varies by dialect and noise; production should evaluate server-side Indic STT.
- Not a medical device. Clinical review of the question set and red-flag list is required before any pilot.
- Storage is a JSON file for the prototype; production would use an encrypted database with access control and audit logs.
