/**
 * Speech output path.
 *
 * The bridge renders each sentence with the free Microsoft Edge neural voice
 * (a calm British male for English, an Urdu male for Urdu script) and falls
 * back to the local Windows SAPI voice when offline. Urdu questions are always
 * answered in Urdu script so that voice reads them properly. Rendered clips are
 * cached and generated with a small parallel pool, so replies start quickly.
 */

import { BRIDGE_HTTP_URL } from '../config'

export const SAPI_VOICE = 'Neural voice (Edge) / SAPI fallback'

/** Last failure, exposed so the health readout can explain a silent turn. */
export let lastError = ''

const TIMEOUT_MS = 20000
const liveUrls = new Set<string>()

/** Drop clips that were primed but never played (a barge-in between sentences). */
export function revokeAll(): void {
  for (const url of liveUrls) URL.revokeObjectURL(url)
  liveUrls.clear()
}

export async function speak(text: string): Promise<string | null> {
  const clean = text.replace(/\s+/g, ' ').trim().slice(0, 600)
  if (!clean) return null

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(
      `${BRIDGE_HTTP_URL}/tts?text=${encodeURIComponent(clean)}`,
      { signal: controller.signal },
    )
    if (!res.ok) {
      lastError = `bridge ${res.status}`
      return null
    }
    const blob = await res.blob()
    if (blob.size < 128) {
      lastError = 'empty-audio'
      return null
    }
    lastError = ''
    const url = URL.createObjectURL(blob)
    liveUrls.add(url)
    if (liveUrls.size > 24) {
      const oldest = liveUrls.values().next().value
      if (oldest) {
        URL.revokeObjectURL(oldest)
        liveUrls.delete(oldest)
      }
    }
    return url
  } catch (err) {
    lastError = err instanceof Error ? err.name : 'tts-failed'
    return null
  } finally {
    clearTimeout(timer)
  }
}
