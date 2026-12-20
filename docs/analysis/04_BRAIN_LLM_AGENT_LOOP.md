# 04. Brain: LLM, Agent Loop, Slowness

## Current status (2026-12-20 re-check)

- Confirmed still relevant: `python_server.py` remains a large monolith (~3503 lines), uses per-call `ClientSession` in many places, and has no LiteLLM/tool-routing/latency instrumentation architecture described as target.
- Taint handling exists partially (`context['tainted']`, `<untrusted>` wrapping, run_command approval forced on taint) but not a full policy engine.
- `local_language()` regex still present.
- **Not measured in this pass:** token overhead per request, real provider 400/tool-pair failures, live latency timings.


Files: `python_server.py` (`PROVIDERS`, `chat_turn`, `run_turn`, `SYSTEM_PROMPT`, `TOOLS`)

---

## B1. Har request ka fixed bojh ~5,200 tokens [VERIFIED (purana audit), abhi measure nahi kiya]

Maine `SYSTEM_PROMPT` aur `TOOLS` ko import kar ke naapa:

```
system prompt : 7,341 chars  ~1,835 tokens
tools schema  : 13,561 chars ~3,390 tokens   (33 tools)
fixed / request                ~5,225 tokens
```

Is ke upar har request mein: 25 memories (300 chars tak har ek) + skills list + pending tasks + pichli 12 messages.

Aur har **tool round** par ye sab dobara jata hai. Ek sawal jis mein 3 tool calls hon = kam az kam **~16,000+ input tokens**. Free tiers (Groq waghera) par tokens-per-minute ki limit hoti hai. Yehi cause hai: slowness, 429 errors, aur provider chain ka bar bar kamzor model par girna.

**Fix**
1. **Tool routing:** pehle chhota intent step (ya keyword group) -> sirf relevant tools bhejo. Groups: `core` (clock, web_search, open_url), `browser`, `desktop`, `files`, `coding`, `office`, `memory`. Roz ke 80% kaam mein 5-8 tools kaafi hain.
2. **Descriptions chhoti karo.** `browser` tool ki description paragraph hai. Detail system prompt mein nahi, schema ke enum mein rakho.
3. **System prompt 1,800 -> ~600 tokens.** Abhi usme tasks/memory/skills ke 4 alag lambay rules hain jo ek doosre se takrate hain (B6).
4. **Cache-friendly order:** jo chiz kabhi nahi badalti (system + tools) sab se pehle. Provider ka prompt caching tab kaam karta hai.
5. **Memory ko relevance se lagao** (top-5 keyword/embedding match), na ke aakhri 25.
6. `skill_*` 4 tools default set se nikaal do (`06_SKILLS_MEMORY`).

---

## B2. Provider layer: 15 copy-paste providers [CODE-READ]

- Models ke naam: `gemini-3.8-flash`, `apodex-1.1-mini`, `sensenova-6.8-flash-lite`, `command-a-plus-05-2026` waghera. **Main inhein verify nahi kar saka.** Agar naam ghalat ho to har request 404 de kar chain mein aage nikal jati hai (aur tum ko pata nahi chalta).
- **Fix:** startup par har configured provider ka `GET /models` call karo, model maujood hai ya nahi check karo, aur `/health` mein dikhao. Ghalat model par saaf warning.
- Free chhote models (`Qwen3-8B`, `glm-flash`) par **tool calling bharosemand nahi**. Chain mein girne par agent "pagal" ho jata hai: galat tool, adhoori arguments. Chain mein sirf wo models rakho jinhon ne tumhari tool-test suite pass ki ho (B8).
- Failover sirf tab hota hai jab **stream shuru hone se pehle** error aaye (`not streamed`). Beech mein toota to turn error.
- Rotation ki koi retry/backoff nahi, `429 Retry-After` header ignore, per-provider latency/health ka record nahi.
- 45 s cooldown ke baad seedha primary par wapas, chahe wo abhi bhi down ho.

**ADVICE:** ye sab khud likhne ke bajaye **LiteLLM** (open source Python library) ka Router use karo: fallbacks, retries, cooldowns, 100+ providers, sab built-in. Tumhare 300 lines `PROVIDERS/_chain` ki jagah 40 lines.

---

## B3. HTTP aur timeout ki ghaltiyan [CODE-READ]

- `chat_turn` har call par **naya `ClientSession`** (line 758). Har bar TLS handshake (+100-300 ms). Ek global session banao.
- `ClientTimeout(total=30)`: 30 second mein **poora stream** khatam na hua to kat jata hai. Lambay jawab / dheeray model par beech mein toot jayega. `sock_read=30` kafi hai, `total` hatao ya 120 karo.
- `max_tokens=1024`: code likhne wale kaam ke liye kam. Voice jawab chhote hon, magar `code_task` ke liye alag.
- `temperature=0.4` tool use ke liye theek, magar fixed.

---

## B4. History ke bugs [CODE-READ, reproduce nahi hua]

1. **Trim tool pair tod sakta hai** (line 995): `del history[: len(history) - 40]`. Ginti ke hisaab se kaatne se `assistant{tool_calls}` aur us ke `tool` result alag ho sakte hain. OpenAI-compatible APIs "tool message without preceding tool_call" par **400** deti hain. Ye intermittent bug hai: "kabhi chalta hai kabhi nahi". Fix: turn ki hadon par kaato, ya purane turns ka summary bana do.
2. **Do assistant messages ek ke baad ek:** jab model text + tool_calls dono de, code pehle `{"role":"assistant","content"}` aur phir `{"role":"assistant","tool_calls"}` alag append karta hai. Kuch providers consecutive assistant messages reject ya ghalat samajhte hain. Ek message banao jis mein dono hon.
3. `MEMORIES.recent_messages(12)` sirf text deta hai, tool context gayab. Ye theek hai magar follow-up ("wahi file dobara kholo") kamzor.

---

## B5. Loop ki hadein [CODE-READ]

- `for _step in range(10)`: 10 rounds ke baad "chhote marhalon mein kaho" - ye batata hai ke agent aksar atak jata hai (stuck YouTube waghera). Progress detect karo: agar 2 rounds mein same tool + same args, ruk jao aur sawal poocho.
- Tool calls **sequential** (ek ek await). Independent calls (search + clock) parallel ho sakti hain.
- Per-tool timeout sirf kuch tools mein. `code_task` 300 s tak **poori turn ko blokk** karta hai, aur awaaz mein koi progress nahi (user samajhta hai Jarvis mar gaya).
- Turn cancel hone par `asyncio.to_thread(subprocess.run)` wala kaam **chalta rehta hai** (thread cancel nahi hota). Process handle rakho aur kill karo.

---

## B6. Prompt aur code mein aapas ki contradiction [CODE-READ]

| Jagah A | Jagah B |
|---|---|
| `SYSTEM_PROMPT`: task done = **permanent delete, koi archive nahi** | `reminder_context()` model ko kehta hai: task complete karo "aur ek chhota **Done memory note** reh jata hai" |
| Docs: `run_command` "D: only" | Launcher: sab drives |

Model ko ulti hidayat milti hain to behavior unpredictable. Ek source of truth rakho.

---

## B7. Regex "NLU" ka jangal [VERIFIED (purana) / CODE-READ]

LLM ke saath saath ye regex layers hain:
- `browser_intent()` ~100 lines: "tab band karo" waghera ko seedha tool mein badalta hai.
- `local_language()`: 80 lafzon ki list. **False positive purane audit mein verified:** `"play the band for me"` -> Roman Urdu maan kar Urdu mein jawab. Function abhi bhi code mein hai.
- `memory_add_is_allowed()`: `main`, `mujhe`, `mera`, `my`, `i ... like` waghera match hone par save allow (itna dheela ke lagbhag har jumla guzar jata hai).
- `find_start_seconds()`, `local_turn()` ki offline rules.

Har regex kisi ek fail hue phrase ka patch hai. Code ki shakal se ye wohi "AI slop" lagta hai jo tum ne mehsoos kiya: har bug par ek naya patch, aur design ka ek hi jagah faisla nahi.
**Fix:** inhein hata kar LLM tool-calling par bharosa karo (ek tez chhota model routing ke liye), aur sirf 3-4 deterministic fast-paths rakho jin ke test hon ("stop", "volume", "tab band").

---

## B8. Test suite ka masla (purana audit; security tests ab maujood hain)

40 tests pass hote hain. Purane audit me security cases nahi the; ab `test_face_auth.py` aur tool-intent tests maujood hain. Nahi test hota:
- provider failover beech stream mein
- history trim ke baad API-valid sequence
- **agent ki asli kaam ki quality**

**Tool-eval banao:** 30-40 asli commands (Urdu/Roman Urdu/English) ek JSON mein: `{"say": "YouTube kholo aur Pakistan songs search karo", "expect_tools": ["browser|open_url"], "must_not": ["run_command"]}`. Har naye model/prompt change par chalao. Ye "skills lack kar rhi", "kabhi sunta nahi" jaise ehsaasat ko **number** mein badal deta hai.

---

## B9. Free coding model par agent ki quality

Coding agent ki quality = **model** + harness. `code_task` `opencode run --auto` ko deta hai; wahan kaunsa model chal raha hai wo tumhare opencode config par hai, is project par nahi. Agar free chhota model hai to wohi "slop" aayega. Dekho `05_TOOLS...` mein coding wala hissa.
