# JARVIS Local

A voice-controlled desktop assistant that runs on this machine. The interface is a React + Three.js holographic HUD; its Python backend provides the WebSocket bridge, assistant tools, speech output and persistent SQLite task memory.

## Start

From `D:\jarvis-agent`:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\start-jarvis.ps1
```

Install the Python backend dependencies once, then start the launcher:

```powershell
& "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe" -m pip install -r .\backend\requirements.txt
powershell -NoProfile -ExecutionPolicy Bypass -File .\start-jarvis.ps1
```

The UI opens at `http://localhost:5173`; the launcher starts the Python backend and Chrome:

- **Wake:** `hello jarvis`, `wake up jarvis`, `suno jarvis`, `جارویس`
- **Talk:** English, Urdu or Roman Urdu — say it naturally
- **Sleep:** `sleep jarvis`, `so jao jarvis`, `اللہ حافظ`
- **Switch recognition language:** `urdu mode` / `english mode`

If Chrome's Web Speech service produces no transcripts *while the mic hears speech*, the voice loop switches after 10 seconds to local Whisper Tiny (in-browser, no cloud speech service). The model is imported only then — the first such run downloads ~40 MB; later runs are cached. Live state is in `http://localhost:8787/health` under `client` (transcripts are redacted).

Audio output is rendered by the backend with a free Microsoft neural voice, then played in the UI. Windows SAPI (`..\backend\bridge\sapi-tts.ps1`, WAV) is the offline fallback; Chrome's `speechSynthesis` is a last resort. `client.tts.started` in `/health` confirms sound actually began.

## API keys

Provider keys are read from the ignored local file `..\backend\.env`. The existing configured keys were copied there; `D:\jarvis-agent\keys.ps1` is retained as a backup and is no longer loaded by the launcher. Add or update a key without displaying it:

```powershell
D:\jarvis-agent\ADD_KEY.cmd
```

Supported providers include `gemini`, `sensenova`, `groq`, `zai`, `openrouter`, `cloudflare`, `sambanova`, `novita`, `mistral`, `cohere`, `siliconflow`, `cerebras`, `hf`, `ollama`, `lmstudio` and a custom OpenAI-compatible endpoint. The backend uses the configured provider and fails over to other configured keys. `.env` is excluded from Git; never share or commit it.

## Task memory

JARVIS stores active tasks in `D:\jarvis-agent\db\assistant-memory.sqlite3`; the database is local and survives restarts. Say **“remember to …”** or **“add this to my task list”** to save a task, and ask JARVIS to list your tasks to recall them. A task is permanently deleted only when you explicitly say it is done and identify it by title or ID; “done” alone is ambiguous. Completed tasks are not archived and cannot be recovered.

## Voice and machine control

- Speech is rendered by a **free Microsoft neural voice**: `en-GB-RyanNeural` for English and `ur-IN-SalmanNeural` for Urdu (male). Any Urdu input — spoken Urdu, Urdu script, or Roman Urdu like "kaise ho" — is answered in **proper Urdu script** so the Urdu voice reads it naturally instead of spelling Roman letters. It is a close, unlicensed-free approximation of the calm British JARVIS character, not the film's actual actor voice. Windows SAPI is the automatic offline fallback. Install once with `python -m pip install edge-tts`.
- Replies are kept fast: parallel TTS rendering (up to 3 clips), a byte-bounded in-memory audio cache for repeated phrases, a brisk `+5%` speaking rate, a dedicated `clock` tool (no shell round trip for time), and no wasted provider failover. YouTube search falls back to opening the search page in 12s instead of hanging. Approvals time out after 25s instead of 90s.
- The launcher starts Chrome with the Chrome DevTools Protocol on `127.0.0.1:9222`. The Python backend drives tabs, clicks, typing, scrolling and screenshots through CDP — no Playwright or browser download.
- OS tools exposed to the LLM: `open_app` (Excel, Word, browser, any executable), `files` (list/read/write/copy/move/delete/mkdir/exists on every drive), `browser` (tabs/navigate/click/type/press/scroll/text/screenshot), `desktop` (click/type/hotkey/find_click by name/screenshot), plus `run_command`, `web_search`, `youtube_search`, `youtube_control` and `display`.
- Full drive access is enabled. Anything touching Windows/system files (`C:\Windows`, Program Files, ProgramData) or destructive (delete, kill process, format) pauses for an on-screen **Approve / Deny**; there is no silent bypass.

## Layout

- `frontend/` — holographic UI, microphone loop, speech synthesis, bridge client
- `../backend/bridge/python_server.py` — provider chain, tools, WebSocket protocol, `/health`, `/tts`
- `../backend/bridge/task_memory.py` — local SQLite task memory
- `../backend/bridge/free-server.mjs` — legacy Node backend, not started by the launcher
- `../backend/bridge/sapi-tts.ps1` — local Windows voice to WAV
- `src/lib/bridgeTts.ts` — browser client for `/tts`
- `../backend/.env` — private provider keys and backend configuration (ignored by Git)
- `../keys.ps1` — retained local backup; not loaded by the launcher
- `../start-jarvis.ps1` — launcher
- `../db/assistant-memory.sqlite3` — persistent task database
- `../db/workspace-data` — default cwd and browser profile; the agent can reach all drives, with approval for Windows/system files and destructive actions

## Build

```powershell
cd frontend
npm install
npm run build
```
