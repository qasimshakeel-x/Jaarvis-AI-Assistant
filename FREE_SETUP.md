# JARVIS — Python backend and provider setup

The assistant backend is `backend\bridge\python_server.py`. It keeps the
existing holographic UI protocol, calls OpenAI-compatible providers, and stores
active tasks in a local SQLite database. The UI remains on
`http://localhost:5173`; backend health is at `http://localhost:8787/health`.

## Python setup

The launcher prefers Python 3.12. Install the backend requirements once:

```powershell
& "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe" -m pip install -r D:\jarvis-agent\backend\requirements.txt
```

Then start JARVIS:

```powershell
D:\jarvis-agent\start-jarvis.ps1
```

## API keys

Keys are loaded from `D:\jarvis-agent\backend\.env`. This file is ignored by
Git. Existing configured keys were copied from `D:\jarvis-agent\keys.ps1`;
that file remains as a local backup and the launcher no longer loads it.

Add a key without displaying it:

```powershell
D:\jarvis-agent\ADD_KEY.cmd
```

Supported providers include Gemini, SenseNova, Groq, Z.ai, OpenRouter,
Cloudflare, SambaNova, Novita, Mistral, Cohere, SiliconFlow, Cerebras,
Hugging Face, Ollama, LM Studio, and custom OpenAI-compatible endpoints.
Choose the primary provider with `JARVIS_LLM_PROVIDER` in `.env`; configured
keys are used for provider failover. Cloudflare also needs
`JARVIS_CLOUDFLARE_ACCOUNT_ID`; custom endpoints use
`JARVIS_LLM_BASE_URL` and `JARVIS_LLM_MODEL`.

## Task memory

Tasks are stored locally in
`D:\jarvis-agent\db\assistant-memory.sqlite3` and survive
restarts. Tell JARVIS “remember to …” or “add this to my task list” to save a
task. Ask it to list tasks when you need them. JARVIS permanently deletes a
task only after you explicitly say it is done and identify it by title or ID;
“done” alone is ambiguous. Completed tasks are not archived.

## Voice

- **Wake:** `hello jarvis`, `wake up jarvis`, `suno jarvis`, `جارویس`
- **Talk:** English, Urdu or Roman Urdu
- **Sleep:** `sleep jarvis`, `so jao jarvis`, `اللہ حافظ`
- **Recognition language:** `urdu mode` / `english mode`

Chrome's Web Speech recognition falls back to local Whisper Tiny if it detects
speech but receives no transcripts. The first fallback downloads the model;
later runs use the local cache. Voice diagnostics are available from `/health`
with transcripts redacted.
