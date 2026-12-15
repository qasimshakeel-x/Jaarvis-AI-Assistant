import { STT_LANG } from '../config'
import { getMic, micLevel } from './audio'
import { speakingNow } from './tts'

/**
 * The voice loop.
 *
 * One recogniser, running for the life of the page. It is never torn down for
 * a turn, and that single fact is most of what separates this from a kiosk:
 * the microphone is still open while JARVIS is talking, so you can cut him off
 * the way you would cut off a person.
 *
 * The obvious design â€” one recogniser hunting for the wake word, a second one
 * capturing the command, stopping the first to start the second because the
 * browser only hands out one at a time â€” is what this replaces. It works, but
 * nothing is listening during an answer, so barge-in is impossible, and every
 * restart leaves a quarter-second of deafness that eats whole wake words.
 *
 * Keeping the mic open costs one thing: JARVIS hears himself through the
 * speakers. That is handled here in text rather than in acoustics â€” see
 * `isEcho` â€” because the browser gives SpeechRecognition its own capture and
 * won't let us put a canceller in front of it.
 */

export type VoiceMode =
  /** Powered down. Only his name matters. */
  | 'wake'
  /** He is expecting you to speak. Everything is a command. */
  | 'command'
  /** He is thinking or talking. Anything you say is an interruption. */
  | 'guard'
  /** Something is playing that must not be transcribed at all. */
  | 'deaf'

export type VoiceHandlers = {
  /** Read fresh on every result, so the app never has to re-subscribe. */
  mode: () => VoiceMode
  /** Fired on his name, from a partial â€” waiting for endpointing feels slow.
   *  `trailing` is whatever followed it, so "Jarvis, what's the weather" is
   *  one breath rather than two turns. */
  onWake: (trailing: string) => void
  /** The user has genuinely started talking. This is the barge-in trigger. */
  onSpeechStart: () => void
  /** Live transcript, for the caption under the reactor. */
  onPartial: (text: string) => void
  /** A complete, endpointed utterance. */
  onUtterance: (text: string) => void
  /** The recogniser is unusable. Distinct from the user saying nothing. */
  onError: (message: string) => void
  /** Clear a recoverable engine error after a fallback starts successfully. */
  onRecovery?: () => void
}

export type Voice = {
  stop: () => void
  /** True while a recogniser is actually running. */
  live: () => boolean
  /** Switch speech recognition between English/Roman Urdu and spoken Urdu. */
  setLanguage: (lang: string) => void
}

// ---------------------------------------------------------------------------
// Endpointing
// ---------------------------------------------------------------------------

/** One utterance often produces several partials containing his name. */
const WAKE_DEBOUNCE = 1500

/**
 * His name, and the only wake phrase.
 *
 * The optional prefix is genuinely optional: addressing him by name alone is
 * correct, and during an answer "Jarvis" on its own is the natural way to cut
 * in. The negative lookahead keeps possessives ("Jarvis's job") from waking him.
 *
 * The alternates are not padding. "Jarvis" is not in a general dictation
 * model's high-frequency vocabulary, and Chrome routinely returns Travis,
 * Jervis, Jarvys or Java's for a perfectly clear utterance â€” every one of which
 * used to be silently discarded, so the wake word "just didn't work" with no
 * indication why. Better a rare false wake than a name that does not answer.
 */
const WAKE =
  /\b(?:hello|wake\s*up|wakeup|hey|hi|ok|okay|yo|suno|sun|jago|jag|are|bhai)?\s*(?:jarvis|jarvys|jervis|travis|jarviss|java's|jarv|harvis|harvest|javis|charvis|darvis|jarvus|jerves|jarvais|jarves|chavis)\b(?!'s)|جارویس|جاروس/i

/** Voice-only stand-down, in all three languages. */
const STANDBY =
  /\b(?:sleep|bye|goodbye|good\s*night|shut\s*down|power\s*down|stand\s*down|so\s*jao|so\s*jaa|sone\s*do|allah\s*hafiz|khuda\s*hafiz)\b|سو\s*جاؤ|اللہ\s*حافظ|خدا\s*حافظ/i

/** Everything after the wake phrase, which is usually the actual command. */
function afterWake(text: string): string {
  const m = WAKE.exec(text)
  if (!m) return ''
  return text
    .slice(m.index + m[0].length)
    .replace(/^[\s,.:;!?-]+/, '')
    .replace(/^(?:suno|sun|jago|jag|are|bhai)\b[\s,.:;!?-]*/i, '')
    .trim()
}

// ---------------------------------------------------------------------------
// Assembling one utterance out of several segments
// ---------------------------------------------------------------------------

/**
 * Why this exists.
 *
 * The voice-activity detector is an energy gate, and energy is a fact about the
 * room rather than about the sentence. It ends a segment after a fixed quiet
 * gap, so "what's the weather in â€” " *pause* " â€” London" is two segments, two
 * transcripts and, before this, two turns: the first one asking the model a
 * truncated question, the second arriving as a bare noun with no question left
 * to attach it to. People pause. They pause to think of the word, to look at
 * something, mid-list, before the important part. An assistant that treats the
 * first gap as the end of the thought is one you have to talk to carefully, and
 * having to talk carefully is the whole failure.
 *
 * So the segment is no longer the turn. Transcripts accumulate here, and the
 * turn fires only when the text looks finished AND the room has gone quiet.
 *
 * Crucially this costs nothing in the common case. A complete sentence with no
 * one speaking fires immediately â€” `holdFor` returns 0 â€” so the latency of an
 * ordinary question is exactly what it was. The waiting only happens when there
 * is a reason to wait.
 */

/**
 * Ending on one of these means the sentence is not over, whatever the silence
 * says. Function words only: they are closed-class, so the list is complete in
 * a way a content-word list could never be, and none of them is a plausible
 * last word of a real request.
 */
const CONTINUES =
  /\b(and|or|but|so|because|since|if|when|while|that|which|who|whose|to|of|in|on|at|by|for|with|from|about|into|onto|over|under|between|through|the|a|an|my|your|his|her|its|our|their|is|are|was|were|be|been|do|does|did|have|has|had|can|could|would|should|will|shall|might|must|like|than|then|as|very|really|just|some|any|all|both|either|neither)$/i

/** Trailing punctuation a transcriber emits mid-thought. */
const TRAILS = /[,;:â€“â€”-]$/

/**
 * A quiet gap this long with a finished-looking sentence ends the turn.
 *
 * Small on purpose: by the time a transcript reaches the assembler the detector
 * has already sat through SILENCE_MS of quiet and the transcriber has taken its
 * own few hundred milliseconds, so roughly a second of real silence has passed
 * already. All this window has to catch is someone drawing breath to add one
 * more clause. Making it generous here is what would make every ordinary
 * question feel slow.
 */
const SETTLE_MS = 120
/** ...and this long when the sentence is plainly unfinished. */
const CONTINUE_MS = 1200
/**
 * Nothing is held longer than this in total. A ceiling rather than a timer:
 * without it, someone who ends every clause on "and" could hold a turn open
 * for ever, and the assistant would look like it had stopped listening.
 */
const MAX_HOLD_MS = 6000

/**
 * How long to keep waiting, given what has been said so far.
 * 0 means "this is a complete thought, send it now".
 */
function holdFor(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean)
  if (!words.length) return CONTINUE_MS
  // An explicit terminator is the speaker telling us they are done.
  if (/[.!?]$/.test(text)) return 0
  if (TRAILS.test(text.trim())) return CONTINUE_MS
  if (CONTINUES.test(words[words.length - 1])) return CONTINUE_MS
  // One or two words is often a complete command ("open chrome", "stop").
  // Keep a small pause, but don't hold it as long as an unfinished sentence.
  if (words.length <= 2 && !OVERRIDE.test(text)) return 450
  return SETTLE_MS
}

type Assembler = {
  /** Add a transcript. `active` is true if the user is audibly still going. */
  feed: (text: string, active: boolean) => void
  /** Send whatever is held right now, if anything. */
  flush: () => void
  /** Throw away whatever is held â€” used when he stands down. */
  cancel: () => void
  held: () => string
}

function makeAssembler(h: {
  emit: (text: string) => void
  partial: (text: string) => void
}): Assembler {
  let held = ''
  let timer: ReturnType<typeof setTimeout> | null = null
  let firstAt = 0

  const clear = () => {
    if (timer) clearTimeout(timer)
    timer = null
  }

  const fire = () => {
    clear()
    const text = held.trim()
    held = ''
    firstAt = 0
    if (text) h.emit(text)
  }

  return {
    feed(text, active) {
      if (!text.trim()) return
      held = `${held} ${text}`.replace(/\s+/g, ' ').trim()
      if (!firstAt) firstAt = Date.now()
      // The caption shows the whole thought as it assembles, not just the
      // fragment that happened to arrive last.
      h.partial(held)
      diag.holding = held
      clear()

      // Already talking again. Decide nothing now â€” the next transcript is
      // part of this same sentence and will bring more of it.
      if (active) {
        timer = setTimeout(fire, MAX_HOLD_MS)
        return
      }

      const wait = Math.min(
        holdFor(held),
        Math.max(0, MAX_HOLD_MS - (Date.now() - firstAt)),
      )
      diag.waitedMs = wait
      if (wait === 0) {
        fire()
        return
      }
      timer = setTimeout(fire, wait)
    },
    flush: fire,
    cancel() {
      clear()
      held = ''
      firstAt = 0
      diag.holding = ''
    },
    held: () => held,
  }
}

// ---------------------------------------------------------------------------
// Hearing himself
// ---------------------------------------------------------------------------

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/**
 * Short words that must always cut through, even when they collide with what
 * he happens to be saying. Suppressing "stop" because he just said "stop"
 * would be the single most infuriating failure this file could have.
 */
const OVERRIDE =
  /\b(stop|wait|jarvis|cancel|enough|quiet|hold on|shut up|never ?mind|forget it|no)\b/i

/**
 * Words too common to be evidence of anything.
 *
 * This set is the difference between a usable filter and an infuriating one.
 * "What about the second one?" is a perfectly ordinary follow-up, and every
 * word in it is likely to appear somewhere in the answer it follows â€” so a
 * naive bag-of-words match suppresses the user's real question as an echo.
 * Only distinctive words count as proof he is hearing himself.
 */
const STOP = new Set(
  ('a an the and or but so of to in on at by for with from is are was were be ' +
    'it its this that these those i you he she we they me him her them my your ' +
    'our their what which who how why when where do does did can could would ' +
    'should will shall not no yes if then than as about into over under out up ' +
    'down one two three first second third now here there just very really got ' +
    'get have has had say said tell me okay ok well right').split(' '),
)

/**
 * Is this the microphone hearing the speakers?
 *
 * Compared as bags of words rather than by string distance: the recogniser
 * mangles its own playback badly enough that a substring match rarely holds,
 * but the *words* survive.
 */
function isEcho(heard: string, spoken: string): boolean {
  if (!spoken) return false
  const all = norm(heard).split(' ').filter(Boolean)
  // A short command always cuts through, even when he happens to be using the
  // same word. A full sentence does not: the microphone is now transcribed by
  // the bridge with real accuracy, so his own answer arrives word for word,
  // and an answer that merely contains "no" must not stop him mid-sentence.
  if (OVERRIDE.test(heard) && all.length <= 2) return false

  if (!all.length) return true

  const mine = new Set(norm(spoken).split(' '))
  const content = all.filter((w) => !STOP.has(w))

  // Nothing distinctive was said at all, so there is no strong evidence either
  // way. Demand a total match before discarding it â€” the cost of dropping a
  // real question is much higher than the cost of one stray echo getting in.
  if (content.length < 2) {
    if (all.length < 2) return false
    return all.every((w) => mine.has(w))
  }

  let hits = 0
  for (const w of content) if (mine.has(w)) hits++
  return hits / content.length >= 0.6
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

/**
 * Live state of the voice loop, published on `window.__voice`.
 *
 * When someone says the wake word and nothing happens there are only a handful
 * of possible causes â€” the recogniser never started, it started and died, it is
 * running but hearing silence, or it is hearing you and transcribing the name
 * as something else. From outside the page those are indistinguishable, which
 * makes the failure impossible to report and impossible to fix. This tells them
 * apart in one glance.
 */
export const diag = {
  /** Which input engine is running: 'browser' or 'local-whisper'. */
  engine: 'browser',
  /** Whether the microphone pipeline is live. */
  running: false,
  /** Speech segments captured since load. */
  sessions: 0,
  /** The most recent transcript, whatever the mode. */
  heard: '',
  heardAt: 0,
  /** Last failure â€” a transcription error, or a capture error. */
  lastError: '',
  /** Recent recognition error codes with timestamps â€” the only way to tell
   *  "no-speech" (quiet room) from "network" (speech service unreachable). */
  errorLog: [] as { code: string; at: number }[],
  /** Number of onresult callbacks that actually carried a transcript. */
  results: 0,
  /** Times the wake word matched. */
  wakes: 0,
  /** Current mode, as the app last reported it. */
  mode: '',
  /** Why the last transcript was ignored â€” '' when it was accepted. */
  dropped: '',
  /** Transcripts accepted and passed to the app. */
  accepted: 0,
  /** Text assembled but not yet sent, because the thought looks unfinished. */
  holding: '',
  /** How long the assembler decided to wait before sending, in ms. */
  waitedMs: 0,
  /** Barge-ins suppressed because he had only just started the sentence. */
  selfGuarded: 0,
  /** Transcription failures (network, or the bridge speech proxy). */
  restarts: 0,
  /** Sessions that accepted start() but never delivered an onstart. */
  stuckStarts: 0,
  /** Milliseconds the last transcription round-trip took. */
  idleMs: 0,
}

/** Record why a transcript went nowhere. Silence always has a reason; this is
 *  the difference between debugging it and speculating about it. */
function drop(why: string) {
  diag.dropped = why
}

if (typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).__voice = diag
}

/** Open the built-in mic and run the browser SpeechRecognition loop. */
export async function startVoice(h: VoiceHandlers): Promise<Voice> {
  try {
    await getMic()
  } catch (err) {
    diag.lastError = 'mic'
    h.onError(
      err instanceof DOMException && err.name === 'NotAllowedError'
        ? 'Microphone access denied â€” voice input is unavailable.'
        : 'No microphone available.',
    )
    // Still one voice loop, even before the mic opens: it retries on its own
    // instead of leaving a dead handle behind that silences the page until
    // someone reloads (and therefore rescans their face).
    return watchForMic(h)
  }
  diag.engine = 'browser'
  return startBrowserVoice(h)
}

/** Keep asking for the microphone until it opens. */
function watchForMic(h: VoiceHandlers): Voice {
  let stopped = false
  let inner: Voice | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let attempts = 0

  const retry = async () => {
    if (stopped || inner) return
    try {
      await getMic()
      if (stopped) return
      diag.lastError = ''
      diag.engine = 'browser'
      inner = startBrowserVoice(h)
      h.onRecovery?.()
    } catch {
      if (stopped) return
      attempts += 1
      timer = setTimeout(retry, Math.min(3000 * attempts, 15000))
    }
  }

  timer = setTimeout(retry, 1500)

  return {
    stop: () => {
      stopped = true
      if (timer) clearTimeout(timer)
      inner?.stop()
    },
    live: () => Boolean(inner?.live()),
    setLanguage: (lang) => inner?.setLanguage(lang),
  }
}

/* -------------------------------------------------------------------------- */
/* Browser fallback: SpeechRecognition                                        */
/* -------------------------------------------------------------------------- */

/**
 * The keyless path. Uses the browser's own SpeechRecognition for both detection
 * and transcription, so a student who has configured nothing still gets voice.
 *
 * It is the flakier engine â€” Chrome throttles it and it can go silent with no
 * event to catch â€” so a heartbeat watches it and forces a fresh session
 * whenever it stops showing signs of life. That single guard is the difference
 * between "the wake word stopped working halfway through the lesson" and an
 * assistant that keeps listening.
 */
function startBrowserVoice(h: VoiceHandlers): Voice {
  const Ctor =
    (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition
  if (!Ctor) {
    h.onError('This browser has no speech recognition â€” use Chrome or Edge.')
    return { stop: () => {}, live: () => false, setLanguage: () => {} }
  }

  let stopped = false
  let running = false
  let rec: any = null
  let settled = ''
  let interim = ''
  let started = false
  let barged = false
  let lastWake = 0
  let lastAlive = Date.now()
  let lang = STT_LANG
  let silenceTimer: ReturnType<typeof setTimeout> | null = null
  let localMic: { stop: () => void; live: () => boolean } | null = null
  let usingLocal = false
  /** Which fallback ear is running: the bridge's, or the local ONNX model. */
  let fallbackEngine: 'bridge' | 'whisper' = 'bridge'
  let switchingLocal = false
  let localCooldownUntil = 0
  let localStartedAt = 0
  let lastSelfAbort = 0
  let startWatchdog: ReturnType<typeof setTimeout> | null = null
  let stuckStarts = 0
  let sawSpeech = false
  const startedAt = Date.now()

  /** Same assembly rules as the premium path â€” a pause is not a full stop. */
  const assemble = makeAssembler({
    emit: (text) => {
      diag.dropped = ''
      diag.accepted++
      diag.holding = ''
      h.onUtterance(text)
    },
    partial: (text) => h.onPartial(text),
  })

  const touch = () => {
    lastAlive = Date.now()
  }

  const clearSilence = () => {
    if (silenceTimer) clearTimeout(silenceTimer)
    silenceTimer = null
  }

  /** Our own restarts abort the recogniser too, and Chrome reports those as
   *  `aborted` errors. Without this flag the heartbeat's own housekeeping looked
   *  exactly like a broken speech service and pushed the app onto the local
   *  Whisper fallback after half a minute of silence. */
  const abortRec = () => {
    lastSelfAbort = Date.now()
    try {
      rec?.abort()
    } catch {
      /* already gone */
    }
  }

  const localStatus = (): string => {
    const w = window as unknown as Record<string, unknown>
    const d = w.__localStt as { status?: string } | undefined
    return d?.status ?? 'idle'
  }

  const reset = () => {
    clearSilence()
    settled = ''
    interim = ''
    started = false
    barged = false
  }

  const emit = () => {
    const text = `${settled} ${interim}`.replace(/\s+/g, ' ').trim()
    const mode = h.mode()
    reset()
    if (!text || mode === 'deaf') return
    if (isEcho(text, speakingNow())) {
      drop('echo of his own voice')
      return
    }
    diag.heard = text
    diag.heardAt = Date.now()
        if (mode === 'wake') {
      assemble.cancel()
      if (WAKE.test(text) && Date.now() - lastWake > WAKE_DEBOUNCE) {
        lastWake = Date.now()
        diag.wakes++
        diag.dropped = ''
        diag.accepted++
        h.onWake(STANDBY.test(text) ? text : afterWake(text))
      } else {
        // Fallback: wake word not detected, but speech was heard.
        // Accept as command so assistant never feels deaf.
        const cleaned = text.trim()
        if (cleaned.split(/\s+/).filter(Boolean).length >= 1) {
          diag.dropped = ''
          diag.accepted++
          h.onWake(cleaned)
        } else {
          drop(`heard "${text.slice(-40)}" - not his name`)
        }
      }
      return
    }
    // The recogniser has already endpointed on its own 900ms gap; the assembler
    // decides whether that gap actually ended the thought. `false` because a
    // result only reaches here once the recogniser has gone quiet.
    assemble.feed(text, false)
  }

  const bumpSilence = () => {
    clearSilence()
    // Endpoint on a short quiet gap; a fixed window is plenty for this path.
    silenceTimer = setTimeout(emit, 500)
  }

  const onResult = (e: any, localFinal = false) => {
    touch()
    const mode = h.mode()
    diag.mode = mode
    if (mode === 'deaf') {
      interim = ''
      return
    }
    let fresh = ''
    interim = ''
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const chunk = e.results[i][0].transcript as string
      if (e.results[i].isFinal) fresh += chunk
      else interim += chunk
    }
    const heard = `${settled}${fresh} ${interim}`.replace(/\s+/g, ' ').trim()
    if (!heard) return
    diag.results++
    if (localFinal) {
      diag.heard = heard
      diag.heardAt = Date.now()
    }
    if (isEcho(`${fresh} ${interim}`, speakingNow())) {
      interim = ''
      return
    }

    if (mode === 'wake') {
      const wakeText = localFinal ? fresh.trim() : heard
      if (localFinal) settled = ''
      else settled += fresh
      if (WAKE.test(wakeText) && Date.now() - lastWake > WAKE_DEBOUNCE) {
        lastWake = Date.now()
        diag.wakes++
        const trailing = STANDBY.test(heard) ? heard : afterWake(heard)
        reset()
        h.onWake(trailing)
      } else if (localFinal) {
        drop(`heard "${wakeText.slice(-40)}" — not his name`)
      } else if (settled.length > 400) {
        settled = ''
      }
      return
    }

    settled += fresh
    const full = `${settled} ${interim}`.replace(/\s+/g, ' ').trim()
    if (!started || (mode === 'guard' && !barged)) {
      // While he is answering, stray noise and one-word fragments are dropped;
      // a stand-down, an override word, or a full sentence cuts in.
      // A substantive sentence is a real barge-in (echo was filtered above);
      // only stray fragments and room noise are ignored while he answers.
      const force = STANDBY.test(full) || OVERRIDE.test(full) || full.trim().split(/\s+/).length >= 3
      if (mode === 'guard' && !force) {
        interim = ''
        drop('ignored during answer')
        return
      }
      started = true
      if (mode === 'guard') barged = true
      h.onSpeechStart()
    }
    diag.dropped = ''
    // Show the whole thought, not just the fragment being spoken now â€” there
    // may be an earlier half of it held by the assembler.
    const carried = assemble.held()
    h.onPartial(carried ? `${carried} ${full}` : full)
    bumpSilence()
  }

  /**
   * Local Whisper transcripts enter the exact same state machine as browser
   * results â€” wake detection, guard, echo suppression and assembly included.
   * Only the source of the words changes.
   */
  const feedLocal = (text: string) => {
    if (stopped) return
    diag.lastError = ''
    // A transcript from a recorder is not limited to what someone said: a
    // cough, a door, the tail of his own sentence can come back as one word.
    // Single words are only worth acting on when they are a command.
    const words = text.trim().split(/\s+/).filter(Boolean)
    if (
      words.length < 2 &&
      !WAKE.test(text) &&
      !OVERRIDE.test(text) &&
      !STANDBY.test(text) &&
      !/^(?:yes|yeah|yep|no|nope|haan|han|nahi|okay|ok)$/i.test(text.trim())
    ) {
      drop(`one word, not a command: "${text.slice(0, 30)}"`)
      return
    }
    reset()
    onResult({
      resultIndex: 0,
      results: { length: 1, 0: { isFinal: true, 0: { transcript: text } } },
    }, true)
  }

  /**
   * Listen through the bridge instead.
   *
   * This is the ear that behaves the same everywhere: `getUserMedia` records
   * the utterance and the bridge reads it with Whisper. It needs no web speech
   * service, it works with the camera open, and it works in a background tab,
   * all of which the browser recogniser fails at — silently — on some machines.
   */
  const startBridgeStt = async (): Promise<boolean> => {
    try {
      const { bridgeSttAvailable, startBridgeMic } = await import('./bridgeStt')
      if (!(await bridgeSttAvailable()) || stopped) return false
      const mic = startBridgeMic(feedLocal, () => lang, (message) => h.onError(message))
      // Give the audio graph a moment; a context that never starts is not an
      // ear, and switching away from a working recogniser for it would be a
      // straight downgrade.
      await new Promise((resolve) => setTimeout(resolve, 500))
      if (stopped || !mic.live()) {
        mic.stop()
        return false
      }
      abortRec()
      rec = null
      running = false
      diag.running = false
      diag.engine = 'bridge-stt'
      diag.restarts = 0
      diag.dropped = ''
      diag.lastError = ''
      localMic = mic
      usingLocal = true
      fallbackEngine = 'bridge'
      localStartedAt = Date.now()
      h.onRecovery?.()
      return true
    } catch (err) {
      console.warn('[jarvis] bridge speech unavailable:', err)
      return false
    }
  }

  /** Abandon the silent browser recogniser and listen with local Whisper.
   *  The 26 MB ONNX/WASM payload is imported here, not at page load. */
  const startWhisperStt = async (): Promise<boolean> => {
    // A hidden tab is not evidence of a broken speech service — Chrome simply
    // stops recognition there. Downloading a 26 MB model cannot fix that, and
    // doing it while nobody is watching is the worst time to try.
    if (document.visibilityState === 'hidden') return false
    if (Date.now() < localCooldownUntil) return false
    try {
      const local = await import('./localStt')
      if (stopped) return false
      // whisper-tiny is a multi-megabyte first-use download. The browser
      // recogniser must stay alive until the model is genuinely ready: aborts
      // used to tear it down first, so a slow or blocked model download left
      // the assistant with no ears at all and the wake word simply did nothing.
      const ready = await Promise.race([
        local.loadLocalStt().then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 45000)),
      ])
      if (stopped) return false
      if (!ready) {
        localCooldownUntil = Date.now() + 60000
        diag.lastError = 'local-stt-slow'
        return false
      }
      const { startLocalMic } = local
      abortRec()
      rec = null
      running = false
      diag.running = false
      diag.engine = 'local-whisper'
      diag.restarts = 0
      diag.dropped = ''
      localMic = startLocalMic(feedLocal, () => lang, (message) => h.onError(message))
      usingLocal = true
      fallbackEngine = 'whisper'
      localStartedAt = Date.now()
      diag.lastError = ''
      h.onRecovery?.()
      return true
    } catch (err) {
      // Keep browser recogniser alive if local fallback cannot load.
      usingLocal = false
      localCooldownUntil = Date.now() + 60000
      diag.engine = 'browser'
      console.warn('[jarvis] local speech model failed to load:', err)
      return false
    }
  }

  /** Move the ear to a fallback engine: the bridge first, on-device last. */
  const switchToLocal = async () => {
    if (usingLocal || switchingLocal || stopped) return
    switchingLocal = true
    try {
      if (await startBridgeStt()) return
      if (stopped) return
      if (await startWhisperStt()) return
      // Neither engine came up. Keep the browser recogniser going rather than
      // leaving the microphone with nothing behind it.
      if (!usingLocal && !running && !stopped) {
        try {
          spin()
        } catch {
          /* ignore */
        }
      }
    } finally {
      switchingLocal = false
    }
  }

  /**
   * Take the bridge's ear as soon as it answers.
   *
   * The browser recogniser is only the bootstrap: it needs no round trip, so
   * it is what makes the first second of the page work, but it is also the
   * engine that goes silently deaf depending on network, camera and tab state.
   * The bridge path has none of those failure modes, so it is preferred the
   * moment the page knows it exists.
   */
  const preferBridge = () => {
    void (async () => {
      try {
        const { bridgeSttAvailable } = await import('./bridgeStt')
        if (stopped || usingLocal) return
        if (!(await bridgeSttAvailable())) return
        await switchToLocal()
      } catch {
        /* the browser recogniser stays */
      }
    })()
  }

  /**
 * Tear the recogniser down and build a fresh one, unconditionally.
 *
 * `running` is deliberately not consulted. Chrome can keep a dead session
 * marked as started: it accepts start(), never calls onstart, and never fires
 * onend. The old heartbeat waited for onend to schedule the rebuild, so one
 * wedged session left the microphone dead for the rest of the page while the
 * diagnostics still said the engine was up. That is the "he stopped listening"
 * failure, and it is exactly why the flag is cleared here instead of trusted.
 */
  const forceRestart = (reason: string) => {
    if (stopped || usingLocal) return
    diag.lastError = diag.lastError || reason
    if (startWatchdog) {
      clearTimeout(startWatchdog)
      startWatchdog = null
    }
    // Chrome throws InvalidStateError when start() lands on a session that is
    // still ending, so the rebuild waits one beat rather than racing the abort.
    abortRec()
    rec = null
    running = false
    diag.running = false
    reset()
    touch()
    setTimeout(() => {
      if (stopped || usingLocal || running) return
      spin()
    }, 300)
  }

  /** Local Whisper died or never really started — give the browser its ear back. */
  const revertToBrowser = () => {
    if (stopped) return
    try {
      localMic?.stop()
    } catch {
      /* noop */
    }
    localMic = null
    usingLocal = false
    // Only the heavy model needs a cooldown; the bridge costs one cheap
    // request, so it may be retried at once.
    localCooldownUntil = Date.now() + (fallbackEngine === 'whisper' ? 60000 : 0)
    diag.engine = 'browser'
    diag.running = false
    touch()
    if (!running) spin()
  }

  const spin = () => {
    if (stopped || running || usingLocal) return
    const self = new Ctor()
    rec = self
    self.continuous = true
    self.interimResults = true
    self.lang = lang
    self.onstart = () => {
      // A session that was already replaced must not speak for the new one.
      if (rec !== self) return
      running = true
      diag.running = true
      diag.sessions++
      stuckStarts = 0
      if (startWatchdog) {
        clearTimeout(startWatchdog)
        startWatchdog = null
      }
      touch()
    }
    self.onresult = onResult
    self.onerror = (ev: any) => {
      if (rec !== self) return
      // An abort we asked for is not an error, and must never be logged or
      // counted as evidence that the speech service is down.
      if (ev.error === 'aborted' && Date.now() - lastSelfAbort < 1500) {
        diag.lastError = ''
        return
      }
      diag.lastError = String(ev.error ?? '')
      diag.errorLog.push({ code: diag.lastError, at: Date.now() })
      if (diag.errorLog.length > 12) diag.errorLog.shift()
      if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
        stopped = true
        diag.running = false
        h.onError('Microphone access was refused - allow the mic in Chrome and reload.')
      } else if (ev.error === 'audio-capture') {
        h.onError('No microphone is reaching Chrome - check the input device.')
      } else if (ev.error === 'network') {
        void switchToLocal()
      } else if (ev.error === 'aborted') {
        // Chrome may abort SpeechRecognition repeatedly when the web speech service
        // is unavailable/blocked. That's a broken-STT signal (not silence). Fall back
        // to local Whisper only after a sustained failure with zero results.
        const abortedCount = diag.errorLog.filter((e) => e.code === 'aborted').length
        if (
          abortedCount >= 4 &&
          diag.results === 0 &&
          Date.now() - startedAt > 25000 &&
          !usingLocal &&
          !switchingLocal
        ) {
          void switchToLocal()
        }
      } else if (ev.error === 'no-speech') {
        // Silence/no-speech is normal. Do NOT switch to local Whisper here:
        // it triggers a heavy model download that can hang STT on some machines.
        // Heartbeat below handles the only real broken case (speech detected but no results).
      }
    }
    self.onend = () => {
      // A late onend from a session the heartbeat already replaced used to
      // clear the replacement's state and leave two recognisers competing.
      if (rec !== self) return
      running = false
      diag.running = false
      touch()
      rec = null
      if (!stopped && !usingLocal) setTimeout(spin, 80)
    }
    try {
      self.start()
    } catch {
      if (rec === self) {
        running = false
        rec = null
      }
      setTimeout(spin, 250)
    }

    // Chrome sometimes accepts start() and then never reports a session. The
    // loop used to wait for an onend that never came, so the microphone stayed
    // dead until a reload while every heartbeat looked normal. Tear the dead
    // instance down and, if it keeps happening, move to local Whisper.
    const mine = rec
    if (startWatchdog) clearTimeout(startWatchdog)
    startWatchdog = setTimeout(() => {
      startWatchdog = null
      if (stopped || usingLocal || running || rec !== mine) return
      stuckStarts++
      diag.stuckStarts = stuckStarts
      diag.lastError = 'start-timeout'
      abortRec()
      setTimeout(() => {
        if (stopped || usingLocal || running || rec !== mine) return
        rec = null
        spin()
      }, 600)
      if (stuckStarts >= 3 && Date.now() - startedAt > 10000) {
        stuckStarts = 0
        void switchToLocal()
      }
    }, 4000)
  }

  spin()
  // And ask, once, whether there is a better ear available.
  preferBridge()

  // A background tab is throttled by Chrome and its recognised session is often
  // dropped outright. Coming back to the window is the natural moment to make
  // sure the ear is open again instead of waiting for the heartbeat.
  function onVisible() {
    if (document.visibilityState !== 'visible' || stopped || usingLocal) return
    // Chrome suspends recognition while the page is hidden and often leaves a
    // session that looks alive but never produces another result. Coming back
    // to the window is the moment to make sure the ear is genuinely open — a
    // fresh session is cheap, and the alternative is a silent assistant.
    const fresh = Date.now() - lastAlive < 5000
    lastAlive = Date.now()
    setTimeout(() => {
      if (stopped || usingLocal) return
      if (running && fresh) return
      forceRestart('visible-restart')
    }, 600)
  }
  document.addEventListener('visibilitychange', onVisible)

  // The heartbeat. If nothing has been heard from the engine for a while it has
  // gone quiet on us â€” tear it down and build a fresh one.
  const health = setInterval(() => {
    if (stopped) return
    const idle = Date.now() - lastAlive
    diag.idleMs = idle
    // Chrome can accept the mic and still never return a transcript.
    // Only fall back to local Whisper when browser STT is clearly broken.
    // Case A: real speech detected but no transcript for long enough with repeated
    // no-speech signals. Case B: Chrome keeps aborting recognition with zero
    // results (web speech service unavailable). Plain silence must NOT trigger.
    if (micLevel() > 0.08) sawSpeech = true
    const age = Date.now() - startedAt
    const noResults = diag.results === 0
    const abortedCount = diag.errorLog.filter(e => e.code === 'aborted').length
    // Real speech and still not one transcript. Waiting for a run of
    // `no-speech` errors first never fired: Chrome can run for minutes on a
    // silent session and report nothing at all, which left the assistant deaf
    // with every diagnostic looking normal. The audio level is the evidence.
    const speechButNoText = sawSpeech && noResults && age > 20000
    const abortedNoText = noResults && abortedCount >= 4 && age > 25000
    if (!usingLocal && !switchingLocal && (speechButNoText || abortedNoText)) {
      diag.lastError = diag.lastError || 'switching-to-local-stt'
      void switchToLocal()
      return
    }
    if (usingLocal) {
      diag.running = Boolean(localMic?.live())
      // A fallback can fail after loading, or its audio graph can never come
      // up. Either way the browser recogniser still exists — fall back to it
      // rather than leaving the microphone silently dead.
      const stuck = Date.now() - localStartedAt > 8000 && !localMic?.live()
      if ((fallbackEngine === 'whisper' && localStatus() === 'error') || stuck) {
        revertToBrowser()
      }
      return
    }
    if (idle < 25000) return
    diag.restarts++
    // There is no sign of life from the recogniser. Rebuild it here rather than
    // waiting for an onend that a wedged session never sends.
    forceRestart('idle-restart')
  }, 5000)

  return {
    stop: () => {
      stopped = true
      clearInterval(health)
      clearSilence()
      assemble.cancel()
      localMic?.stop()
      diag.running = false
      if (startWatchdog) {
        clearTimeout(startWatchdog)
        startWatchdog = null
      }
      document.removeEventListener('visibilitychange', onVisible)
      abortRec()
    },
    live: () => (usingLocal ? Boolean(localMic?.live()) : running),
    setLanguage: (next: string) => {
      const wanted = /^(ur|ur-pk|urdu)$/i.test(next)
        ? 'ur-PK'
        : /^(en|en-gb|english|roman)$/i.test(next)
          ? 'en-GB'
          : next
      if (wanted === lang) return
      lang = wanted
      touch()
      if (usingLocal) {
        // The local recorder reads `lang` through a getter â€” no restart needed.
        reset()
        return
      }
      abortRec()
      rec = null
      running = false
      diag.running = false
      reset()
      setTimeout(() => {
        if (!stopped && !usingLocal) spin()
      }, 300)
    },
  }
}
