# JARVIS Project — Skills, Tools & Details

Local, free, Windows voice agent. Urdu input → proper Urdu-script reply (Urdu neural voice). English input → English reply (English neural voice). No key value is stored in this document.

## 1. Runtime layout

| Path | Role |
|---|---|
| `start-jarvis.ps1` | Launches bridge + Vite UI + CDP Chrome. Sets safety/voice env vars. |
| `backend/bridge/python_server.py` | Python bridge: WebSocket brain socket, tools, approval gate, TTS, provider chain. |
| `backend/bridge/excel_tool.py` | Python/openpyxl worker for `.xlsx` cell/sheet operations. |
| `backend/bridge/sapi-tts.ps1` | Offline Windows SAPI speech fallback. |
| `frontend/src/` | React HUD, microphone/wake loop, confirmation modal, audio playback. |
| `db/assistant-memory.sqlite3` | Persistent SQLite store for tasks, durable user memories, and recent conversation history. |
| `db/workspace-data/` | Default shell cwd, browser profile, and workspace files. |
| `backend/bridge/free-server.mjs` | Retained legacy Node bridge; the launcher starts the Python backend. |
| `backend/.env` / `add-key.ps1` / `ADD_KEY.cmd` | Private key storage + helper. `keys.ps1` is a git-ignored legacy backup; **rotate existing keys** because they were once plaintext. |

Health check: `http://localhost:8787/health` · UI: `http://localhost:5173`

## 2. Brain / provider chain

- Chain: **groq → sensenova → gemini → local** (final offline brain always answers). Groq is primary because Gemini returned 503 under load. SenseNova uses the international endpoint (`token.sensenova.ai/v1`); its key is region-specific.
- Current model: `openai/gpt-oss-120b`.
- A failed/rate-limited provider rotates automatically; after a **45s cooldown** it returns to the primary.
- Offline brain handles greetings, identity, time/date, app launch, YouTube play/seek, web/YouTube search without any key.
- Tool result truncation (4000 chars) and history cap (40 messages) keep long turns bounded.
- Streaming answers, per-ask ids, cancellation checks, and one final `done` frame per turn.

## 3. Tool reference (33 tools)

| Tool | Action / params | What it does | Example voice command |
|---|---|---|---|
| `clock` | none | Current local date/time. Used instead of a shell command. | *"time kya hai"*, *"what is the time"* |
| `web_search` | `query` | DuckDuckGo search, no key. Read-only/silent. | *"latest AI news search karo"* |
| `open_url` | `url` | Navigates the selected existing Chrome tab through CDP; when no CDP page is available, opens the URL with the Windows default browser. | *"example.com kholo"* |
| `youtube_search` | `query` | Returns titles/channels/video URLs via yt-dlp; falls back to opening the search page if yt-dlp is blocked. Read-only. | *"YouTube pe Pakistan songs search karo"* |
| `youtube_play` | `query`, `start_seconds` | Resolves the top video from YouTube search HTML (CDP/yt-dlp fallback), opens it in Chrome, starts playback, and seeks to the given timestamp. | *"koi song bajao"*, *"90 second se bajao"*, *"1:30 se chlao"* |
| `youtube_control` | `action`: `play`, `pause`, `stop`, `next`, `prev`, `backward`, `forward`, `seek`; `seconds` | Media keys for play/pause/skip; direct CDP seek for ±10s or an absolute position. Verify-and-retry so YouTube player rebuild cannot reset the seek. | *"playback rok do"*, *"10 second aage karo"*, *"video 2:30 se chlao"* |
| `run_command` | `command` | Shell command (ffmpeg, yt-dlp, Python/Pillow, file work) via `exec` with cwd = workspace. Windows/system paths and destructive commands open **Approve/Deny**. `yt-dlp` is called through `execFile` args array (no shell injection). | *"ffmpeg se video convert karo"* |
| `display` | `html` | Shows an HTML panel on the holographic HUD. | *"mujhe panel dikhao"* |
| `open_app` | `name`, `path` | Launches any Windows app by alias or explicit path. Aliases include excel, word, chrome, edge, notepad, calculator, explorer, cmd, powershell, terminal, **vscode / code / vs / vs code**, spotify, teams, zoom, paint, wordpad. | *"VS Code open karo"*, *"Excel kholo"* |
| `files` | `action`: `list`, `read`, `write`, `copy`, `move`, `delete`, `mkdir`, `exists`; `path`, `target`, `content` | Full file handling on every drive; relative paths resolve under `db/workspace-data`. Writes/copies/moves to Windows/system paths need approval; delete always needs approval. | *"folder list karo"*, *"ye file likho"* |
| `excel` | `action`: `new_workbook`, `write`, `read`, `create_sheet`; `path`, `sheet`, `cell`, `value`, `values` (2D array) | `.xlsx` workbooks via `openpyxl` 3.1.5 in `bridge/excel_tool.py`. Writes a single cell or a row/column starting at a cell, creates sheets/workbooks, reads ranges. System paths need approval. | *"test.xlsx bana kar sheet Data bnao"*, *"A1 me Naam likho"*, *"A2 se Ali, Sara, Omar likho"* |
| `disk_migrate` | `action`: `scan`, `move`, `monitor`, `rollback`; `path`, `target` | **Safe C: → D: relocation.** `scan` is read-only and lists safe candidates (pip/npm caches, `.cache`, VS Code extensions, Python, `AppData\Roaming\npm`, VS Code itself) and marks folders already moved as junctions. `move` requires on-screen approval, copies with `robocopy /MOVE` to `D:\jarvis-moved\<name>` and leaves a **directory junction** at the old path so installed tools keep working. `monitor` reads `db\workspace-data\disk-migrate-log.txt`. `rollback` (approval) removes the junction and copies back. Windows/system folders are hard-blocked. | *"C drive ke programming folders scan karo"*, *"pip cache ko D par move karo"*, *"migration progress dikhao"*, *"wapas karo"* |
| `browser` | `action`: `tabs`, `new_tab`, `close_tab`, `navigate`, `search`, `click`, `type`, `press`, `scroll`, `text`, `screenshot`; `url`, `match`, `selector`, `text`, `submit`, `key`, `amount` | Real Chrome control over CDP. Explicit tab matching by unique **title or URL**; otherwise targets the foreground tab or a safely known target, never an arbitrary fallback. Search/type/navigate stay in the selected tab; a new tab is created only on explicit request. `search` with `submit=false` (or a *likho/type* phrase) only fills the search field; plain `search` (*search karo*) also submits it. Closing without a match targets the active browser tab. The JARVIS HUD tab is protected. Typing requires an editable field; ambiguous click matches fail instead of clicking the first one. | *"isi tab ma YouTube search bar mein likho"*, *"youtube search karo"*, *"open a new tab"*, *"YouTube tab band karo"* |
| `desktop` | `action`: `click`, `type`, `hotkey`, `screenshot`, `find_click`; `x`, `y`, `text`, `keys` | Windows desktop control: coordinate click, typing, SendKeys hotkeys, find button by name and click, screen capture. Used when no browser tool fits. | *"screen capture karo"*, *"ye button dabao"* |
| `task_add` | `title`, `notes`, `due_at`, `priority` | Saves a task to local SQLite only when the user explicitly asks JARVIS to remember/add it. | *"yaad rakhna ke report Friday ko bhejni hai"* |
| `task_list` | `query`, `limit` | Lists active remembered tasks; optional query filters the list. | *"mere pending kaam batao"* |
| `task_complete` | `task_id` | Permanently removes a remembered task only after the user explicitly confirms completion and identifies the task. | *"report bhej di, report wala task hata do"* |
| `memory_add` | `content`, `kind` (`fact`, `preference`, `note`, `profile`) | Saves a durable personal fact, preference, profile detail or note in SQLite. Used for lasting facts the user shares (name, city, work, family, likes) or explicitly asks to remember; never for temporary states, secrets or small talk. | *"mera naam Qasim hai"*, *"yaad rakho mujhe dark mode pasand hai"* |
| `memory_list` | `query`, `limit` | Lists or searches saved memories. Used when the user asks what JARVIS remembers or when a saved detail helps answer. | *"mujhe kya yaad hai?"*, *"mere baare mein kya jaante ho"* |
| `memory_delete` | `memory_id` | Permanently deletes one saved memory only after the user explicitly confirms deletion and provides/identifies the exact ID. | *"wo memory delete kar do"* |

## 4. Voice & language skills

| Skill | Detail |
|---|---|
| Wake words | `hello jarvis`, `wake up jarvis`, `suno jarvis`, `جارویس`; sleep: `sleep jarvis`, `so jao jarvis`, `اللہ حافظ`. |
| Language auto-switch | Roman-Urdu markers (`kya`, `hai`, `ho`, `kaise`, `batao`, `kholo`, `karo`, `se`, `pe`, `bajao`, `chalao`, `salam`, `shukriya`, …) or Urdu script → **proper Urdu-script reply**; pure English → English. Browser search/new-tab/close commands in common English and Roman Urdu are handled directly for lower latency. |
| Speech input | Chrome Web Speech (`en-GB`) first. On a browser speech-service network error, or zero transcripts for **10s of real mic speech**, lazy local Whisper Tiny (`@huggingface/transformers`) takes over; first utterance downloads ~40 MB if uncached. Both analyser and Whisper retry a suspended audio context after user interaction, and shared mic stream (`getMic()`) avoids stream-stealing. |
| Guard / barge-in | Wake regex avoids false positives (`jarvis's` removed). In guard mode a substantive utterance interrupts cleanly; `interrupt` carries the ask id so the bridge cancels stale work and tools. |
| Speech output | Free **Edge** neural voice (`edge-tts`), no key: English **en-GB-RyanNeural**, Urdu **ur-IN-SalmanNeural** (male), rate `-4%`, pitch `-10Hz` to sound calm and JARVIS-like. Windows SAPI (`sapi-tts.ps1`) is the offline fallback; Chrome `speechSynthesis` last resort. Audio cache with 24 MB byte budget, 3 parallel workers. |
| Sound effects | Web Audio cues, synthesized locally; cold-start cues queue and replay once audio is running. Blob URLs and media source nodes are revoked on cancel. |

## 5. Safety, security and UI

- **Approval modal**: per-socket ownership, 25s timeout → auto-deny, queued multiple asks, no other WebSocket client can approve.
- Windows/system paths (`C:\Windows`, Program Files, ProgramData) and destructive commands require on-screen approval. Delete always requires approval.
- `/tts` is localhost-origin only with 30 req/min per IP (foreign origin → **403**). WebSocket upgrade enforces localhost origin.
- `/health` diagnostics redact transcripts (`lastText`, `heard`, `holding`) on both client and bridge.
- CDP Chrome launched with exact `--remote-allow-origins=http://localhost:5173`; launcher stops only JARVIS's own CDP Chrome, never all Chrome.
- Index CSS has no remote font import; no IP leak to Google Fonts.
- Frontend: reconnect-forever backoff + jitter, strict ask-id filtering, render error boundary with reload, 60fps level isolated in a leaf component, capped panel/transcript state, and WebGL DPR capped at 1.25 with MSAA off to limit fill-rate load.
- Build: `npm run build` passes; Whisper is a lazy chunk (initial JS ~1.54 MB vs 2.08 MB before).

## 6. Verified behaviour

Run frontend npm commands from `frontend/`; there is no `npm run bridge` script. The Python bridge and the Vite UI are launched together by the root `start-jarvis.ps1`.

| Check | Result |
|---|---|
| Backend `unittest` suite + frontend `npm run build` | ✅ |
| `health` | `provider=groq model=openai/gpt-oss-120b offline=False` |
| Bad-origin `/tts` | 403 ✅ |
| `time kya hai` → Urdu | `وقت: ہفتہ، ۲۸ نومبر ۲۰۲۶، صبح …` ✅ |
| `what is the time` → English | English answer ✅ |
| `youtube pe koi song 5 second se bajao` | player `t=5s` ✅ |
| `10 second aage karo` | player `t=15s` ✅ |
| Tab list / new tab / close tab | ✅ (HUD tab protected) |
| Excel new workbook / sheet / cell / column write / range read | ✅ |
| `VS Code open karo` | `vs`, `vs code` → `code.cmd` ✅ |
| `C drive ke programming folders scan karo` | safe candidates, read-only, 176ms ✅ |
| `disk migration ka progress dikhao` | `disk_migrate` → log/status ✅ |
| `web archive kholo` | online → `open_url`, offline → alias → `https://web.archive.org/`; visible CDP Chrome tab, Urdu reply ✅ |
| C: → D: move (2026-11-28) | 4 junctions verified, 2 deferred (locked agent binaries), Python still works from old path ✅ |

## 7. Disk migration — actual state

`migrate-c-to-d.ps1` ran with `robocopy /MOVE`; every completed folder keeps a **junction** at the old C: path, so installed tools keep working. Progress log: `db\workspace-data\disk-migrate-log.txt`.

| Source (C:) | Destination (D:) | Status |
|---|---|---|
| `AppData\Local\pip\Cache` | `D:\jarvis-moved\pip-cache` (463 MB) | ✅ junction |
| `AppData\Local\npm-cache` | `D:\jarvis-moved\npm-cache` (1484 MB) | ✅ junction |
| `.vscode\extensions` | `D:\jarvis-moved\vscode-extensions` (568 MB) | ✅ junction |
| `AppData\Local\Programs\Python` | `D:\jarvis-moved\python` (145 MB) | ✅ junction |
| `.cache` | `D:\jarvis-moved\dot-cache` (498 MB) | ⏳ D: copy complete; 2 **running** opencode binaries still on C: |
| `AppData\Roaming\npm` | `D:\jarvis-moved\npm-global` (800 MB) | ⏳ D: copy complete; running opencode CLI still on C: |
| `AppData\Local\Programs\Microsoft VS Code` | planned `D:\jarvis-moved\vscode` (1098 MB) | ⏳ skipped while VS Code is running |

`finish-migration.ps1` is registered in **HKCU RunOnce** as `JarvisFinishMigration`. On next logon it removes the leftover locked files, creates the remaining junctions, and skips VS Code if it is still running. It can also be run manually after closing VS Code:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File D:\jarvis-agent\finish-migration.ps1
```

To cancel the logon job: `Remove-ItemProperty HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce -Name JarvisFinishMigration`.

Total already on D: ≈ **3.9 GB**. Windows/system folders were never touched.

## 8. Known limitations / deferred

- SenseNova keys are region-specific: this key works on `token.sensenova.ai/v1`, not `token.sensenova.cn/v1`. Set `SENSENOVA_BASE_URL` to override the endpoint.
- Timestamps past the video's length clamp to the last playable second.
- Jarvis tab cannot close itself (intentional).
- Graphical browser control needs the launcher's CDP Chrome running; if it is closed, tabs stop working until `start-jarvis.ps1` is run again. `open_url` still opens normal Chrome as a fallback.
- `run_command` tool description still says "D: only"; launcher enables all drives with approval — description will be aligned in a docs-only pass.
- Deferred by choice: Vitest + TypeScript `strict`, removal of dead `hands.ts` / blade capture paths, forced approval for *every* shell command, file-root allow-list.

## 9. Exact next step

1. Log off / restart once so `finish-migration.ps1` completes the two locked moves (and VS Code if it is closed). Then check with `Get-ChildItem` — the old paths should show `Junction`.
2. Start JARVIS: `powershell -NoProfile -ExecutionPolicy Bypass -File .\start-jarvis.ps1`, open `http://localhost:5173`, then say:

> *"Hello Jarvis"* → *"C drive ke programming folders scan karo"* → *"disk migration progress dikhao"* → *"youtube pe koi song 1:30 se bajao"* → *"tab band karo"*

Approve/Deny modal appears for any Windows/system file or destructive command. `rollback` undoes a move if something looks wrong.

## 10. Capability tools (2026-12)

| Tool | What it does |
|---|---|
| `word` | Creates/appends/reads real `.docx` files (python-docx). `# ` = heading, `- ` = bullet. |
| `ppt` | Creates/reads real `.pptx` decks (python-pptx). Slides are split by a `---` line; first line is the title. |
| `email` | IMAP inbox/read and SMTP send using the standard library. Sending always needs the on-screen approval. Env: `JARVIS_EMAIL_ADDRESS`, `JARVIS_EMAIL_PASSWORD`, optional `JARVIS_IMAP_HOST/PORT`, `JARVIS_SMTP_HOST/PORT`. |
| `research` | Reads several real web pages and returns titles, URLs and excerpts for news, fact-checking and "is this true" questions. |
| `dev` | Opens VS Code, a terminal, or the `opencode`/`freebuff` coding agent in a project folder. |
| `code_task` | Hands a task to `opencode run --auto` non-interactively, after on-screen/voice approval, and can chain `verify`. |
| `verify` | Detects and runs the project's own typecheck/build/test commands (npm, tsc, cargo, go, pytest, unittest) and reports real PASS/FAIL results. |
| `social` | Opens the LinkedIn/X/Instagram/Facebook/WordPress composer and copies the draft to the clipboard. It never publishes automatically. |
| `capabilities` | Reports which tools/integrations are configured (Office libs, email, provider, face lock, workspace). |

Starter skills (seeded once per version): morning briefing, youtube play, open app, web lookup, research brief, inbox triage, write word report, make slide deck, open project in vs code.
