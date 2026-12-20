# JARVIS Agent: Poora Analysis (Summary)

Project: `D:\jarvis-agent` (Python aiohttp backend + React/Vite HUD, Windows-focused)
Size (re-checked 2026-12-20): backend `python_server.py` ~3503 lines; frontend `voice.ts` ~1003 lines; legacy Node `free-server.mjs` **maujood nahi**.

## Re-check status (2026-12-20, no hallucination)

Is file ko 2026-12-20 par code/tests dekh kar update kiya gaya. Jo cheez run karke dekhi gayi, wo alag mark hai.

| Cheez | Kaise check hui |
|---|---|
| Backend code (`python_server.py`, `face_auth.py`, `research_tools.py`, tests) | Code read + targeted grep/read |
| Frontend voice/bridge/face UI | Code read |
| Backend unit tests | `python -m unittest discover -s bridge -p "test_*.py"` chalaya (40 tests, OK) |
| JARVIS run/health/TTS | Launcher chalaya; `/health` 200, `/face/status` 200, `/tts` 200 (11232 bytes) verify kiya |
| WebSocket ask as anonymous client | 401 mila (expected: face lock active) |
| Live mic/camera/real browser CDP behavior | **Check nahi ho saka** is session mein |

Tags: **VERIFIED (old audit)** = purane audit mein reproduce hua tha. **FIXED/CHANGED (code-read 2026-12-20)** = current code mein fix/pattern maujood. **STILL OPEN** = abhi bhi issue hai. **ADVICE** = design suggestion.

## Ek line mein haal (2026-12-20 re-check)

Breadth achi hai (tools, face lock, memory, Urdu/English, fallback chains). Purane audit ke kuch P0 security maslay code mein fix dikhte hain, magar architecture/voice/perf ka bara hissa abhi bhi open hai.

1. **Safety gates pehle se behtar hain (partial).** Face reset/enroll par session check maujood hai (`face_auth.py`), `run_command` default-ask + taint-aware hai, untrusted tool output `<untrusted>` wrap hota hai. Lekin `local_origin()` empty origin allow karta hai aur /stt,/tts,/file,/page face-session gate nahi karte.
2. **Voice stack abhi bhi fragile hai.** VAD/echo/wake heuristics aur browser speech fallback complexity maujood; live mic quality is session mein verify nahi hui.
3. **Perf/maintainability abhi bhi masla hai.** `python_server.py` monolith (~3503 lines), har jagah naya HTTP session, local language regex, TTS rate limit (300/min) jaisa guard abhi hai.

## Top problems (re-checked 2026-12-20)

| # | Severity | Status | Masla | File |
|---|---|---|---|---|
| 1 | P0 | FIXED/CHANGED | `/face/reset` + enrolled `enroll replace/append` ab session require karte hain; lock DB error par fail-closed hai. (Tests pass) | `01_SECURITY` / `03_FACE_AUTH` |
| 2 | P0 | FIXED/CHANGED | `run_command` ab default-ask model use karta hai (`safe_readonly` allow + `shell_meta`/taint => approval). | `01_SECURITY` |
| 3 | P0 | STILL OPEN (partial) | `files` tool protected-path confirm karta hai, lekin broad allow-list/deny-list/safe-delete/undo model nahi. | `01_SECURITY` |
| 4 | P0 | PARTIAL | Untrusted web/email/browser/research output `<untrusted>` wrap hota hai aur taint set hota hai; taint se command approval force hoti hai. Full taint policy sab risky tools par abhi nahi. | `01_SECURITY` |
| 5 | P0 | FIXED/CHANGED | Launcher mein `--use-fake-ui-for-media-stream` nahi mila (re-check). | `01_SECURITY` |
| 6 | P1 | FIXED/CHANGED | SSRF guards maujood: DNS-resolved private/loopback/link-local/reserved block + redirect re-check (main + research). | `01_SECURITY` |
| 7 | P1 | STILL OPEN | Voice stack abhi heuristic-heavy (wake/echo/VAD/bridge STT fallback) hai; live quality verify pending. | `02_VOICE` |
| 8 | P1 | STILL OPEN | Face liveness/anti-spoof nahi (photo risk). | `03_FACE_AUTH` |
| 9 | P1 | STILL OPEN | Monolith + per-call HTTP sessions + latency instrumentation missing. | `04_BRAIN` / `07_ARCHITECTURE` |
| 10 | P1 | STILL OPEN | Prompt/tool overhead aur routing optimization pending (tool routing/LiteLLM style nahi). | `04_BRAIN` |
| 11 | P2 | STILL OPEN | "Skills" macro/sequence based; SKILL.md style reusable instructions nahi. | `06_SKILLS_MEMORY` |
| 12 | P2 | PARTIAL | Node legacy server removed, lekin `python_server.py` abhi ~3503 lines aur dead/adha-zinda frontend pieces (`hands.ts`/Blades/watchUi) maujood. | `07_ARCHITECTURE` |

## Files ki list

| File | Kya hai |
|---|---|
| `01_SECURITY_AND_SAFETY.md` | Verified vulnerabilities, fix code ke saath |
| `02_VOICE_STT_TTS_WAKE.md` | Kabhi sunta nahi, slow, TTS issues. Naya voice architecture |
| `03_FACE_AUTH.md` | Face lock ki ghaltiyan aur liveness |
| `04_BRAIN_LLM_AGENT_LOOP.md` | Slowness, token bloat, provider chain, history bugs |
| `05_TOOLS_WEB_BROWSER_DESKTOP_CODING.md` | Web, browser, desktop control, coding agent ka sahi tareeqa |
| `06_SKILLS_MEMORY.md` | Skills aur memory ko asal banane ka plan |
| `07_ARCHITECTURE_AI_SLOP_DEAD_CODE.md` | Dead code, duplicate code, doc contradictions |
| `08_FREE_TECH_STACK.md` | Har masle ke liye free technology ki table |
| `09_ROADMAP.md` | Step by step plan, effort aur "kab theek mana jaye" tests |

## Pehle kya karein (agar sirf ek ghanta ho) ? 2026-12-20 status

1. ~~Face reset/enroll session check~~ **code mein hai** (`test_face_auth.py` pass).
2. ~~`run_command` default poocho~~ **code mein hai** (`safe_readonly` + taint).
3. ~~Chrome fake-ui flag hatao~~ **launcher mein nahi hai**.
4. ~~Tool outputs `<untrusted>` + taint~~ **partial code mein hai**.

Abhi asli kaam: files allow/deny/undo, full taint policy, voice/latency, modularization. `09_ROADMAP.md` Phase 1 se aage dekho.

## Zaroori sawal tum se (is se plan tight hoga)

Laptop ki specs (CPU, RAM, GPU hai ya nahi)? Local Whisper aur local LLM ka faisla isi par hai.
