/**
 * Voice policy: only English and Roman Urdu (both Latin script) are supported.
 *
 * The recogniser gets one language and one prompt. There is no spoken-Urdu
 * mode to switch into, and no "any speech is a command" fallback: in wake mode
 * the microphone must hear the real name before a turn begins.
 */

/** Tight wake word. Lookalikes like "travis" or "harvest" must not wake him. */
export const WAKE =
  /\b(?:hello|wake\s*up|wakeup|hey|hi|ok|okay|yo|suno|sun|jago|jag|are|bhai)?\s*(?:jarvis)\b(?!'s)/i

/** Everything after the wake phrase, which is usually the actual command. */
export function afterWake(text: string): string {
  const m = WAKE.exec(text)
  if (!m) return ''
  return text
    .slice(m.index + m[0].length)
    .replace(/^[\s,.:;!?-]+/, '')
    .replace(/^(?:suno|sun|jago|jag|are|bhai)\b[\s,.:;!?-]*/i, '')
    .trim()
}

/** Return the command after a real wake phrase, or null when it was not him. */
export function wakeCommand(text: string): string | null {
  if (!WAKE.test(text)) return null
  return afterWake(text)
}

/** Only one STT language exists. Any requested mode maps onto it. */
export function sttLanguage(_lang: string): 'en-GB' {
  return 'en-GB'
}
