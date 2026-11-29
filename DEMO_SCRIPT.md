# VaniSwasth: 3-minute demo video script

**Target length: 2:45 (limit is 3:00).** Record the screen in Chrome with the system audio on, so the judges can hear the assistant speak. Use two browser windows side by side: kiosk on the left (`http://localhost:3000`), doctor dashboard on the right (`/doctor.html`).

**Before recording**
- `docker compose up --build`, open both pages, click **Load demo patients** once, then delete the 3 demo cards (so the queue starts empty and your live patient is the star), or leave them in for a fuller dashboard.
- Allow the microphone. Do one silent dry run so the browser has loaded its voices.
- Zoom the browser to about 110% so text is readable in the video.

---

## 0:00 – 0:20 | The problem (voiceover over the kiosk start screen)

> "In a busy government clinic, a patient who is sick, tired and anxious is handed a form in English, or asked to type. They leave out details, the doctor spends the first minutes of a short consultation rebuilding the history, and the queue gets longer. VaniSwasth fixes that before the patient reaches the doctor: the patient just speaks, in their own language."

*On screen:* the start page. Click **हिन्दी**, tick the consent box (mention: "explicit consent first"), type token **142**, press **शुरू करें**.

## 0:20 – 1:10 | Live voice intake in Hindi

The assistant speaks the greeting and the first question out loud.

*Say into the mic:*
> "Meri chhati mein do din se halka dard hai aur raat ko khansi aati hai."

*Voiceover while it processes:* "No forms, no typing. It already understood chest discomfort and cough, so it will not ask about cough again."

The assistant asks since when → say **"do din se"**.
It asks the chest check ("sweating, trouble breathing, or pain to the arm or jaw?") → say **"nahi"**.

*Voiceover:* "Because chest pain was mentioned, it adds a safety question first. Then one plain question at a time."

Answer the next few with **"nahi"** (fever, breathlessness, dizziness, vomiting). Medicines question → say **"BP ki dawa leta hoon"**. Allergy → **"nahi"**.

## 1:10 – 1:30 | Read-back and confirmation

The assistant reads the summary back in Hindi and asks **"क्या यह सही है?"** → press **हाँ, सही है** (or say "haan").

*Voiceover:* "It confirms what it heard before saving, so mistakes are caught by the patient, not the doctor."

*On screen:* the "your note is attached to your token" screen.

## 1:30 – 2:05 | The doctor's view

Switch to the dashboard. The note for token 142 is already there (live, no refresh).

Point at: the **patient's own words** in Hindi, **Chest pain, Cough** as mapped symptoms, **halka = mild** (regional descriptor translated literally), **pertinent negatives**, and **Hypertension (patient-reported)**.

> "The doctor reads a structured note in seconds and keeps the patient's original words, so nothing is lost in translation."

## 2:05 – 2:30 | Safety: red flag, no AI in the loop

On the kiosk press **New patient**, start again, and say: **"वो बेहोश हो गए हैं"**

The kiosk turns red, speaks the instruction to call staff or 108/112, and the dashboard shows a red **URGENT** banner with a beep.

> "Red flags (fainting, seizures, stroke signs, heavy bleeding, snakebite, self-harm, chest pain with breathlessness) are caught by deterministic rules in every language at once. No AI is involved, so it works offline and the server double-checks every note."

## 2:30 – 2:45 | Close

Show the language buttons (Hindi, Kannada, Tamil, English) briefly.

> "VaniSwasth runs with one Docker command and needs no API keys. Languages are just data files, so adding Marathi, Telugu or Bengali is configuration. Voice first, because the people who need it most should not have to read or type when they feel worst. Thank you."

---

## Fallback if the microphone misbehaves while recording
Open **Type instead** and type the same sentences. The flow is identical. Say in the voiceover that voice and typing both work.

## Upload checklist
- Visibility: **Public** or **Unlisted**; length under 3:00.
- Title: `VaniSwasth: voice-first pre-visit symptom intake (demo)`.
- Paste the GitHub link in the description.
