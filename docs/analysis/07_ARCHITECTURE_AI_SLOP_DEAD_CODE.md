# 07. Architecture, "AI Slop", Dead Code

## Current status (2026-12-20 re-check)

- `python_server.py` is ~3503 lines now (still monolithic, but smaller than old 3731 claim).
- Legacy `backend/bridge/free-server.mjs` is not present now.
- Launcher uses `$PSScriptRoot` (no hardcoded `D:\jarvis-agent` root) and has no `--use-fake-ui-for-media-stream`.
- `JARVIS_ALLOWED_ORIGIN` is still set by launcher but not referenced by backend code.
- Frontend still contains `hands.ts` / `Blades.tsx` / watchBlades/watchUi/watchCapture paths; `frontend/public/mediapipe/` is missing; backend does not emit blade/capture/ui frames.
- Vite dev server is still the launcher path; static dist serving not implemented.


Tum ne kaha code mein "AI slop" dikhne laga. Ye file bataati hai wo kahan hai, aur kyun hota hai.

---

## A1. Ek bari file ka bojh [VERIFIED by wc ? purana numbers]

| File | Lines | Kya kar rahi hai |
|---|---|---|
| `backend/bridge/python_server.py` | **~3,503 (2026-12-20)** | Providers, prompt, 33 tools, WebSocket, CDP browser, desktop (PowerShell), YouTube, Excel, STT/TTS HTTP, media proxy, health, app setup. Sab ek hi file mein |
| `backend/bridge/free-server.mjs` | ? | **Ab maujood nahi (remove ho chuka)** |
| `frontend/src/lib/voice.ts` | ~1,003 | 3 STT engines ka coordinator |
| `frontend/src/lib/hands.ts` | 953 | Haath ka gesture control |
| `frontend/src/ui/Blades.tsx` | 690 | "Blades" panels |

Jab ek file 3,700 lines ki ho aur AI agent usme patch lagata rahe, har patch ek nayi heuristic jod deta hai, purani ko nahi hatata. Yehi slop ki jaD hai.

**Taqseem (ADVICE):**
```
backend/
  app.py                 # aiohttp setup, routes
  llm/        client.py (LiteLLM), prompts.py, router.py (tool routing)
  tools/      files.py shell.py browser.py desktop.py web.py office.py mail.py dev.py
  safety/     policy.py (allow/deny/approve), taint.py, confirm.py
  voice/      stt.py tts.py wake.py vad.py
  auth/       face.py liveness.py session.py
  memory/     store.py skills.py scheduler.py
  tests/
```
Ek ek tool ek file, har tool ki apni policy (kya poochna hai).

---

## A2. Dead / orphan code [VERIFIED ? purana; kuch hissa fix]

### 1. Purana Node server ? ABHI NAHI HAI
2026-12-20 re-check me `free-server.mjs` maujood nahi. Ye section historical hai.

### 2. Frontend features jin ka backend hai hi nahi (~1,640+ lines)
Python backend `blade`, `capture`, `ui` frames **kabhi nahi bhejta** (grep: ek bhi nahi). Magar frontend inhein sunne ke liye bana hai:
- `bridge.ts`: `watchBlades`, `watchCapture`, `watchUi`
- `Blades.tsx` (690 lines), `hands.ts` (953 lines)

Ye Node server ke zamane ka hissa hai. Python ne use replace kiya magar frontend ka hissa chhoot gaya.
`PROJECT_SKILLS.md` mein likha hai "removal of dead hands.ts / blade capture paths deferred", lekin `App.tsx` abhi bhi `hands` import karta hai, to ye dead bhi nahi, **adha-zinda** hai.

### 3. Gesture control is zip mein chal hi nahi sakta
- `hands.ts` `WASM_BASE = '/mediapipe'` se runtime load karta hai. `frontend/public/mediapipe/` folder **maujood nahi**.
- Comment kehta hai "scripts/start.mjs copy karta hai": wo script bhi nahi (`package.json` mein bhi koi copy script nahi).
- Model `storage.googleapis.com` se download hota hai, jab ke file ka comment kehta hai "nothing leaves the machine".

### 4. Dead config
- `JARVIS_ALLOWED_ORIGIN` launcher mein set hota hai, backend kahin parhta nahi (2026-12-20 bhi yahi status).
- `.env.example`: DB path default `../jarvis-workspace/...`, jab ke asal default `db/assistant-memory.sqlite3`.
- `config.ts` ka comment "Secrets stay in keys.ps1" (ab `.env` hai).

### 5. Docs jo khud ek doosre se takraate hain
- "No silent bypass", "never fails open" (`01`/`03` mein ghalat sabit).
- "`run_command` D: only" vs launcher "all drives".
- Tasks: "permanent delete" vs "Done memory note".
- `PROJECT_SKILLS.md` section 3 "33 tools" kehta hai, section 10 mein 9 naye tools aur jodta hai; ginti aur table dono purane ho gaye.

### 6. Duplicate code
- DuckDuckGo search: do regex implementations (`python_server.web_search`, `research_tools._search`).
- Voice engine selection teen jagah (`voice.ts`, `bridgeStt.ts`, `localStt.ts`), har ek ka apna VAD/RMS threshold aur WAV logic (`SPEECH_START_RMS = 0.01` vs `START_RMS = 0.012`).
- Window-control PowerShell ke 4 copy (`W, W2, W3, W4`).
- 15 providers ka copy-paste dict.

### 7. Mojibake - purana issue, cleanup ho chuka hai
Purane audit me `App.tsx`/`voice.ts`/`vite.config.ts` me kharab characters aur UTF-8 BOM tha. 2026-12-20 par ye files UTF-8 (BOM ke bina) save ki gayi aur frontend build pass hua. Naya code likhte waqt UTF-8/BOM rule follow karo.
`App.tsx` (15 jagah) aur `voice.ts` (26 jagah) ke comments mein `â€”` jaise kharab characters: file kisi waqt cp1252/UTF-8 galat conversion se guzri. Sirf comments mein mile (mere pattern scan mein kisi string literal mein nahi), magar ye ek **warning sign** hai: agar agent ne kabhi Urdu strings wali file bhi aise save ki to Urdu kharab ho jayegi. `.editorconfig` mein `charset = utf-8`, aur PowerShell `Set-Content -Encoding utf8` (BOM ke bina) use karo.

---

## A3. "AI slop" ke asal patterns [CODE-READ]

| Pattern | Misaal | Ilaaj |
|---|---|---|
| Ek bug = ek regex | `local_language` ke 80 lafz, `WAKE` ke 17 spellings, `browser_intent` | LLM + tests |
| Bohat lambay comment jo "kyun" ke bajaye "kahani" sunate hain | `voice.ts`, `bridgeStt.ts`, `tts.ts` ke file-top essays | Chhoti docstring + `docs/DECISIONS.md` |
| Har failure par ek aur fallback layer | 3 STT, 3 TTS, 16 providers | Ek achha primary + 1 fallback, aur health check |
| Docs jo code ke saath update nahi hote | upar A2.5 | Docs ko tests se jodo ya kam likho |
| Defensive code jo asal masle ko chhupata hai | "provider error -> rotate" bina bataye ke kon sa model/naam ghalat | Startup validation, `/health` |
| Heavy HUD (Three.js + postprocessing + MediaPipe) audio ke saath main thread par | `ScriptProcessor` + `Scene.tsx` | HUD ko "lite mode" do, audio worklet |
| Tests wahi check karte hain jo code ne khud likha | 40 tests sab pass, magar security gates ke case nahi | Adversarial tests (`01`, `03`) |

---

## A4. Deployment / launcher [CODE-READ, `$PSScriptRoot` ab OK]

- **Purana issue tha:** hardcoded `D:\jarvis-agent` (`$root`). Current launcher `$PSScriptRoot` use karta hai (2026-12-20 verify).
- **Vite dev server** production ki tarah chal raha hai (`node node_modules/vite/bin/vite.js`). Dev server HMR, source maps, heavy start. Maine `vite build` chalaya: **1.5 s** mein banta hai. Backend se `dist/` serve karo (aiohttp static), ek process kam, boot tez, aur origin ek hi hone se security check aasan (S7).
- Bundle: main JS 1.55 MB, aur **26.9 MB onnxruntime wasm** sirf is local Whisper-tiny fallback ke liye. Naye voice architecture (`02_VOICE`) mein ye browser se nikal jata hai.
- Launcher Chrome ko `Stop-Process -Force` karta hai us ki command line mein `remote-debugging-port=9222` dekh kar. Theek hai, magar un browser tabs ka koi unsaved kaam ja sakta hai.
- Windows-only (PowerShell, SAPI, UIAutomation, `C:\Program Files\Google\Chrome`). Agar kabhi demo/CV ke liye cross-platform chahiye to platform adapter chahiye.

---

## A5. Ye sab theek hai (tareef ki jagah)

- Face model files ka SHA-256 verify, atomic download.
- Confirm dialog: socket-owner binding, timeout auto-deny, queue.
- `verify_tool`: "build pass nahi to pass mat kaho", achha idea.
- Redaction of transcripts in `/health`.
- SQLite parameterised queries.
- Unit tests ka hona (40 tests). Bas sahi cheezein test karni hain.
- `.gitignore` mein `.env`, keys, db, face-models.
- Maine zip mein koi API key literal **nahi paaya** (gsk_, AIza, sk-, hf_, ghp_ patterns scan kiye). Phir bhi purani `keys.ps1` wali keys rotate karo (docs ke mutabiq wo kabhi plaintext thin).
