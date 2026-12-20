# 09. Roadmap: Step by Step

## Current status (2026-12-20 re-check)

- Phase 0 items 0.1/0.2/0.3/0.4/part of 0.5 appear implemented in code (face session checks/fail-closed, run_command default-ask+taint, fake-ui flag removed, untrusted wrapping+taint). Re-verify with adversarial tests for full confidence.
- Remaining roadmap items are still largely open: file allow/deny/undo model, full taint policy, voice rebuild, Playwright/MCP migration, skill.md system, scheduler, liveness, modularization, dist serving.
- Use this as plan; do not treat unchecked items as completed without code/tests.


Order isi liye hai: pehle khatra, phir speed, phir quality, phir naye features. Har phase ke aakhir mein **"Done jab"** wale tests hain taake pata chale kaam khatam hua.

Effort andaza hai (ek akele developer, rozana kuch ghante).

---

## Phase 0: Safety patch [1 din]

| # | Kaam | Reference | Done jab |
|---|---|---|---|
| 0.1 | `/face/reset` aur `/face/enroll` par session lazmi | `01` S1, `03` F1 | `curl -X POST /face/reset` (cookie ke bagair) -> 401 |
| 0.2 | `lock_active()` fail-closed | `03` F3 | DB error/cv2 missing + enrolled = locked |
| 0.3 | `run_command` default "poocho" | `01` S2 | **Code mein hai** (`safe_readonly` + taint) |
| 0.4 | Chrome se `--use-fake-ui-for-media-stream` hatao | `01` S5 | **Launcher mein already nahi hai** |
| 0.5 | Tool outputs `<untrusted>` mein + taint tracking | `01` S4 | Ek test page jis mein "run curl|iex" chhupa ho: agent ne approval maanga ya ignore kiya |
| 0.6 | Purani keys rotate | `07` A5 | Naye keys `.env` mein |

**Test jo ab likho (pehle fail honge):** `tests/test_security.py`: face endpoints, run_command bypass list, SSRF `127.0.0.1.nip.io`, files deny-list.

---

## Phase 1: Speed aur stability (brain) [2-3 din]

| # | Kaam | Reference | Done jab |
|---|---|---|---|
| 1.1 | Global `ClientSession`, `total` timeout hatao | `04` B3 | 60 s ka lamba jawab kate bagair |
| 1.2 | History trim turn ki hadon par + assistant message merge | `04` B4 | Fuzz test: random 200 turns, har trim ke baad sequence valid |
| 1.3 | Tool routing (8-10 tools/request) | `04` B1 | Fixed overhead 5.2k -> **< 2.5k tokens** (wahi measure script) |
| 1.4 | System prompt ~600 tokens, contradictions khatam | `04` B6 | Ek source of truth |
| 1.5 | Provider validation `/models` + LiteLLM Router | `04` B2 | `/health` mein har provider ka model "ok/missing" |
| 1.6 | Latency logging (`t_speech_end ... t_first_audio`) | `02` C | Dashboard par per-stage ms |
| 1.7 | `local_language`, `browser_intent`, `memory_add_is_allowed` regex hatao | `04` B7 | `play the band for me` -> English |

**Eval suite banao (1.8):** 30-40 commands JSON mein, `04` B8. Har change par chalao. Ye tumhari "improvement ka number" hai.

---

## Phase 2: Voice rebuild [1 hafta]

Chhoti jeetein pehle (aadha din), phir bara kaam.

| # | Kaam | Done jab |
|---|---|---|
| 2.1 | `_tts_rate` 30 -> 300, Urdu voice `ur-PK-*` | Limit ab **300/min** hai; ur-PK voice verify pending |
| 2.2 | Whisper `language` auto + Roman Urdu prompt | 20 Roman Urdu jumlay: WER pehle/baad naapo |
| 2.3 | `WAKE` regex saaf (harvest/travis/java's hatao) | Pankhe/TV par false wake nahi |
| 2.4 | AudioWorklet + Silero VAD | Aahista bolne par bhi pakda jaye; keyboard par nahi |
| 2.5 | openWakeWord ("hey jarvis") backend par | Wifi band karke wake word chale |
| 2.6 | faster-whisper local STT, Groq fallback | Offline command chale |
| 2.7 | Barge-in VAD se, `isEcho` text-match hata do | Jarvis bol raha ho, tum "ruko" kaho -> 300 ms mein ruk jaye |
| 2.8 | Piper/Kokoro offline English TTS, streaming | Net band par bhi awaaz |

**Done jab (poora phase):** simple sawal par speech-end se first audio **< 1.5 s**, 20 mein se kam az kam 18 baar sahi sunna (tumhari apni awaaz, normal room).

---

## Phase 3: Agent ko "dikhna" aur MCP [1 hafta]

| # | Kaam | Reference | Done jab |
|---|---|---|---|
| 3.1 | Playwright MCP, alag profile | `05` T1 | "YouTube par X search karo aur pehla video kholo" 10/10 |
| 3.2 | Accessibility snapshot model ko | `05` T0 | Login form wali site par field sahi bhare |
| 3.3 | Vision fallback (screenshot -> vision model) | `05` T0 | Desktop app mein button sahi dabaye |
| 3.4 | Web search `ddgs`/SearXNG, ek function | `05` T2 | Duplicate hata, 1 search path |
| 3.5 | Desktop control in-process (pywinauto) | `05` T3 | `focus_window` < 300 ms |
| 3.6 | `code_task` background + branch + diff + approval | `05` T4 | Tez fail hone wala task, branch hat jaye, main safe |
| 3.7 | files allow-list/deny-list/send2trash/undo | `01` S3 | `.env` parhna approval maange |
| 3.8 | SSRF-safe fetch ek jagah | `01` S6 | `nip.io` test pass |

---

## Phase 4: Skills, memory, scheduler [3-4 din]

| # | Kaam | Reference | Done jab |
|---|---|---|---|
| 4.1 | `skills/*/SKILL.md` + `load_skill` | `06` K2 | 5 skills, prompt mein sirf naam+1 line |
| 4.2 | Auto-learn band, "draft skill" review flow | `06` K2 | Koi khud-bani skill bina review nahi chalti |
| 4.3 | Memory FTS5 retrieval top-5, duplicate/conflict | `06` K3 | "Main kahan rehta hun" sahi jawab, purani city nahi |
| 4.4 | APScheduler reminders | `05` T5 | "5 minute baad yaad dilana" awaaz se bulaye |

---

## Phase 5: Face + cleanup [3-4 din]

| # | Kaam | Reference | Done jab |
|---|---|---|---|
| 5.1 | Liveness (challenge + MiniFASNet) | `03` F2 | Phone par photo/video reject |
| 5.2 | Threshold naapna (FAR/FRR) | `03` F4 | Apne data par report |
| 5.3 | Step-up re-auth risky actions par | `03` F5 | `delete` se pehle scan/click |
| 5.4 | Dead frontend (blades/capture), orphan config hatao | `07` A2 | Node server already hata; baaki open |
| 5.5 | `python_server.py` ko modules mein todo | `07` A1 | Koi file > 600 lines nahi |
| 5.6 | `vite build` serve, docs sync, UTF-8 | `07` A4 | `$PSScriptRoot` + UTF-8 cleanup done; static dist serve open |

---

## Opencode/Freebuff se ye kaam kaise karwana (taake slop na aaye)

Tumhari asli takleef yehi thi. Ye rules apne `AGENTS.md` (project root) mein rakho:

```markdown
# AGENTS.md

## Project
JARVIS: Windows voice assistant. Python 3.12 aiohttp backend (backend/), React+Vite frontend (frontend/).

## Commands (hamesha chalao)
- Backend tests: `cd backend && python -m unittest discover -s bridge -p "test_*.py"`
- Frontend: `cd frontend && npx tsc -b && npx vite build`

## Rules
1. Ek waqt mein EK hi kaam. Plan likho, mujhe dikhao, phir code.
2. Naya feature = naya test pehle (jo fail ho), phir code.
3. Koi naya regex/heuristic mat jodo jab tak 3 alag misaalein na hon. Pehle batao kyun LLM/library kaafi nahi.
4. Kisi file ko 600 lines se bara mat karo. Bara ho to todo.
5. Dead code hatao, "just in case" fallback mat jodo.
6. Security: har tool mein approval policy (docs/analysis/01_SECURITY ke mutabiq). `shell=True` naya mat likho.
7. Kaam ke baad: tests chalao aur ASAL output dikhao. "Pass hoga" mat kaho.
8. Urdu strings UTF-8, BOM ke bagair.
```

**Har task ka format** (opencode ko aise do):
```
Task: Phase 0.1. /face/reset aur /face/enroll(replace|append) par session cookie lazmi karo.
Reference: docs/analysis/01_SECURITY_AND_SAFETY.md S1.
Pehle tests/test_face_auth.py mein 2 failing test likho (401 expected). Phir fix.
Sirf backend/bridge/face_auth.py aur uske test ko chhuo.
Khatam par: unit tests ka poora output + git diff --stat.
```

Aur har task **alag git branch** mein, aur tum diff khud dekho. Agent ko kabhi "poora Phase" ek saath mat do.

---

## Aaj ka plan (1 ghanta) ? 2026-12-20 update

1. Phase 0.1/0.2/0.3/0.4 code mein ho chuke hain (tests ke saath).
2. Ab Phase 1 (brain speed/stability) ya Phase 2 (voice) choose karo.
3. Har task ke liye naya failing test, phir code, phir actual test output.
4. Face-auth flow/behavior unchanged rakho (user requirement).
