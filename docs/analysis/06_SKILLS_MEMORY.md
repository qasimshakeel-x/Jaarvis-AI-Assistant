# 06. Skills aur Memory

## Current status (2026-12-20 re-check)

- Skills/memory are still implemented as code + SQLite tools (not SKILL.md-folder instruction skills). The "macro/sequence skill" concern remains directionally relevant.
- Reminder context exists in prompt/memory; no APScheduler-style due reminder firing was found in reviewed code.
- No FTS5 retrieval/embedding memory design was verified.
- Treat this doc as improvement plan; not fully implemented.


Tum ne kaha "skill bhi lack kr rhi". Wajah yeh hai ke project mein "skills" asal skills hain hi nahi.

Files: `skill_memory.py` (826 lines), `task_memory.py` (388), `python_server.py` skill/memory tools

---

## K1. Abhi ki "skills" kya hain [CODE-READ]

Ek skill = **tool calls ki fixed list** with `{placeholders}`:
```json
{"name":"morning briefing","steps":[{"tool":"web_search","args":{"query":"{topic}"}}, {"tool":"open_url", ...}]}
```
- "Auto-learn": agar 2 baar same tool sequence chali, system khud ek skill bana leta hai (`auto_learn(min_repeats=2)`). Naam hota hai jaise `"web search then open url"`.
- Seeded 9 starter skills.

**Masle**
1. Ye **macro/workflow skills** hain, magar instruction-based skills nahi. Agar JARVIS ko tareeqa-e-kaar ki hidayat chahiye ("LinkedIn post kaise likhein: tone, length, hashtags"), wo alag capability hai; `SKILL.md` uska ek mumkin format hai.
2. Selectors/URLs freeze ho jate hain. Website badli, skill toot gayi.
3. Auto-learn bina user review ke repeated workflow save karta hai; lekin auto-learning `AUTO_LEARN_TOOLS` allowlist tak mahdood hai (misal: `"browser then open url"`, files/run_command nahi).
4. `skill_run` `execute_tool` ko seedha call karta hai aur alag skill-level gate nahi hai. Isay blanket approval/taint bypass kehna durust nahi: `run_command` jaise handlers khud current taint dekh kar approval maangte hain, aur doosre tools ke apne gates rehte hain. Har step ki policy alag verify honi chahiye.
5. Har skill ka naam + description + params **har request ke prompt mein** jata hai (token bojh).
6. 4 tools (`skill_create/list/run/delete`) schema mein hamesha, jis se tool count aur confusion barhta hai.

---

## K2. Asal skills ka design (ADVICE)

Is ke liye ek simple, standard tareeqa hai: **skill = ek folder jis mein `SKILL.md`**.

```
skills/
  linkedin-post/SKILL.md      # kab use ho, kaise likhna, checklist, misaal
  research-brief/SKILL.md     # 3 sources, dates, JSON schema
  code-review/SKILL.md        # kya check karna, kya report karna
  morning-briefing/SKILL.md
  urdu-roman-urdu/SKILL.md    # zubaan ke qawaid, TTS ke liye likhne ke rules
```

SKILL.md ka format:
```markdown
---
name: research-brief
description: Jab user kisi khabar/daawe ki tasdeeq maange ya "is true?" poochay.
---
1. web_search se 5 natije lo, kam az kam 3 alag domains chuno.
2. Har source ki date aur domain likho.
3. Jawab: {"verdict": "true|false|unverified", "evidence": [...], "confidence": 0-1}
4. Kabhi ek source par bharosa mat karo.
```

**Kaise load ho:** system prompt mein sirf **naam + 1 line description** (50 tokens har skill). Jab model ko zarurat ho to `load_skill(name)` call kare, tab poora SKILL.md aaye. Isse prompt chhota rehta hai aur skills ki ginti barhti rahe to bhi masla nahi.

Ye format opencode jaise coding agents mein bhi kaam aata hai, is liye ek bar likho, Jarvis aur coding dono mein use karo.

**Auto-learn ki jagah:** kaam ke baad Jarvis poochay "kya ye tareeqa yaad rakhun?" aur tum "haan" kaho to LLM ek **draft SKILL.md** likhe jo tum review kar ke save karo. Bina review khud-banai skill mat chalao.

### Jo skills tumhare maqsad ke liye banani chahiye
1. `urdu-roman-urdu` (jawab ki zubaan, chhote jumlay, TTS-friendly, numbers kaise bolna)
2. `web-research-factcheck` (computer-agent plan ka "news true/false")
3. `browser-task-safety` (login/OTP par ruko, paisa/delete par poocho)
4. `coding-workflow` (branch, plan, test, diff)
5. `daily-briefing`, `email-triage`
6. `job-hunt` (tumhare liye: jobs search, CV tailoring, apply checklist)

---

## K3. Memory [CODE-READ]

Achi baat: SQLite, tasks/memories/skills alag tables, explicit delete confirmation.

Masle:
1. `memory_add_is_allowed()` regex itna dheela hai ke (`main`, `mujhe`, `my`, `i ... like|have|use|need|want`) lagbhag har jumla guzar jata hai. Sirf tab save ho jab LLM **kehta ho ke ye lasting fact hai**, aur model ko confidence/kind do.
2. Aakhri **25 memories** har request mein, relevance ke bagair. Purani/ghalat bhi. Retrieval chahiye: keyword (SQLite FTS5, free) ya chhote embedding model (`fastembed`/`bge-small`, free).
3. Duplicates/conflicts ka koi saaf karne wala step nahi ("main Lahore mein hun" aur baad mein "Bahawalpur"). `memory_add` ke waqt similar dhoondho aur update karo.
4. Sensitive (health, family, finance) ke liye koi policy/encryption nahi. DB plain SQLite.
5. Task `due_at` ke liye scheduler nahi (`05_TOOLS` T5).
6. Prompt mein tasks ka "Done note" wali contradiction (`04_BRAIN` B6).

**Behtar design:**
```
memory.sqlite
  facts(id, text, kind, source_turn, created, last_used, confidence, embedding?)  + FTS5 index
  episodes(turn summaries)  # purani baat chit ka summary, raw nahi
  tasks(..., due_at)        # + APScheduler jo waqt par Jarvis ko bulaye
```
Prompt mein sirf top-5 relevant facts.
