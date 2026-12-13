/**
 * Local speech-to-text fallback.
 *
 * Chrome's Web Speech service sometimes accepts the mic stream but never
 * produces a single transcript (endless `no-speech`). This engine listens to
 * the shared mic stream and transcribes with Whisper Tiny running in the browser
 * through ONNX Runtime. No cloud speech service, no API key, no extra process —
 * only the model download on first use. The module is imported only when the
 * fallback is actually needed, so the WASM payload stays off the boot path.
 */
import { env, pipeline } from '@huggingface/transformers'
import { getMic } from './audio'

export type LocalSttStatus = 'idle' | 'loading' | 'ready' | 'error'

export const localSttDiag = {
  status: 'idle' as LocalSttStatus,
  error: '',
  model: 'whisper-tiny',
  utterances: 0,
  lastText: '',
}

const SPEECH_START_RMS = 0.01
const SPEECH_CONTINUE_RMS = 0.008
const SPEECH_SILENCE_MS = 900
const PRE_ROLL_MS = 250

if (typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).__localStt = localSttDiag
}

type Transcriber = (
  audio: Float32Array,
  options: Record<string, string>,
) => Promise<{ text?: string }>

let transcriber: Promise<Transcriber> | null = null

/** Load once, lazily — the first utterance can be transcribed while it downloads. */
export function loadLocalStt(): Promise<Transcriber> {
  if (!transcriber) {
    localSttDiag.status = 'loading'
    env.allowLocalModels = false
    // Single-threaded WASM avoids needing COOP/COEP headers for SharedArrayBuffer.
    const wasm = env.backends.onnx.wasm as { numThreads: number } | undefined
    if (wasm) wasm.numThreads = 1
    transcriber = pipeline('automatic-speech-recognition', 'Xenova/whisper-tiny', {
      dtype: 'q8',
    })
      .catch(() =>
        pipeline('automatic-speech-recognition', 'onnx-community/whisper-tiny', {
          dtype: 'q8',
        }),
      )
      .then((t) => t as unknown as Transcriber)
      .then((t) => {
        localSttDiag.status = 'ready'
        localSttDiag.error = ''
        return t
      })
      .catch((err: unknown) => {
        localSttDiag.status = 'error'
        localSttDiag.error = err instanceof Error ? err.message : String(err)
        transcriber = null
        throw err
      })
  }
  return transcriber
}

/** Linear resample to the 16 kHz mono Whisper expects. */
function to16k(input: Float32Array, sampleRate: number): Float32Array {
  if (sampleRate === 16000) return input
  const ratio = sampleRate / 16000
  const out = new Float32Array(Math.floor(input.length / ratio))
  for (let i = 0; i < out.length; i++) {
    const at = i * ratio
    const a = Math.floor(at)
    const b = Math.min(a + 1, input.length - 1)
    out[i] = input[a] + (input[b] - input[a]) * (at - a)
  }
  return out
}

/** Whisper language hint. English mode also covers Roman Urdu. */
function whisperLanguage(lang: string): string {
  return /^(ur|ur-pk|urdu)$/i.test(lang) ? 'urdu' : 'english'
}

export async function transcribeLocal(
  pcm: Float32Array,
  sampleRate: number,
  lang: string,
): Promise<string> {
  const t = await loadLocalStt()
  const audio = to16k(pcm, sampleRate)
  const out = (await t(audio, {
    language: whisperLanguage(lang),
    task: 'transcribe',
  })) as { text?: string }
  const text = String(out?.text ?? '').replace(/\s+/g, ' ').trim()
  localSttDiag.utterances++
  localSttDiag.lastText = text
  return text
}

export type LocalMic = {
  stop: () => void
  live: () => boolean
}

/**
 * Voice-activity recorder. Captures one utterance, then hands its PCM to
 * Whisper. Silence-based endpointing means the user never presses anything.
 */
export function startLocalMic(
  onUtterance: (text: string) => void,
  getLang: () => string,
  onError: (message: string) => void,
): LocalMic {
  let stopped = false
  let stream: MediaStream | null = null
  let ctx: AudioContext | null = null
  let node: ScriptProcessorNode | null = null
  let recording = false
  let chunks: Float32Array[] = []
  let preRoll: Float32Array[] = []
  let preRollSamples = 0
  let samples = 0
  let lastVoice = 0
  let busy = false

  const resumeAudio = () => {
    if (stopped || ctx?.state !== 'suspended') return
    void ctx.resume().catch((err: unknown) => {
      if (!stopped) {
        onError(
          `Local microphone audio could not resume: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    })
  }

  const finish = async () => {
    if (busy || !chunks.length) return
    busy = true
    const merged = new Float32Array(samples)
    let at = 0
    for (const c of chunks) {
      merged.set(c, at)
      at += c.length
    }
    chunks = []
    samples = 0
    recording = false
    const rate = ctx?.sampleRate ?? 16000
    try {
      const text = await transcribeLocal(merged, rate, getLang())
      if (text) onUtterance(text)
    } catch (err) {
      onError(
        `Local speech model failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    } finally {
      busy = false
    }
  }

  const pump = (e: AudioProcessingEvent) => {
    if (stopped) return
    // While Whisper is busy, chunks would otherwise pile up unbounded.
    if (busy && samples > (ctx?.sampleRate ?? 16000) * 12) {
      chunks = []
      samples = 0
      recording = false
      return
    }
    const src = e.inputBuffer.getChannelData(0)
    // Copy — the input buffer is reused by the audio thread.
    const frame = new Float32Array(src.length)
    frame.set(src)
    let sum = 0
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i]
    const rms = Math.sqrt(sum / frame.length)
    const now = performance.now()

    if (!recording) {
      if (rms > SPEECH_START_RMS) {
        recording = true
        chunks = [...preRoll, frame]
        samples = preRollSamples + frame.length
        preRoll = []
        preRollSamples = 0
        lastVoice = now
      } else {
        preRoll.push(frame)
        preRollSamples += frame.length
        const maxPreRollSamples = Math.ceil(
          ((ctx?.sampleRate ?? 16000) * PRE_ROLL_MS) / 1000,
        )
        while (preRollSamples > maxPreRollSamples) {
          const oldest = preRoll.shift()
          if (!oldest) break
          preRollSamples -= oldest.length
        }
      }
      return
    }

    chunks.push(frame)
    samples += frame.length
    if (rms > SPEECH_CONTINUE_RMS) lastVoice = now

    const silence = now - lastVoice
    if (silence > SPEECH_SILENCE_MS || samples / (ctx?.sampleRate ?? 16000) > 12) void finish()
  }

  const begin = async () => {
    try {
      // Reuse the app's one mic stream. Opening a second Chrome stream drops
      // the first, which kills the analyser and the browser recogniser.
      stream = await getMic()
      ctx = new AudioContext()
      window.addEventListener('pointerdown', resumeAudio)
      window.addEventListener('keydown', resumeAudio)
      window.addEventListener('touchstart', resumeAudio)
      resumeAudio()
      const source = ctx.createMediaStreamSource(stream)
      node = ctx.createScriptProcessor(4096, 1, 1)
      node.onaudioprocess = pump
      source.connect(node)
      // A silent gain keeps the processor alive without feeding speakers.
      const sink = ctx.createGain()
      sink.gain.value = 0
      node.connect(sink)
      sink.connect(ctx.destination)
    } catch (err) {
      onError(
        `Microphone could not start: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  void begin()

  return {
    stop: () => {
      stopped = true
      window.removeEventListener('pointerdown', resumeAudio)
      window.removeEventListener('keydown', resumeAudio)
      window.removeEventListener('touchstart', resumeAudio)
      try { node?.disconnect() } catch { /* noop */ }
      // The stream belongs to audio.ts — stopping its tracks would also kill
      // the analyser and every other listener.
      if (ctx && ctx.state !== 'closed') {
        void ctx.close().catch((err: unknown) => {
          if (ctx?.state !== 'closed') {
            console.warn('[jarvis] local speech audio context could not close:', err)
          }
        })
      }
    },
    live: () => !stopped && Boolean(stream && ctx?.state === 'running'),
  }
}
