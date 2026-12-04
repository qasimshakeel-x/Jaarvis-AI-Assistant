import { useEffect, useRef } from 'react'
import { Scene } from './scene/Scene'
import { Hud } from './ui/Hud'
import { Boot } from './ui/Boot'
import { Ignition } from './ui/Ignition'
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
  connectedLabels,
  sendDiag,
} from './lib/brain'
import { startAnalyser, micLevel } from './lib/audio'

/**
 * The conversation.
 *
 * This used to be a sequential loop — greet, await a capture, await an answer,
 * repeat — with the microphone opened and closed around each step. That shape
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
const BOOT_MS = Number(import.meta.env.VITE_BOOT_MS) || 9200

/** Diagnostics are read by unauthenticated /health — keep transcripts out. */
const safeDiag = (v: unknown) =>
  v && typeof v === 'object'
    ? Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .filter(([k]) => !/text|heard|transcript|phrase/i.test(k))
          .slice(0, 24),
      )
    : null

/** crypto.randomUUID needs a secure context, which a LAN address over plain
 *  http is not. Not worth failing a whole turn over an id. */
const newId = () =>
  globalThis.crypto?.randomUUID?.() ??
  `id${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`

/** The same mishearings voice.ts accepts for the wake word — otherwise a turn
 *  that woke him as "travis" gets that word sent on to the model as a question. */
const NAME = '(?:jarvis|jarvys|jervis|travis|jarviss|java\'s|jarv|جارویس|جاروس)'
const ADDRESS = '(?:hello|wake\\s*up|wakeup|hey|hi|ok|okay|yo|suno|sun|jago|jag|are|bhai)?'
/** A bare vocative — "Jarvis", "hello jarvis" — with nothing asked. */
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
            // The answer arriving is what ends the tool phase — a timer would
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
          // Say something the moment work starts — a tool can take ten seconds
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
    switch (store.getState().phase) {
      case 'offline':
      case 'boot':
        return 'deaf'
      case 'dormant':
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
    if (trailing) {
      void respond(trailing)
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
    if (phase === 'offline' || phase === 'boot' || phase === 'dormant') return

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
    if (s.error === 'No microphone is reaching Chrome — check the input device.') {
      s.setError(null)
    }
  }

  const onUtterance = (text: string) => {
    clearRecoveredMicError()
    const phase = store.getState().phase
    if (phase === 'offline' || phase === 'boot' || phase === 'dormant') return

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
      // moment — and with the flag still latched the ignition button was dead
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

    // Move to boot FIRST. Audio unlock must never gate the voice loop: on a
    // cold start (no click) Chrome can leave AudioContext.resume() pending
    // indefinitely, which previously left the app on INITIALISE forever with
    // no error and a dead recogniser. The mic uses SpeechRecognition, not the
    // AudioContext, so listening works even before audio is unlocked.
    s.setPhase('boot')
    void sfx.unlockAudio()
    sfx.play('boot')
    // The score. Non-blocking for the same reason.
    music.enable()
    music.playBoot()
    music.startAmbient()

    watchServers((servers) => store.getState().setConnected(servers))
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
    // to the socket — so a drop silently wipes his memory while the transcript
    // on screen still shows it. Better to say so than to let him quietly forget.
    watchConnection((state) => {
      if (state === 'lost') {
        store.getState().setError('Bridge connection lost — reconnecting.')
      } else if (state === 'reconnected') {
        store
          .getState()
          .setError('Bridge reconnected. The previous conversation was not kept.')
      }
    })
    const warming = warm().catch((err: Error) => s.setError(err.message))

    // Long enough for the four-beat start-up sequence in Boot.tsx to play —
    // status bar, rings, suit schematic, reactor power-up — before the live
    // interface takes over. Kept a touch under the boot cue so the music is
    // still rising as the reactor lands.
    await new Promise((r) => setTimeout(r, BOOT_MS)) // boot sequence
    await warming
    store.getState().setConnected(connectedLabels())

    // The analyser is what makes the reactor pulse with your voice. It needs a
    // getUserMedia stream; speech recognition does not, and gets its own. So a
    // failure here costs the animation and nothing else — saying "voice input
    // is unavailable" was both alarming and untrue.
    try {
      await startAnalyser()
    } catch {
      console.warn(
        '[jarvis] no microphone stream — the reactor will not pulse with your ' +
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
    })

    store.getState().setPhase('dormant')
  }

  // The ignition screen exists only to let the browser grant microphone access
  // once. After that the wake phrase is the only way in.

  // If Chrome already has microphone permission (it does after the first
  // successful run), skip the ignition screen entirely.
  useEffect(() => {
    if (store.getState().phase !== 'offline') return
    let cancelled = false
    const autoStart = async () => {
      // Try unconditionally. permissions.query() reports "prompt" in several
      // Chrome builds even when the mic is usable, and waiting for "granted"
      // left the app sitting on the ignition screen with a dead voice loop.
      // getUserMedia itself asks for permission when needed; if it is refused,
      // powerOn falls back to the ignition button.
      if (!cancelled) void powerOn()
    }
    void autoStart()
    return () => {
      cancelled = true
    }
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
      <Ignition onStart={() => void powerOn()} />
    </>
  )
}
