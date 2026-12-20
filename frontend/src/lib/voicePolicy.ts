/**
 * Voice policy: only English and Roman Urdu (both Latin script) are supported.
 *
 * The recogniser gets one language and one prompt. There is no spoken-Urdu
 * mode to switch into, and no "any speech is a command" fallback: in wake mode
 * the microphone must hear the real name before a turn begins.
 */

/** Tight wake word. Lookalikes like "travis" or "harvest" must not wake him. */
export const WAKE =
  /\b(?:hello|wake\s*up|wakeup|hey|hi|ok|okay|yo|suno|sun|jago|jag|are|bhai)?\s*(?:jarvis|javis|jervis|jarrus)\b(?!'s)/i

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

export const ROMAN_FUNCTION_WORDS = new Set(
  ('pe par mein ma ka ki ko se hai hain ho tha thi kya kaise karo kro batao aur bhi').split(' '),
)

const ROMAN_URDU_CONTEXT = new Set([
  ...ROMAN_FUNCTION_WORDS,
  'aap', 'bajao', 'bajau', 'batau', 'eganana', 'ganana', 'ghanana', 'kholo',
  'khol', 'karo', 'mujhe', 'nahi', 'rakhna', 'salam', 'suno', 'tum', 'yaad',
])

/** Known transcript spellings; ambiguous tokens are applied only in Roman Urdu context. */
const TOKEN_FIXES: Record<string, string> = {
  jarvis: 'Jarvis',
  javis: 'Jarvis',
  jervis: 'Jarvis',
  jarrus: 'Jarvis',
  colocro: 'kholo chrome',
  kolo: 'kholo',
  colochrome: 'kholo chrome',
  'colo-crow': 'kholo chrome',
  'colo-cro': 'kholo chrome',
  ganana: 'gaana',
  ghanana: 'gaana',
  eganana: 'gaana',
  bajau: 'bajao',
  kais: 'kaise',
  kia: 'kya',
  batau: 'batao',
  'p.e': 'pe',
  p: 'pe',
  kan: 'Karan',
  orjula: 'Aujla',
  'oðla': 'Aujla',
  raman: 'Roman',
  aap: 'aap',
  ho: 'ho',
  ka: 'ka',
}

/** Fixes that name someone or something, so their capital stays. */
const PROPER_FIXES = new Set(['jarvis', 'javis', 'jervis', 'jarrus', 'kan', 'orjula', 'oðla', 'raman'])

/** Repair known spellings without changing punctuation or surrounding words. */
export function normalizeTranscript(text: string): string {
  const tokens = text.split(/\s+/)
  const hasRomanUrduContext = tokens.some((token) => {
    const word = token.toLowerCase().replace(/^[^a-zð]+|[^a-zð]+$/g, '')
    return ROMAN_URDU_CONTEXT.has(word)
  })

  return tokens
    .map((token, index) => {
      const lower = token.toLowerCase()
      const first = lower.search(/[a-zð]/)
      if (first < 0) return token
      let end = lower.length
      while (end > first && !/[a-zð]/.test(lower[end - 1])) end--
      const key = lower.slice(first, end)
      const fix = TOKEN_FIXES[key]
      if (!fix) return token
      const nextWord = (tokens[index + 1] ?? '')
        .toLowerCase()
        .replace(/^[^a-zð]+|[^a-zð]+$/g, '')
      if (key === 'kolo' && nextWord !== 'chrome') return token
      const isRomanContextFix = key === 'kia' || key === 'p' || key === 'p.e'
      if (isRomanContextFix && !hasRomanUrduContext) return token
      if (key === 'p' && token.slice(end) !== '.') return token
      const plain = fix.toLowerCase()
      const value = PROPER_FIXES.has(key)
        ? fix
        : index === 0
          ? plain.charAt(0).toUpperCase() + plain.slice(1)
          : plain
      // Abbreviation dots belong to the misheard `P.E.` / `P.` token.
      const dotted = key.includes('.') || (key.length === 1 && token.slice(end) === '.')
      const trailing = dotted ? '' : token.slice(end)
      return token.slice(0, first) + value + trailing
    })
    .join(' ')
}

/** A sentence ending in one of these words is still open. */
export function continuesAfterRomanFunctionWord(text: string): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean)
  return words.length > 0 && ROMAN_FUNCTION_WORDS.has(words[words.length - 1].toLowerCase())
}

/** Short commands that must always cut through the echo filter. */
export const OVERRIDE =
  /\b(stop|wait|jarvis|cancel|enough|quiet|hold on|shut up|never ?mind|forget it|no)\b/i

const ECHO_STOP_WORDS = new Set(
  ('a an the and or but so of to in on at by for with from is are was were be ' +
    'it its this that these those i you he she we they me him her them my your ' +
    'our their what which who how why when where do does did can could would ' +
    'should will shall not no yes if then than as about into over under out up ' +
    'down one two three first second third now here there just very really got ' +
    'get have has had say said tell me okay ok well right').split(' '),
)
for (const word of ROMAN_FUNCTION_WORDS) ECHO_STOP_WORDS.add(word)

const normalizeForEcho = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/** Compare distinctive words only; common English and Roman Urdu words are weak evidence. */
export function isEcho(heard: string, spoken: string): boolean {
  if (!spoken) return false
  const all = normalizeForEcho(heard).split(' ').filter(Boolean)
  if (OVERRIDE.test(heard) && all.length <= 2) return false
  if (!all.length) return true

  const mine = new Set(normalizeForEcho(spoken).split(' '))
  const content = all.filter((word) => !ECHO_STOP_WORDS.has(word))
  if (content.length < 2) {
    if (all.length < 2) return false
    return all.every((word) => mine.has(word))
  }

  let hits = 0
  for (const word of content) if (mine.has(word)) hits++
  return hits / content.length >= 0.6
}

/** Only one STT language exists. Any requested mode maps onto it. */
export function sttLanguage(_lang: string): 'en-GB' {
  return 'en-GB'
}

export function shouldFallbackToLocalStt(status: number): boolean {
  return status === 429
}
