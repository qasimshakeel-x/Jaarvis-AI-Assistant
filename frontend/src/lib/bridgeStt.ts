import { BRIDGE_HTTP_URL } from '../config'
import { getMic } from './audio'
import { shouldFallbackToLocalStt } from './voicePolicy'

/**
 * Speech recognition through the bridge.
 *
 * The browser's own Web Speech API cannot be relied on: on some networks the
 * Google speech service is unreachable, with a camera stream open Chrome can
 * return nothing or the wrong words, and in a background tab it simply stops.
 * All three fail silently, which is how JARVIS ends up parked on standby.
 *
 * So the microphone stream from `audio.ts` is captured here, and the words are
 * read by the bridge (Groq Whisper) — the same free account that answers the
 * questions. `getUserMedia` works in every browser, while a camera is open and
 * in a hidden tab, so this one path behaves the same everywhere.
 *
 * The stream is cut into utterances by an energy gate. Frames are kept in a
 * short pre-roll as well, because a gate that starts recording on the first
 * loud frame always loses the first syllable — and the first syllable is
 * usually his name. Audio leaves as 16 kHz mono WAV, which every browser can
 * produce and every speech API accepts.
 */

const STT_URL = `${BRIDGE_HTTP_URL}/stt`

/** Above this the room counts as speech. A quiet room sits near zero; a voice
 *  reaches this in its first syllable. */
const START_RMS = 0.012
/** Once recording, a softer tail still belongs to the sentence. */
const CONTINUE_RMS = 0.008
/** Quiet this long ends the utterance. */
const SILENCE_MS = 850
/** Anything shorter is a click, a cough, or a door. */
const MIN_SPEECH_MS = 300
/** A single utterance is never longer than this; the rest is a new one. */
const MAX_SPEECH_MS = 12000
/** Audio kept from before the gate opened. The first word lives here. */
const PRE_ROLL_MS = 320
/**
 * Frames that must actually be loud before a clip is sent.
 *
 * Without this, a fan or a keyboard is enough to upload half a second of
 * silence — and Whisper does not return nothing for silence, it invents a
 * polite sentence ("Thank you." is the usual one). Every one of those is a
 * wasted request and a false transcript.
 */
const MIN_VOICE_FRAMES = 4
/** Consecutive failed transcriptions before the ear is handed back. */
const FAILURES_BEFORE_REVERT = 3

export const bridgeSttDiag = {
  status: 'idle' as 'idle' | 'ready' | 'error',
  error: '',
  utterances: 0,
  lastText: '',
  roundTripMs: 0,
  failures: 0,
  /** Shape of the last clip, for tuning the gate: loudness and voiced time. */
  lastMaxRms: 0,
  lastVoiceFrames: 0,
  lastDurationMs: 0,
  /** Clips rejected before upload, and why. */
  skipped: 0,
  lastSkip: '',
  recent: [] as string[],
}

if (typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).__bridgeStt = bridgeSttDiag
}

export type BridgeMic = {
  stop: () => void
  live: () => boolean
}

/** True when the bridge has a key it can transcribe with. */
export async function bridgeSttAvailable(): Promise<boolean> {
  try {
    const response = await fetch(STT_URL, { cache: 'no-store' })
    if (!response.ok) return false
    const data = (await response.json()) as { available?: boolean }
    return data.available === true
  } catch {
    return false
  }
}

/** Linear resample to the 16 kHz mono Whisper is trained on. */
function to16k(input: Float32Array, sampleRate: number): Float32Array {
  if (sampleRate === 16000) return input
  const ratio = sampleRate / 16000
  const out = new Float32Array(Math.max(1, Math.floor(input.length / ratio)))
  for (let i = 0; i < out.length; i++) {
    const at = i * ratio
    const a = Math.floor(at)
    const b = Math.min(a + 1, input.length - 1)
    out[i] = input[a] + (input[b] - input[a]) * (at - a)
  }
  return out
}

/** 16-bit PCM WAV. Every browser can build it and every speech API reads it. */
function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2)
  const view = new DataView(buffer)
  const write = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
  }
  const dataSize = samples.length * 2
  write(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  write(8, 'WAVE')
  write(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  write(36, 'data')
  view.setUint32(40, dataSize, true)
  let offset = 44
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true)
    offset += 2
  }
  return new Blob([buffer], { type: 'audio/wav' })
}

/**
 * Capture utterances from the shared microphone and hand each transcript over.
 * `live()` stays true only while the audio graph is genuinely running, so the
 * caller's heartbeat can tell a broken engine from a quiet room.
 */
export function startBridgeMic(
  onUtterance: (text: string) => void,
  getLang: () => string,
  onError: (message: string) => void,
  onProviderLimit: () => void,
): BridgeMic {
  let stopped = false
  let stream: MediaStream | null = null
  let ctx: AudioContext | null = null
  let node: ScriptProcessorNode | null = null
  let sink: GainNode | null = null
  let recording = false
  let preRoll: Float32Array[] = []
  let preRollSamples = 0
  let chunks: Float32Array[] = []
  let recordedSamples = 0
  let recordingSince = 0
  let lastVoice = 0
  let voiceFrames = 0
  let maxRms = 0
  let failures = 0

  const resumeAudio = () => {
    if (stopped || ctx?.state !== 'suspended') return
    void ctx.resume().catch((err: unknown) => {
      console.warn('[jarvis] bridge speech audio could not resume:', err)
    })
  }

  const send = async (audio: Blob, durationMs: number) => {
    try {
      const started = performance.now()
      const lang = getLang()
      const response = await fetch(`${STT_URL}?lang=${encodeURIComponent(lang)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: audio,
        cache: 'no-store',
      })
      if (shouldFallbackToLocalStt(response.status)) {
        failures++
        bridgeSttDiag.failures = failures
        bridgeSttDiag.error = 'speech provider rate limit reached'
        bridgeSttDiag.status = 'error'
        console.warn('[jarvis] bridge speech provider rate limit reached')
        stop()
        onError('Bridge STT reached its provider rate limit — switching to local speech recognition.')
        onProviderLimit()
        return
      }
      if (!response.ok) throw new Error(`speech service returned ${response.status}`)
      const data = (await response.json()) as { text?: string }
      const text = String(data.text ?? '').replace(/\s+/g, ' ').trim()
      bridgeSttDiag.roundTripMs = Math.round(performance.now() - started)
      bridgeSttDiag.status = 'ready'
      bridgeSttDiag.error = ''
      failures = 0
      bridgeSttDiag.failures = 0
      if (!text || stopped) return
      bridgeSttDiag.utterances++
      bridgeSttDiag.lastText = text
      bridgeSttDiag.recent.push(text)
      if (bridgeSttDiag.recent.length > 8) bridgeSttDiag.recent.shift()
      onUtterance(text)
    } catch (err) {
      failures++
      bridgeSttDiag.failures = failures
      bridgeSttDiag.error = err instanceof Error ? err.message : String(err)
      console.warn('[jarvis] bridge speech failed:', bridgeSttDiag.error, `(${durationMs}ms of audio)`)
      if (failures >= FAILURES_BEFORE_REVERT) {
        // Every utterance is failing, so this engine is not going to work.
        // Stopping makes live() false and the caller's heartbeat hands the
        // microphone back to the browser recogniser.
        bridgeSttDiag.status = 'error'
        onError('Speech-to-text on the bridge is not responding — using the browser instead.')
        stop()
      }
    }
  }

  const finish = () => {
    if (!recording) return
    recording = false
    const parts = chunks
    chunks = []
    const sampleRate = ctx?.sampleRate ?? 48000
    const durationMs = Math.round((recordedSamples / sampleRate) * 1000)
    recordedSamples = 0
    bridgeSttDiag.lastDurationMs = durationMs
    bridgeSttDiag.lastMaxRms = Number(maxRms.toFixed(3))
    bridgeSttDiag.lastVoiceFrames = voiceFrames
    const reason = !parts.length
      ? 'no-audio'
      : durationMs < MIN_SPEECH_MS
        ? 'too-short'
        : voiceFrames < MIN_VOICE_FRAMES
          ? 'no-voice'
          : ''
    if (reason) {
      bridgeSttDiag.skipped++
      bridgeSttDiag.lastSkip = reason
      return
    }
    const merged = new Float32Array(parts.reduce((n, c) => n + c.length, 0))
    let at = 0
    for (const part of parts) {
      merged.set(part, at)
      at += part.length
    }
    void send(encodeWav(to16k(merged, sampleRate), 16000), durationMs)
  }

  const pump = (event: AudioProcessingEvent) => {
    if (stopped) return
    const input = event.inputBuffer.getChannelData(0)
    const frame = new Float32Array(input.length)
    frame.set(input)
    let sum = 0
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i]
    const rms = Math.sqrt(sum / frame.length)
    const now = performance.now()

    if (!recording) {
      if (rms > START_RMS) {
        // The pre-roll is the syllable that opened the gate.
        recording = true
        recordingSince = now
        lastVoice = now
        voiceFrames = 1
        maxRms = rms
        chunks = [...preRoll, frame]
        recordedSamples = preRollSamples + frame.length
        preRoll = []
        preRollSamples = 0
        return
      }
      preRoll.push(frame)
      preRollSamples += frame.length
      const maxSamples = Math.ceil(((ctx?.sampleRate ?? 48000) * PRE_ROLL_MS) / 1000)
      while (preRollSamples > maxSamples && preRoll.length > 1) {
        const oldest = preRoll.shift()
        if (!oldest) break
        preRollSamples -= oldest.length
      }
      return
    }

    chunks.push(frame)
    recordedSamples += frame.length
    if (rms > maxRms) maxRms = rms
    if (rms > CONTINUE_RMS) lastVoice = now
    if (rms > START_RMS) voiceFrames++
    if (now - lastVoice > SILENCE_MS || now - recordingSince > MAX_SPEECH_MS) finish()
  }

  const begin = async () => {
    try {
      // The app's one microphone stream. Opening a second one drops the first
      // and kills the analyser and the browser recogniser with it.
      stream = await getMic()
      if (stopped) return
      ctx = new AudioContext()
      window.addEventListener('pointerdown', resumeAudio)
      window.addEventListener('keydown', resumeAudio)
      window.addEventListener('touchstart', resumeAudio)
      resumeAudio()
      const source = ctx.createMediaStreamSource(stream)
      node = ctx.createScriptProcessor(2048, 1, 1)
      node.onaudioprocess = pump
      source.connect(node)
      // A silent gain keeps the processor alive without playing the mic back.
      sink = ctx.createGain()
      sink.gain.value = 0
      node.connect(sink)
      sink.connect(ctx.destination)
      bridgeSttDiag.status = 'ready'
    } catch (err) {
      bridgeSttDiag.status = 'error'
      bridgeSttDiag.error = err instanceof Error ? err.message : String(err)
      onError(`Microphone could not start: ${bridgeSttDiag.error}`)
    }
  }

  void begin()

  return {
    stop: () => {
      if (stopped) return
      stopped = true
      window.removeEventListener('pointerdown', resumeAudio)
      window.removeEventListener('keydown', resumeAudio)
      window.removeEventListener('touchstart', resumeAudio)
      try {
        node?.disconnect()
      } catch {
        /* noop */
      }
      node = null
      sink = null
      recording = false
      chunks = []
      preRoll = []
      preRollSamples = 0
      // The stream belongs to audio.ts; its tracks are shared with the
      // analyser, so only this context is closed here.
      if (ctx && ctx.state !== 'closed') {
        void ctx.close().catch(() => {
          /* noop */
        })
      }
      if (bridgeSttDiag.status !== 'error') bridgeSttDiag.status = 'idle'
    },
    live: () => !stopped && Boolean(stream && ctx?.state === 'running' && node),
  }
}
