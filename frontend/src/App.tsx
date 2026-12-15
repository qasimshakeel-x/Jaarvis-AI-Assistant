import { useEffect, useRef } from 'react'
import { Scene } from './scene/Scene'
import { Hud } from './ui/Hud'
import { Boot } from './ui/Boot'
import { Diagnostics } from './ui/Diagnostics'
import { Confirm } from './ui/Confirm'
import { useStore } from './store'
import { startVoice, type Voice, type VoiceMode } from './lib/voice'
import { createSpeaker, currentVoiceName } from './lib/tts'
import * as sfx from './lib/sfx'
import * as music from './lib/music'
import * as hands from './lib/hands'
import { forTool, attention } from './lib/fillers'
import {
  ask,
  warm,
  interrupt,
  watchServers,
  watchPanels,
  watchBlades,
  watchUi,
  watchConnection,
  watchSessionLost,
  connectedLabels,
  sendDiag,
} from './lib/brain'
import { hasPendingConfirm } from './lib/bridge'
import { getMic, startAnalyser, micLevel } from './lib/audio'

/**
 * The conversation.
 *
 * This used to be a sequential loop â€” greet, await a capture, await an answer,
 * repeat â€” with the microphone opened and closed around each step. That shape
 * cannot be interrupted: while it is awaiting the answer, nothing is listening,
 * so there is no way for the user to get a word in.
 *
 * It is an event machine now. The voice loop runs continuously and pushes
 * events at us; every one of them is legal in every phase. Saying anything at
 * all stops him talking, and whatever you say next becomes the new turn.
 */

/** How long to wait for someone to start speaking after he wakes. Generous:
 *  people say his name and *then* think about what they wanted. */
const AWAIT_SPEECH_MS = 14000

/** After an answer, how long the mic stays open for a follow-up before he
 *  drops back to standby. Long enough that you don't have to say the name
 *  again to continue a thought. */
const FOLLOW_UP_MS = 11000

/** Boot animation length; configurable for faster restarts. */
const BOOT_MS = Number(import.meta.env.VITE_BOOT_MS) || 3500

/** Diagnostics are read by unauthenticated /health â€” keep transcripts out. */
/**
 * Speech text never reaches /health: it has no authentication.
 *
 * The old filter looked only at the top level, and the text sits one level
 * down — `voice.holding` is the last transcript and `tts.lastText` the last
 * sentence spoken. Both were published. The same key rule now applies at every
 * depth, with depth and length caps so nothing large can ride along.
 */
const PRIVATE_KEY = /text|transcript|phrase|holding/i

const scrub = (value: unknown, depth = 0): unknown => {
  if (depth > 3 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.slice(0, 24).map((item) => scrub(item, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (PRIVATE_KEY.test(key)) continue
    out[key] = scrub(item, depth + 1)
  }
  return out
}

const safeDiag = (v: unknown) =>
  v && typeof v === 'object' ? (scrub(v) as Record<string, unknown>) : null

/** crypto.randomUUID needs a secure context, which a LAN address over plain
 *  http is not. Not worth failing a whole turn over an id. */
const newId = () =>
  globalThis.crypto?.randomUUID?.() ??
  `id${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`

/** The same mishearings voice.ts accepts for the wake word â€” otherwise a turn
 *  that woke him as "travis" gets that word sent on to the model as a question. */
const NAME =
  '(?:jarvis|jarvys|jervis|travis|jarviss|java\'s|jarv|harvis|harvest|javis|charvis|darvis|jarvus|jerves|jarvais|jarves|chavis|جارویس|جاروس)'
const ADDRESS = '(?:hello|wake\\s*up|wakeup|hey|hi|ok|okay|yo|suno|sun|jago|jag|are|bhai)?'
/** A bare vocative â€” "Jarvis", "hello jarvis" â€” with nothing asked. */
const BARE_NAME = new RegExp(`^${ADDRESS}\\s*${NAME}[\\s,.!?]*$`, 'i')
/** A leading vocative on a real command: "Jarvis, what's the weather". */
const LEADING_NAME = new RegExp(`^${ADDRESS}\\s*${NAME}(?![a-z])[\\s,.:!?-]*`, 'i')
/** Voice-only shutdown phrase, in all three languages. */
const SLEEP = /\b(?:sleep|bye|goodbye|good\s*night|shut\s*down|power\s*down|stand\s*down|so\s*jao|so\s*jaa|sone\s*do|allah\s*hafiz|khuda\s*hafiz)\b|سو\s*جاؤ|اللہ\s*حافظ|خدا\s*حافظ/i

export default function App() {
  const store = useStore
  const speaker = useRef<ReturnType<typeof createSpeaker> | null>(null)
  const voice = useRef<Voice | null>(null)

  /**
   * Monotonic turn counter. Every await in a turn checks it on the way out:
   * if it has moved, that turn was superseded by a barge-in and must not touch
   * the phase, the speaker, or the busy state on its way to the floor.
   */
  const turn = useRef(0)
  const booting = useRef(false)
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // -- helpers --------------------------------------------------------------

  const clearIdle = () => {
    if (idleTimer.current) clearTimeout(idleTimer.current)
    idleTimer.current = null
  }

  const silence = () => {
    speaker.current?.cancel()
    speaker.current = null
  }

  const goDormant = () => {
    clearIdle()
    silence()
    turn.current++
    const s = store.getState()
    s.setCaption('')
    s.setActiveTool(null)
    music.working(false)
    music.duck(false)
    sfx.duck(false)
    s.setPhase('dormant')
  }

  /** Voice-only stand-down: stops whatever he is doing but keeps the wake
   *  ear open, so "hello jarvis" / "wake up jarvis" brings him straight back. */
  const goSleep = () => {
    const s = store.getState()
    turn.current++
    interrupt()
    goDormant()
    s.setCaption('')
    const bye = createSpeaker()
    speaker.current = bye
    bye.say('Standing by, sir. Say hello Jarvis when you need me.')
    void bye.end()
  }

  /** Open the mic and wait. `window` is how long before he gives up. */
  const listen = (window: number) => {
    clearIdle()
    const s = store.getState()
    s.setCaption('')
    s.setPhase('listening')
    sfx.play('listen')
    idleTimer.current = setTimeout(goDormant, window)
  }

  // -- one turn -------------------------------------------------------------

  const respond = async (said: string): Promise<void> => {
    const mine = ++turn.current
    const stale = () => mine !== turn.current

    clearIdle()
    const s = store.getState()
    // Last turn's panels and blades go now, before the new answer starts
    // putting its own up. Anything the model marked sticky survives.
    s.clearPanels()
    s.clearBlades()
    s.setCaption('')
    s.pushTurn({ id: newId(), role: 'user', text: said })
    s.setPhase('thinking')

    const spk = createSpeaker()
    speaker.current = spk
    sfx.duck(true)
    music.duck(true)

    const turnId = newId()
    let started = false
    let filled = false

    try {
      await ask(said, {
        onText: (delta) => {
          if (stale()) return
          if (!started) {
            started = true
            store.getState().setPhase('speaking')
            // The answer arriving is what ends the tool phase â€” a timer would
            // clear the readout while a slow tool was still running.
            store.getState().setActiveTool(null)
            music.working(false)
            store.getState().pushTurn({ id: turnId, role: 'jarvis', text: '' })
          }
          store.getState().appendToLastTurn(delta)
          spk.push(delta)
        },
        onTool: (name) => {
          if (stale()) return
          // Only claim the tooling phase while he has nothing to say yet.
          // Setting it unconditionally pinned the machine in 'tooling' for the
          // rest of any answer that called a tool after it started talking,
          // which also broke the reactor's lip-sync for the remainder.
          if (!started) store.getState().setPhase('tooling')
          store.getState().setActiveTool(name)
          sfx.play('tool')
          music.working(true)
          // Say something the moment work starts â€” a tool can take ten seconds
          // and silence that long reads as a crash. Once per turn only; a
          // chain of five tools shouldn't produce five apologies.
          if (!filled && !started) {
            filled = true
            spk.say(forTool(name))
          }
        },
      })

      if (stale()) return

      await spk.end()
      if (stale()) return
      sfx.play('done')
    } catch (err) {
      if (stale()) return
      console.error(err)
      sfx.play('error')
      store
        .getState()
        .setError(err instanceof Error ? err.message : 'Something went wrong.')
    } finally {
      if (!stale()) {
        speaker.current = null
        sfx.duck(false)
        music.duck(false)
        store.getState().setActiveTool(null)
        music.working(false)
        // Stay open. Having to say his name again to add one more sentence is
        // the difference between a conversation and a vending machine.
        listen(FOLLOW_UP_MS)
      }
    }
  }

  // -- voice events ---------------------------------------------------------

  /** What the voice loop should do with what it hears, derived from phase. */
  const mode = (): VoiceMode => {
    // A permission request is open: accept short answers ("yes", "no", "haan")
    // instead of dropping them as fragments while the answer is still playing.
    if (hasPendingConfirm()) return 'command'
    switch (store.getState().phase) {
      case 'offline':
      case 'boot':
        return 'deaf'
      case 'dormant':
        // Standby: only wake word activates Jarvis.
        return 'wake'
      case 'waking':
      case 'listening':
        return 'command'
      default:
        return 'guard' // thinking, tooling, speaking
    }
  }

  const onWake = (trailing: string) => {
    const phase = store.getState().phase
    if (phase === 'offline' || phase === 'boot') return

    if (SLEEP.test(trailing)) {
      goSleep()
      return
    }

    store.getState().setError(null)
    sfx.play('wake')

    // "Jarvis, what's happening in AI this week" in one breath. Waiting for a
    // greeting he didn't need is the most common way an assistant wastes time.
    // The name is still stripped here: a transcript that is only the name (or
    // "hello Jarvis") must greet, not send "Hello Jarvis." to the model as a
    // question.
    const said = trailing.replace(LEADING_NAME, '').trim()
    if (said) {
      void respond(said)
      return
    }

    store.getState().setPhase('waking')

    // Answer to his name. Deliberately NOT awaited any more: the microphone is
    // already open and the echo filter knows his voice, so the user can talk
    // straight over the greeting instead of waiting it out.
    const greeting = createSpeaker()
    speaker.current = greeting
    greeting.say(attention())
    void greeting.end()

    listen(AWAIT_SPEECH_MS)
  }

  /**
   * Someone started talking. This is the whole point of the rewrite: he stops,
   * immediately, whatever he was doing.
   */
  const onSpeechStart = () => {
    clearIdle()
    const phase = store.getState().phase
    if (phase === 'offline' || phase === 'boot') return

    const wasBusy =
      phase === 'thinking' || phase === 'tooling' || phase === 'speaking'

    silence()
    if (wasBusy) {
      // Abandon the answer in flight. The turn counter moves in respond()'s
      // replacement; bumping it here covers the case where nothing replaces it.
      turn.current++
      interrupt()
      store.getState().setActiveTool(null)
      music.working(false)
      sfx.duck(false)
      music.duck(false)
    }
    store.getState().setPhase('listening')
  }

  const clearRecoveredMicError = () => {
    const s = store.getState()
    if (
      s.error === 'No microphone is reaching Chrome â€” check the input device.' ||
      s.error?.startsWith('Speech service is unreachable')
    ) {
      s.setError(null)
    }
  }

  const onUtterance = (text: string) => {
    clearRecoveredMicError()
    const phase = store.getState().phase
    if (phase === 'offline' || phase === 'boot') return

    // The permission modal listens for this and can consume a spoken approval
    // before it is mistaken for a new question. Detail is mutated synchronously
    // by the listener, so no await is needed here.
    const spoken = { text, consumed: false }
    window.dispatchEvent(new CustomEvent('jarvis:utterance', { detail: spoken }))
    if (spoken.consumed) return

    if (SLEEP.test(text)) {
      goSleep()
      return
    }

    // Recognise spoken Urdu with the Urdu model as soon as the user asks for
    // it (or writes in Urdu script). The bridge answers every Urdu input in
    // proper Urdu script, which the neural Urdu voice reads naturally.
    if (/[\u0600-\u06FF]/.test(text) ||
        /\burdu\s*(?:mein|main)?\s*(?:jawab|answer|reply|bolo|speak|batao|batayein)\b/i.test(text)) {
      voice.current?.setLanguage('ur-PK')
    } else if (/^\s*(?:english|angrezi)\s+(?:mode|please|karo|kar do)?\s*$/i.test(text)) {
      voice.current?.setLanguage('en-GB')
    }

    // Speech-recognition language can also be changed by voice. English mode
    // covers Roman Urdu; Urdu mode recognises spoken Urdu in its own script.
    if (
      /\b(?:urdu\s*mode|urdu\s*on|english\s*mode|english\s*on|roman\s*urdu)\b/i.test(text) ||
      /اردو\s*موڈ|انگریزی\s*موڈ/.test(text)
    ) {
      const toUrdu = /urdu|اردو/i.test(text)
      voice.current?.setLanguage(toUrdu ? 'ur-PK' : 'en-GB')
      const spk = createSpeaker()
      spk.say(toUrdu ? 'اردو موڈ آن ہے، سر۔' : 'English mode on, sir.')
      void spk.end()
      listen(AWAIT_SPEECH_MS)
      return
    }

    // People keep using his name as a vocative once they're already talking to
    // him. Strip it rather than sending "jarvis" to the model as a question.
    if (BARE_NAME.test(text)) {
      listen(AWAIT_SPEECH_MS)
      return
    }
    const said = text.replace(LEADING_NAME, '').trim()
    if (!said) {
      listen(AWAIT_SPEECH_MS)
      return
    }

    void respond(said)
  }

  const onPartial = (text: string) => {
    clearRecoveredMicError()
    store.getState().setCaption(text)
  }

  const onVoiceError = (message: string) => {
    store.getState().setError(message)
  }

  const onVoiceRecovery = () => {
    const error = store.getState().error
    if (
      error?.startsWith('Speech service is unreachable - switching to local listening.') ||
      error?.startsWith('Microphone access denied') ||
      error?.startsWith('No microphone available') ||
      error?.startsWith('Microphone permission timed out')
    ) {
      store.getState().setError(null)
    }
  }

  // -- power on -------------------------------------------------------------

  const powerOn = async () => {
    // The phase only moves after the first await, so without this guard a
    // repeated ignition could boot twice and arm two voice loops.
    if (booting.current) return
    booting.current = true

    try {
      await ignite()
    } catch (err) {
      // The guard must not outlive a failed boot. Audio unlock can be refused,
      // the microphone prompt dismissed, the bridge unreachable at the wrong
      // moment â€” and with the flag still latched the ignition button was dead
      // for the rest of the page, recoverable only by reloading. Reset it and
      // put the button back so the user can simply press it again.
      booting.current = false
      console.error('[jarvis] power-up failed:', err)
      store.getState().setPhase('offline')
      store
        .getState()
        .setError(
          err instanceof Error
            ? `Power-up failed: ${err.message}`
            : 'Power-up failed. Click to try again.',
        )
    }
  }

  const ignite = async () => {
    const s = store.getState()
    // Paint the boot sequence straight away. It used to wait for the microphone
    // permission prompt before the screen moved at all, which read as a freeze.
    s.setPhase('boot')

    // Get microphone permission INSIDE the user-gesture call stack (the
    // INITIALISE click). Await it before anything else so the browser prompt is
    // tied to the click and we don't fall into a stuck boot with a dead mic.
    try {
      await Promise.race([
        getMic(),
        new Promise<never>((_, rej) =>
          setTimeout(
            () =>
              rej(
                new Error(
                  'Microphone permission timed out. Allow mic in browser site settings (lock icon) then click INITIALISE again.',
                ),
              ),
            15000,
          ),
        ),
      ])
    } catch (err) {
      // Do not abort the boot. A dismissed prompt, or a mic prompt that collided
      // with the camera prompt the face gate had just shown, used to strand the
      // whole page on OFFLINE with no way back but a reload — and a reload means
      // another face scan. The voice loop retries the mic on its own; the rest
      // of the interface is perfectly usable meanwhile.
      console.warn('[jarvis] microphone not available yet:', err)
      s.setError(
        err instanceof Error
          ? err.message
          : 'Microphone access is required.',
      )
    }

    // Move to boot after mic permission is granted.
    s.setPhase('boot')
    void sfx.unlockAudio()
    sfx.play('boot')
    // The score. Non-blocking for the same reason.
    music.enable()
    music.playBoot()
    music.startAmbient()

    watchServers((servers) => {
      const s = store.getState()
      // The socket is answering again, so a connection complaint that was set
      // while it was down is stale. It used to sit in the HUD for the life of
      // the page, reading as a fault that never went away.
      if (
        s.error?.startsWith('Bridge connection lost') ||
        s.error?.startsWith('Bridge reconnected') ||
        s.error?.startsWith('Cannot reach the bridge')
      ) {
        s.setError(null)
      }
      s.setConnected(servers)
    })
    watchPanels((panel) => store.getState().pushPanel(panel))
    watchBlades((blade) => store.getState().pushBlade(blade))

    // The interface is JARVIS's to drive. These arrive out of band, pushed
    // mid-turn the way panels are, so a command can retint the reactor or put
    // something into orbit while he is still speaking the sentence about it.
    watchUi((op, args) => {
      const s = store.getState()
      const a = (args ?? {}) as Record<string, never>
      switch (op) {
        case 'patch':
          s.applyUi(args)
          break
        case 'orbit':
          if (a.action === 'add') s.addOrbit(args)
          else if (a.action === 'remove') s.removeOrbit(String(a.id))
          else s.clearOrbits()
          break
        case 'effect':
          s.fireEffect(a.kind)
          break
        case 'reset':
          s.resetUi()
          break
        case 'screen':
          s.clearScreen(a.what ?? 'all')
          break
        default:
          console.warn('[jarvis] unknown ui op:', op, args)
      }
    })
    // In bridge mode the conversation lives in the agent session, which is tied
    // to the socket â€” so a drop silently wipes his memory while the transcript
    // on screen still shows it. Better to say so than to let him quietly forget.
    watchConnection((state) => {
      if (state === 'lost') {
        store.getState().setError('Bridge connection lost â€” reconnecting.')
      } else if (state === 'reconnected') {
        store
          .getState()
          .setError('Bridge reconnected. The previous conversation was not kept.')
      }
    })
    // A rejected socket is not a dead bridge. Say what actually happened and
    // what fixes it, instead of leaving "reconnecting" on screen for ever.
    watchSessionLost(() => {
      store
        .getState()
        .setError(
          'Your face session ended (the bridge restarted or the scan expired). Reload the page to scan again.',
        )
    })
    const warming = warm().catch((err: Error) => s.setError(err.message))

    // Long enough for the four-beat start-up sequence in Boot.tsx to play â€”
    // status bar, rings, suit schematic, reactor power-up â€” before the live
    // interface takes over. Kept a touch under the boot cue so the music is
    // still rising as the reactor lands.
    await new Promise((r) => setTimeout(r, BOOT_MS)) // boot sequence
    await warming
    store.getState().setConnected(connectedLabels())

    // The analyser is what makes the reactor pulse with your voice. It needs a
    // getUserMedia stream; speech recognition does not, and gets its own. So a
    // failure here costs the animation and nothing else â€” saying "voice input
    // is unavailable" was both alarming and untrue.
    try {
      await startAnalyser()
    } catch {
      console.warn(
        '[jarvis] no microphone stream â€” the reactor will not pulse with your ' +
          'voice. Speech recognition is unaffected.',
      )
    }

    store.getState().setVoice(currentVoiceName())

    // One voice loop, started once, running until the page closes.
    voice.current = await startVoice({
      mode,
      onWake,
      onSpeechStart,
      onPartial,
      onUtterance,
      onError: onVoiceError,
      onRecovery: onVoiceRecovery,
    })

    // After boot go to standby. Wake with "wake up Jarvis" / "hello Jarvis".
    goDormant()
    const greeting = createSpeaker()
    speaker.current = greeting
    greeting.say('Standing by, sir. Say wake up Jarvis when you need me.')
    void greeting.end()
  }

  // If auto-start was refused (autoplay policy, a dismissed mic prompt, or the
  // bridge still booting), the first click anywhere retries once. Without this
  // an offline phase was terminal until a full page reload.
  useEffect(() => {
    const retry = () => {
      if (store.getState().phase === 'offline') void powerOn()
    }
    window.addEventListener('pointerdown', retry, { once: true })
    window.addEventListener('keydown', retry, { once: true })
    return () => {
      window.removeEventListener('pointerdown', retry)
      window.removeEventListener('keydown', retry)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Auto-start after face auth (no mic-click UI). The launcher opens Chrome with
  // mic-permission flags; on normal browsers we still attempt and surface errors.
  useEffect(() => {
    if (store.getState().phase !== 'offline') return
    let cancelled = false
    const t = setTimeout(() => { if (!cancelled) void powerOn() }, 150)
    return () => { cancelled = true; clearTimeout(t) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Read-only live telemetry. Lets the local brain's /health answer the three
  // questions that always come up: is the mic producing transcripts, is TTS
  // speaking, and is the bridge answering. No key, no UI, no turn is involved.
  useEffect(() => {
    const id = setInterval(() => {
      const w = window as unknown as Record<string, unknown>
      sendDiag({
        phase: store.getState().phase,
        micLevel: micLevel(),
        voice: safeDiag(w.__voice),
        tts: safeDiag(w.__tts),
        localStt: safeDiag(w.__localStt),
        visibility: document.visibilityState,
        at: Date.now(),
      })
    }, 1500)
    return () => clearInterval(id)
  }, [])

  // -- level pump -----------------------------------------------------------

  useEffect(() => {
    let raf = 0

    const pump = () => {
      const st = store.getState()
      // While speaking, follow JARVIS's own output rather than the mic, so the
      // orb lip-syncs instead of reacting to room noise.
      const lvl =
        st.phase === 'speaking' && speaker.current
          ? speaker.current.level()
          : micLevel()
      st.setLevel(lvl)
      raf = requestAnimationFrame(pump)
    }
    pump()

    return () => {
      cancelAnimationFrame(raf)
      clearIdle()
      voice.current?.stop()
      speaker.current?.cancel()
      // The camera must not outlive the page that turned it on.
      hands.disableHands()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <>
      <Scene />
      <Hud />
      <Boot />
      <Diagnostics />
      <Confirm />
    </>
  )
}
