/** Local runtime settings. Secrets stay in keys.ps1, never in the browser. */

function str(raw: unknown): string | undefined {
  const value = typeof raw === 'string' ? raw.trim() : ''
  return value === '' ? undefined : value
}

function choice<T extends string>(
  name: string,
  raw: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  const value = str(raw)
  if (value === undefined) return fallback
  if ((allowed as readonly string[]).includes(value)) return value as T
  console.warn(`[jarvis] ${name}="${value}" invalid; using "${fallback}".`)
  return fallback
}

/**
 * Everything is served from one origin now: Vite proxies /ws, /health, /tts
 * and the media routes to the bridge. So the UI, diagnostics and speech all
 * live at the same localhost link the user opens.
 */
const HOST = typeof location === 'undefined' ? 'localhost:5173' : location.host
const SCHEME = typeof location !== 'undefined' && location.protocol === 'https:' ? 'wss' : 'ws'
export const BRIDGE_WS_URL = str(import.meta.env.VITE_BRIDGE_URL) ?? `${SCHEME}://${HOST}/ws`
export const BRIDGE_HTTP_URL =
  str(import.meta.env.VITE_BRIDGE_HTTP_URL) ??
  (typeof location === 'undefined' ? 'http://localhost:5173' : location.origin)

/** Speech recognition language. en-GB handles English and Roman Urdu;
 *  ur-PK is for spoken Urdu. Change it anytime with "urdu mode" / "english mode". */
export const STT_LANG = str(import.meta.env.VITE_STT_LANG) ?? 'en-GB'

export const TTS_ENGINE: 'bridge' | 'system' = choice(
  'VITE_TTS_ENGINE',
  import.meta.env.VITE_TTS_ENGINE,
  ['bridge', 'system'] as const,
  // Windows SAPI runs in the bridge. Chrome's own speechSynthesis could accept
  // an utterance and never start it, with no error event — use it only as a
  // last resort if the local voice service is unreachable.
  'bridge',
)
