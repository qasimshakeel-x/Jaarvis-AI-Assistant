# 02. Voice: STT, TTS, Wake Word, "Kabhi sunta nahi"

## Current status (2026-12-20 re-check)

- Launcher no longer passes `--use-fake-ui-for-media-stream` (old S5 concern). JARVIS health/TTS endpoint verified working (`/health` 200, `/tts` 200).
- Voice code is still heuristic-heavy (bridge/browser/local STT fallbacks, VAD/echo/wake logic in `voice.ts` / `bridgeStt.ts` / `localStt.ts`). This doc's problem analysis remains mostly relevant.
- **Not re-verified live:** real microphone, wake accuracy, barge-in, noisy-room behavior, end-to-end latency.
- `local_language()` still exists in backend (regex-based). TTS rate limit exists (`>=300/min` per IP).
- Same-audio Groq test on a locally generated reference clip favored a short Roman-Urdu prompt with language auto-detection. The test clip was synthetic, not the user's voice.
- Fresh `/stt` loopback after bridge restart, using a Windows `System.Speech` synthetic clip, returned `Jarvis, Kolo Chrome, YouTube pe Karan Aujla ka gaana bajao.` The frontend maps the observed `Kolo Chrome` to `Kholo Chrome`; this verifies the endpoint, not the user's microphone.
- UI failures were Groq `429` responses: the configured Whisper model had reached its daily `100/100` request cap. `GET /stt` only reports that a key is configured, so it still returned `available: true`. The bridge now forwards `429` and the UI falls back to on-device Whisper instead of retrying the exhausted provider.
- Bridge TTS tests returned HTTP 200. Across two runs, cold generation took 2.34-3.84 s and cached repeats 0.10-0.72 s. Real conversational first-audio latency still needs measurement.


Tumhari shikayat: kabhi sunta nahi, TTS/STT ke masle, slow. Neeche asal wajah code se.

Files: `frontend/src/lib/voice.ts` (1070 lines), `bridgeStt.ts`, `localStt.ts`, `audio.ts`, `tts.ts` (713), `bridgeTts.ts`, backend `stt_handler`, `tts_handler`, `_render_tts`.

---

## A. Abhi ka design (CODE-READ)

Teen alag "kaan" hain, ek doosre ke fallback:

1. **Chrome Web Speech API** (`SpeechRecognition`, `en-GB`): cloud Google service, wake word aur command dono yahin se.
2. **Bridge STT:** browser audio kaat kar WAV banata hai, backend ke `/stt` par bhejta hai, wahan Groq `whisper-large-v3-turbo`. Sirf tab jab Groq key ho.
3. **Local Whisper Tiny** (`@huggingface/transformers`, browser mein, ~27 MB wasm): aakhri fallback.

Aur is ke upar: wake word = **transcript par regex** (`WAKE`), echo = **lafzon ka match** (`isEcho`), utterance joining = **heuristics** (`holdFor`, `CONTINUES`).

---

## B. Kabhi sunta kyun nahi (asal wajahein)

### B1. Wake word transcript se pehchana jata hai
`WAKE` accepts the canonical name plus only three narrow spelling variants (`javis`, `jervis`, `jarrus`); `harvest`, `travis` and `java's` do not wake it. The transcript normalizer repairs those three before routing.
- Chrome cloud service par depend: internet jaye, ya Chrome throttle kare, to bina error ke band (code ke apne comments mein likha hai: "can go silent with no event to catch").
- Wake word ke liye har waqt audio Google ko jata hai.

### B2. VAD fixed RMS threshold hai
`bridgeStt.ts`: `START_RMS = 0.012`, `CONTINUE_RMS = 0.008`, `SILENCE_MS = 850`.
- Aahista bolne wali awaaz, door baithna, ya mic ki gain kam: **utterance start hi nahi hoti**.
- Pankha/keyboard/AC: bar bar trigger, 4 loud frames hon to Whisper ko chali jati hai.
- Room badalne par threshold kaam nahi karta. Adaptive hona chahiye, ya neural VAD (Silero).

### B3. Echo filter tumhari asli baat bhi phenk deta hai
`isEcho()` (voice.ts): agar tumhare lafzon mein se **60% content words** wo hon jo Jarvis abhi bol raha hai, tumhari baat "echo" keh kar gira di jati hai. Natural follow-up ("wo doosra wala kholo") mein aksar wahi lafz hote hain.
- Jarvis ke bolne ke baad `ECHO_TAIL_MS = 3500`: saade 3 second tak jo tum bolo us par bhi shak.
- Code ke comments khud maante hain ke browser SpeechRecognition ko AEC (echo cancellation) nahi de sakte, is liye text se kaam chalaya.

### B4. Language aur Roman Urdu
- Roman Urdu / English mix tumhari asli boli hai. Chrome `en-GB` Roman Urdu ke liye andaza lagata hai.
- Backend `/stt` ab Whisper ki automatic language detection use karta hai. Same-audio Groq comparison mein `en`/`ur` force karne ke bajaye auto + concise Roman-Urdu prompt behtar raha.
- Reference audio `System.Speech` se synthesize hua. Is se prompt variants ka controlled comparison milta hai, lekin asli speaker ki accent/accuracy prove nahi hoti.
- Whisper Tiny (local fallback) Urdu mein bohat kamzor hai.

### B5. `ScriptProcessorNode` (deprecated) main thread par
`bridgeStt.ts` line ~287: `createScriptProcessor(2048)`. Tumhara UI Three.js + postprocessing + MediaPipe wala heavy hai. Main thread busy hui to audio frames girte hain, aur utterance beech se kat jati hai. `AudioWorklet` alag thread par chalta hai.

### B6. Poori utterance WAV bana kar bhejna
Bolna khatam, phir 850 ms chup, phir WAV encode, phir upload, phir Groq. Streaming nahi. Ye slowness ka bara hissa hai.

### B7. Utterance assembler ka intezar
`holdFor()`: agar jumla "and/the/to/of..." par khatam ho to **1.2 s** mazeed rukta hai (max 6 s). Do lafzon se kam ho to 450 ms. Behtareen sirf tab jab sahi lage, warna jawab mein deri.

---

## C. Latency ka hisaab (har step jama hota hai)

Tumhari baat se Jarvis ki awaaz tak:

```
bolna khatam
 -> VAD chup (850ms)
 -> assembler hold (0.1-1.2s)
 -> WAV encode + upload + Groq Whisper
 -> intent regex / LLM (5.2k token prompt, 04_BRAIN dekho)
 -> tool chalna (agar ho)
 -> pehla jumla bante hi TTS HTTP GET (edge-tts, MS server se mp3)
 -> mp3 decode + play
```

**ADVICE:** abhi tumhare paas har stage ka waqt naap kar dekhne ka ek jagah par system nahi hai. Pehle `t_speech_end, t_stt_done, t_llm_first_token, t_tts_first_audio` log karo (WebSocket frame mein timestamp). Bina naape fix karna andhera hai. Target (human jaisa): speech-end se first audio **< 1.5 s** simple sawal par.

---

## D. TTS ke masle

| Masla | Wajah | Fix |
|---|---|---|
| Lambay jawab mein awaaz achanak band / "429" | Purana `_tts_rate`: 30 requests/minute tha. **Current code 300/min** (IP par). | Limit ab 300 hai; session-based limit aur streaming TTS abhi open |
| Internet par depend | `edge-tts` Microsoft ka ghair-sarkari endpoint hai, kabhi bhi badal/band ho sakta hai | **Piper** (offline, free) ya **Kokoro** primary, edge secondary |
| Roman Urdu / English voice | `_voice_for()` dono ke liye `en-GB-RyanNeural` (override: `JARVIS_EN_VOICE`) chunta hai | Roman-Urdu phrases ko isi voice ke saath sun kar quality test karo; code Urdu voice select nahi karta |
| Har jumla alag HTTP GET + mp3 decode | `bridgeTts.ts` | Streaming TTS (WebSocket par chunked audio), ya Piper PCM stream |
| Cold Edge TTS render network par depend karta hai | `/tts` bridge route | Same short test sentence: cold 2.34-3.84 s; cached 0.10-0.72 s. Browser `system` mode ko machine par reliability/latency test kiye baghair default na banao |
| SAPI fallback ek PowerShell process har bar | `_render_sapi` | Chhota persistent worker, ya Piper |
| 3 parallel workers, cache 24 MB / 80 items | Theek hai | Rehne do |

**Jarvis ki awaaz "robotic" kyun lagti hai:** neural voice + lamba formal "Sir" style (`fillers.ts`). Tum chahte ho human jaisi baat, to filler kam aur jawab chhote karo (`04_BRAIN` mein prompt).

---

## E. Language detector ki ghalti [VERIFIED (purana), function abhi hai]

`local_language()` (python_server.py line 480): 80 lafzon ki Roman-Urdu list, aur 2 lafz match hon to "Roman Urdu" maan kar **jawab Urdu script mein force**. Is list mein `me`, `ma`, `ka`, `ki`, `se`, `ho`, `band`, `kar` jaise lafz hain jo English mein bhi aate hain.

Maine chala kar dekha:

```
ru  <- play the band for me        # English jumla, Urdu mein jawab aayega
ru  <- show me the kar
en  <- Can you open Chrome for me
```

Ye "AI slop" ka classic namoona hai: ek phrase fail hua, list mein lafz daal diya.
**Fix:** detector hatao. LLM ko kaho "user ki zubaan mein jawab do (Urdu script / English). Sirf tab Urdu jab user ne Urdu/Roman Urdu likha ho". Ya script-based: Arabic script milay to Urdu, warna model par chhodo.

---

## F. Naya voice architecture (ADVICE, free tech)

### Maqsad
Browser se mic ka bojh utaro, sab kuch ek jagah, sab free.

```
Mic (getUserMedia, AEC=ON)  -- ya Python sounddevice --
        |
   AudioWorklet (16kHz PCM frames, alag thread)
        |  WebSocket binary
        v
Python backend
  1. openWakeWord        -> "hey jarvis" (pretrained model mojood hai)
  2. Silero VAD          -> speech start/end (neural, adaptive)
  3. faster-whisper      -> STT (local) ya Groq whisper-large-v3-turbo (fallback)
  4. LLM / tools
  5. Piper / Kokoro TTS  -> PCM chunks wapas stream
        |
   Browser sirf play karta hai
```

### Barge-in bina text-matching ke
- Jab TTS chal raha ho aur VAD **250 ms** se zyada awaaz dekhe -> TTS foran rok do.
- Browser ka built-in AEC (`echoCancellation: true`) aam taur par us audio ko cancel karta hai jo **usi browser mein play** ho raha ho (apne speakers/room par test karna). Is liye TTS usi page mein play karo aur `isEcho()` ke text-trick ki zarurat khatam.
- TTS shuru hote hi wake-word detector ko mute/duck mat karo, sirf VAD threshold thora upar karo.

### Wake word
- openWakeWord (Apache-2.0) ke saath "hey_jarvis" pehle se bana model aata hai. Tumhare "Hello Jarvis / Suno Jarvis" ke liye custom model train bhi ho sakta hai (synthetic data se).
- Isse wake word **offline**, transcript regex se mukt, aur CPU par halka.

### STT ka plan
| Option | Free? | Note |
|---|---|---|
| `faster-whisper` `small`/`medium` (int8, CPU) | Haan, local | Urdu ke liye `small` se kam na lo. Speed machine par depend |
| Groq `whisper-large-v3-turbo` | Free tier | Tumhare paas pehle se hai. Primary rakho, local fallback |
| `language` auto-detect | - | Force `en`/`ur` mat karo. Roman Urdu ka initial prompt do ("Jarvis, YouTube kholo, Chrome band karo...") |

**Zaroori:** Urdu/Roman Urdu accuracy **apni awaaz par test karo** (20-30 jumlay record kar ke WER dekho). Main ne ye live test nahi kiya.

### Chhoti jeetein (aaj hi ho sakti hain)
1. `ScriptProcessor` -> `AudioWorklet`
2. Fixed RMS -> adaptive noise floor (pehle 1 second ka average + margin) ya Silero VAD (`@ricky0123/vad-web`)
3. `_tts_rate` 30 -> 300
4. Whisper ko `language` auto, aur prompt mein Roman Urdu commands
5. `WAKE` regex se `harvest, travis, java's, are, sun` hata do
6. `isEcho` ki 60% limit 80% karo jab tak AEC wala design na aaye

---

## G. Voice se approval ka masla

`Confirm.tsx`: koi bhi "ok", "yes", "haan", "theek" bol de (tum, TV, doosra banda, STT ki galat sunai) -> destructive action approve. Regex `\bna\b` aur `\bok\b` bohat dheelay hain.
- Risky actions par **screen par click lazmi** (ya lamba phrase: "haan delete kar do").
- Ya speaker verification (SpeechBrain ECAPA-TDNN, free) taake sirf tumhari awaaz approve kare.
