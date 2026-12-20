# 08. Free Technology Stack: har masle ka free hal

## Current status (2026-12-20 re-check)

- This is a recommendation doc, not current implementation.
- Still valid as options list, but verify licenses/model availability before adopting.
- Current code still uses existing stack (Groq/Edge TTS/SAPI/browser STT fallbacks/CDP/custom tools), not the proposed Piper/openWakeWord/Silero/Playwright/LiteLLM/MCP stack.


Ye table "kya badlein aur kis se" ka jawab hai. **License aur naam apne aap verify karna** (kuch projects tezi se badalte hain; main ne in ka install/test nahi kiya, sirf design ke liye suggest kiye hain).

| Masla | Abhi | Free replacement | Note / caveat |
|---|---|---|---|
| Wake word | Chrome transcript + regex | **openWakeWord** ("hey jarvis" pretrained mojood) | Code Apache-2.0. Pretrained models ka license alag (non-commercial ho sakta hai): personal use theek, product ke liye padho |
| Speech start/end | Fixed RMS energy gate | **Silero VAD** (MIT), `@ricky0123/vad-web` ya Python `silero-vad` | Adaptive, neural |
| STT | Chrome Web Speech + Groq + Whisper-tiny | **faster-whisper** (MIT, local) + **Groq whisper-large-v3-turbo** (free tier, pehle se hai) | Urdu/Roman Urdu apni awaaz par test karo. `small`+ lo, `tiny` nahi |
| TTS (English) | edge-tts, SAPI | **Piper** ya **Kokoro** (offline), edge-tts secondary | Piper ke maintained forks ke license alag, check |
| TTS (Urdu) | `ur-IN-SalmanNeural` | edge-tts **`ur-PK-AsadNeural` / `ur-PK-UzmaNeural`** | `edge-tts --list-voices` se confirm. Offline free Urdu TTS limited hai (Meta MMS-TTS Urdu ek option, non-commercial), is liye edge-tts abhi practical |
| Echo/barge-in | Text bag-of-words | Browser `echoCancellation` + VAD-on-playback | `02_VOICE` F |
| Audio capture | ScriptProcessor | **AudioWorklet** | Alag thread |
| LLM providers | 15 hand-written | **LiteLLM** (MIT) Router: fallbacks, retries, cooldown | `04_BRAIN` B2 |
| LLM (local, optional) | ollama entry | **Ollama** + Qwen/Llama family | Sirf agar RAM/GPU ho. Pehle specs batao |
| Tool calling | 33 tools hamesha | **Tool routing** + **MCP** servers | `05_TOOLS` T6 |
| Browser control | Raw CDP 450 lines | **Playwright** (Apache-2.0) / `@playwright/mcp` | Accessibility snapshot, element refs |
| Browser agent (high-level) | - | `browser-use` (open source) | Agar poora task ek call mein dena ho |
| Desktop control | PowerShell har call | **pywinauto**, `uiautomation`, `pyautogui` | In-process, tez |
| Screen vision | Screenshot disk par | Vision model (Gemini free tier waghera) + **RapidOCR/Tesseract** | Text-only model ko OCR text do |
| Web search | DDG HTML regex x2 | **`ddgs`** package, ya self-hosted **SearXNG** | Ek hi `search()` |
| Page text | 1,400 chars, JS nahi | **trafilatura** + Playwright render | |
| Fact check | Prompt ki hidayat | 3+ domains + date + JSON verdict schema (code mein) | `05_TOOLS` T2 |
| Face recognition | OpenCV YuNet+SFace | Wahi rakho (Apache-2.0) | Threshold apne data se naapo |
| Liveness | Nahi | MediaPipe Face Landmarker (blink/head-turn) + **MiniFASNet** anti-spoof | `03_FACE_AUTH` F2 |
| Speaker verify | Nahi | **SpeechBrain ECAPA-TDNN** | Face ke saath, jagah nahi |
| Memory search | Aakhri 25 | **SQLite FTS5** (built-in), ya `fastembed` embeddings | |
| Scheduler | Nahi | **APScheduler** | Reminders fire karne ke liye |
| Safe delete | `rmtree` | **send2trash** | |
| Process kill | `subprocess.run(timeout)` | **psutil** (tree kill) | |
| Coding agent | opencode `--auto` | **opencode** (MIT) + achha model + `AGENTS.md`, ya **Goose**/**Cline**/**Kilo Code**/**Qwen Code** | Coding quality = model. 5 task par test karo |
| Secrets | `.env` | `.env` + OS keyring (`keyring` lib) | Keys rotate karo |
| Serving UI | Vite dev server | `vite build` + aiohttp static | Ek process, ek origin |

## Free tiers ki hakikat
- Free API tiers (Groq, Gemini, OpenRouter `:free`, Cerebras, etc.) mein **rate limits aur daily caps** hote hain, aur catalog badalta rehta hai. Jo model aaj free hai kal paid ya band ho sakta hai.
- Is liye: (1) startup par `/models` check, (2) kam tokens (`04_BRAIN` B1), (3) ek local fallback model agar machine allow kare.
- Jo "free" kehlata hai wo kabhi tumhara data training mein use kar sakta hai. Bohat nijji cheezein (email, bank) free API ko mat do; unhein local model se guzaro ya redact karo.
