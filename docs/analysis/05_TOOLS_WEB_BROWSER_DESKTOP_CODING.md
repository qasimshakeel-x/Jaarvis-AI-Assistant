# 05. Tools: Web, Browser, Desktop, Coding

## Current status (2026-12-20 re-check)

- SSRF: improved (`_remote_url_allowed()` DNS/IP checks + redirect validation; research fetch also guarded).
- `run_command`: now default-ask (`safe_readonly` + shell-meta/taint => approval), no `shell=True` execution path in reviewed run_command.
- `files` tool: still simpler than recommended target (protected-path checks exist; no full allow-list/deny-list/send2trash/undo).
- Browser/CDP control and desktop automation code still present in `python_server.py`; no Playwright/MCP migration seen.
- `/health` and TTS handlers respond; live browser automation quality not re-tested end-to-end in this pass.


Tum ne kaha: "web handling, searching, web platforms par mere behalf kaam, poora computer, coding". Is ke liye abhi kya hai aur kya kamzor hai.

---

## T0. Sab se bari ghalti: agent ANDHA hai [VERIFIED by reading (purana); vision abhi nahi]

`browser screenshot` (line 1869) aur `desktop screenshot` (line 2337) screenshot ko **sirf disk par save karte hain** aur string lautate hain: `"Screenshot saved: D:\...\screen-123.png"`. Model ko image **kabhi nahi milti**. Code mein `image_url` / vision ka koi raasta hi nahi.

Is ka matlab:
- `desktop click x,y`: model ko coordinates kahan se pata? Andaza lagata hai. Isi liye "kabhi sahi click nahi karta".
- `browser click selector=...`: model ko page ka DOM dikhta hi nahi, to CSS selector **guess** karta hai.
- `find_click`: sirf exact `Name` match (UIAutomation), poora desktop tree search, 30 s timeout tak.

Insaan ko jis tarah screen dikhti hai, agent ko wo nahi dikhti. Ye sab se bara wajah hai ke "web platforms par kaam" kamzor hai.

**Fix (sab free):**
1. **Accessibility snapshot do, screenshot nahi.** Har page action ke baad model ko page ka chhota structured text do: `[e12] button "Search"`, `[e15] textbox "Email"`. Model `click e12` kahe. Yehi **Playwright MCP** ka tareeqa hai (`@playwright/mcp`): snapshot + element ref, aur ye text-only models par bhi chalta hai.
2. Vision tab chahiye jab page canvas/image-heavy ho. Free vision models (Gemini free tier, Llama 4 / Qwen-VL waghera apne provider ke hisaab se) ko screenshot base64 mein bhejo.
3. Desktop apps ke liye UIAutomation ka **poora tree text mein** (naam + type + rect) do, ya `pywinauto` use karo, phir model `click_element id` kahe.

---

## T1. Browser: raw CDP khud likha hua

Abhi: `CDPConnection` + `browser_tool` (~200 lines) + `select_browser_page` (tab chunne ke ~80 lines ke rules) + `browser_intent` regex, kul ~450 lines. Ye Playwright/browser-use jo kuch kar chuke hain use dobara bana raha hai.

Masle (CODE-READ):
- Tab chunne ke rules bohat complex (foreground window ka title, `_active_browser_target_id` global state). Window ka title badla to galat tab.
- CDP port 9222 sirf us Chrome par jo `start-jarvis.ps1` ne kholi. Wo band to browser tool `Browser error`.
- Navigate ke baad "page load hua?" ka proper wait nahi, `text` action page ke text ki lambai ka cap lagata hai bina structure ke.
- Login/OTP/captcha: koi flow nahi. Agent atak jata hai aur khamosh.
- Download, file upload, new-window popups, iframes: support nahi.

**Replace karo:** `@playwright/mcp` (Microsoft, Apache-2.0) ya Python `browser-use`/Playwright. Ek MCP server ke taur par: snapshot, click, type, navigate, wait, tabs, download, sab. Tum apni ~450 lines hata sakte ho.
- **Alag browser profile** do (`01_SECURITY` S5). Logins us profile mein rahein jo sirf agent ka hai.
- Login/OTP par agent **ruk kar** kahe: "OTP chahiye, aap bolein", phir ya tum bolo ya wo screen par intezar kare. Passwords kabhi LLM ko mat do; browser mein saved password manager ya tum khud type karo.
- Har domain ke liye allow-list: paisa/bank/email delete jaisi sites par hamesha approval.

---

## T2. Web search aur "research"

| Masla | Kahan |
|---|---|
| DuckDuckGo ka **HTML page regex se parse** hota hai. Layout badla ya bot-challenge (HTTP 202) aaya to khali | `web_search`, `research_tools._search` |
| Wohi code **do jagah duplicate** hai (do alag regex) | `python_server.py` aur `research_tools.py` |
| `research` har source ka sirf pehla **1,400 characters** parhta hai | `_extract_text(limit=1400)` |
| JavaScript se bane pages (aaj ki zyada tar sites) khali aate hain | `_fetch` sirf `aiohttp` |
| SSRF/prompt injection ki hifazat nahi | `01_SECURITY` S4, S6 |
| "is news true?" ka koi source-quality/date check nahi | `research` |

**Fix (free):**
- Search: `ddgs` Python package (DuckDuckGo wrapper) ya **self-hosted SearXNG** (Docker, free, multi-engine) ya Brave Search API ka free tier. Ek hi `search()` function.
- Page parhna: `trafilatura` (article text nikalna, free) ya Playwright se render kar ke. Excerpt 1,400 -> 5,000 chars, aur source-wise.
- Fact-check ka tareeqa jo tum ne apne `computer-agent` plan mein chaha tha: kam az kam **3 alag domains**, publish date, aur model se "agree/disagree/unverified" structured JSON (schema lagao), phir jawab. Ye abhi sirf prompt ki hidayat hai, code mein nahi.

---

## T3. Desktop control

- Har action ek **naya PowerShell process** jo har bar `Add-Type` se C# **compile** karta hai (window focus/minimize/maximize ke 4 alag classes `W, W2, W3, W4`). Har call 1-3 second ka bojh. Ye "slow" ka hissa hai.
- 13 actions ke liye ~130 lines ke copy-paste PowerShell strings.
- `close_window` -> `CloseMainWindow()` thik, magar `show_window` **baqi sab windows minimize kar deta hai**. User ke kaam wali window bhi.
- Koi "kya hua" ka verification nahi (click ke baad kya badla?).

**Fix:** ek `pywinauto` / `pygetwindow` + `uiautomation` Python library (free) in-process, na ke har bar PowerShell. Ya community "Windows-MCP" jaise MCP servers (apne use se pehle code review aur license check karo). Ek persistent helper process rakho.

---

## T4. Coding: "coding sahi krta ho" wala sawal

**Tumhara pichla sawal: koi free agent jo freebuff/opencode ke ilawa coding sahi karta ho.**

Saaf jawab: **agent badalne se zyada model badalne se farq padta hai.** Opencode, Cline, Kilo, Goose sab "harness" hain; coding ki quality andar chalne wale model se aati hai.

Mere search se (Dec 2026 ke articles):
- Free + model-agnostic options: **opencode, Cline, Aider, Kilo Code**. Aider ke repo mein 22 May 2026 ke baad commits nahi, is liye chhodo.
- **Goose** MCP-based general automation ke liye hai (sirf code nahi): tumhare Jarvis jaisa idea.
- **Qwen Code** open-weight models ke saath.
- **Antigravity CLI** (Google) free quota ke saath, closed-source. Gemini CLI ki consumer free service 18 June 2026 ko band ho gayi.
- Ek article (6 Dec 2026) ke mutabiq opencode ke apne console mein kuch free models hain (daily request limit ke saath), aur DeepSeek V4.1 Flash Free ek free route ke taur par likha tha. **Apne model picker mein confirm karo**, free catalog roz badalta hai.

**Mera mashwara:**
1. Opencode **rakho** (tum us se waqif ho), magar us mein sab se achha free coding model lagao aur apne 5 asli tasks par 2-3 models ko naap kar chuno (same task, same repo, pass/fail).
2. Kisi bhi agent ke liye zaroori hai: **`AGENTS.md`** project mein (build/test commands, coding style, "kya mat chedna") aur **tests ka chalna**. Bina test ke koi bhi agent "slop" likhta hai aur khud ko sahi bata deta hai.
3. Naya tareeqa: plan -> chhota diff -> test -> review. Ek bar mein "poora project banao" mat kaho.

### `code_task` ki khami (CODE-READ)
- `opencode run --auto` **300 s** timeout, poori turn blokk, koi progress nahi, aur kisi bhi folder mein `--auto` (khud approve).
- Git branch/worktree nahi: agent ne kuch tor diya to wapas lene ka tareeqa nahi.
- Aakhri 4000 chars hi LLM ko wapas jate hain.

**Fix:**
```
code_task(task, path):
  1. git status clean hona check karo; git worktree/branch "jarvis/<timestamp>"
  2. opencode ko BACKGROUND job ki tarah chalao (process handle rakho)
  3. har 20s "kaam chal raha hai: <opencode ka last line>" awaaz/UI mein
  4. khatam par verify_tool chalao
  5. git diff --stat sunao: "4 files badli, tests pass/fail. Merge karun?"
  6. tum "haan" kaho to hi merge; warna branch hata do
```
`verify_tool` ka idea achha hai (`npm run build`, `pytest` waghera detect kar ke asli PASS/FAIL deta hai). Isse rakho aur extend karo.

---

## T5. Naye tools jo missing hain

| Chahiye | Free tareeqa |
|---|---|
| Weather/news/calendar | Open-Meteo (free, no key), Google Calendar API (free), RSS feeds |
| WhatsApp/Telegram | Telegram Bot API (free). WhatsApp unofficial libraries khatarnaak/ToS-violating |
| Screen padhna (OCR) | `rapidocr`/Tesseract (free, offline) |
| PDF/documents | `pymupdf` |
| Clipboard history, notifications | `win10toast`/`plyer` |
| Scheduling ("subah 8 baje yaad dilana") | `APScheduler` + task_memory `due_at` (abhi `due_at` store hota hai magar **koi scheduler fire nahi karta**) |
| Undo | har file write se pehle backup (`01_SECURITY` S3) |

**Scheduler wali baat zaroor dekho:** `task_add` mein `due_at` hai magar kahin koi background loop us ko check kar ke Jarvis ko bulwata nahi. "Reminder" sirf prompt mein likha hota hai.

---

## T6. MCP: sab se bara faida

Tumhare 33 hand-written tools ki jagah **MCP servers** lagao: filesystem, playwright, windows desktop, git, fetch, sqlite. Python mein `mcp` SDK (free). Faida:
- Tool code tumhara nahi, maintain nahi karna.
- Naya tool = ek config line.
- Opencode/Goose/Cline sab MCP bolte hain, to coding aur Jarvis ek hi tools use kar sakte hain.
- Har MCP server ko apna allow-list/approval policy do (S2/S3).
