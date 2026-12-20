import test from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeTranscript,
  ROMAN_FUNCTION_WORDS,
  shouldFallbackToLocalStt,
  sttLanguage,
  wakeCommand,
} from './src/lib/voicePolicy.ts'

test('provider rate limits trigger on-device STT instead of more bridge retries', () => {
  assert.equal(shouldFallbackToLocalStt(429), true)
  assert.equal(shouldFallbackToLocalStt(502), false)
})

test('wake needs the real name, not a misheard lookalike', () => {
  assert.equal(wakeCommand('we had a harvest'), null)
  assert.equal(wakeCommand('travis came home'), null)
  assert.equal(wakeCommand("java's script ran"), null)
  assert.equal(wakeCommand('hello jarvis, kholo chrome'), 'kholo chrome')
  assert.equal(wakeCommand('jarvis'), '')
  assert.equal(wakeCommand('open chrome'), null)
})

test('only en-GB exists; Roman Urdu and English share it', () => {
  for (const input of ['en-GB', 'ur-PK', 'roman urdu', 'anything else']) {
    assert.equal(sttLanguage(input), 'en-GB')
  }
})

test('known Whisper spellings are repaired before wake and command routing', () => {
  assert.equal(normalizeTranscript('Jarrus, kholo Chrome.'), 'Jarvis, kholo Chrome.')
  assert.equal(normalizeTranscript('Jarvis Colocro.'), 'Jarvis kholo chrome.')
  assert.equal(normalizeTranscript('Javis Colo-Cro.'), 'Jarvis kholo chrome.')
  assert.equal(normalizeTranscript('Kolo Chrome.'), 'Kholo Chrome.')
  assert.equal(normalizeTranscript('Kolo is a city.'), 'Kolo is a city.')
  assert.equal(normalizeTranscript('Jarvis YouTube P.E. Ganana Bajau.'), 'Jarvis YouTube pe gaana bajao.')
  assert.equal(normalizeTranscript('Javis YouTube P. Eganana Bajau.'), 'Jarvis YouTube pe gaana bajao.')
  assert.equal(normalizeTranscript('Karan Aujla Ka Ghanana Bajau.'), 'Karan Aujla ka gaana bajao.')
  assert.equal(normalizeTranscript('JARVIS AAP KAIS HO'), 'Jarvis aap kaise ho')
  assert.equal(normalizeTranscript('Ganana main kia kia tha, kia tum batau.'), 'Gaana main kya kya tha, kya tum batao.')
  assert.equal(normalizeTranscript('Kan Orjula ka gaana'), 'Karan Aujla ka gaana')
  assert.equal(normalizeTranscript('Javis, open chrome'), 'Jarvis, open chrome')
})

test('Roman Urdu spelling fixes do not rewrite English names or letters', () => {
  assert.equal(normalizeTranscript('I drive a Kia.'), 'I drive a Kia.')
  assert.equal(normalizeTranscript('I use the P drive.'), 'I use the P drive.')
  assert.equal(normalizeTranscript('Colo is a city.'), 'Colo is a city.')
  assert.equal(normalizeTranscript('Kia tum mujhe batau.'), 'Kya tum mujhe batao.')
})

test('wake still ignores semantic lookalikes after normalisation', () => {
  assert.equal(wakeCommand(normalizeTranscript('we had a harvest')), null)
  assert.equal(wakeCommand(normalizeTranscript('travis came home')), null)
  assert.equal(wakeCommand(normalizeTranscript('Jervis, kholo chrome')), 'kholo chrome')
})

test('wake accepts only the three observed near-spellings', () => {
  for (const spelling of ['Javis', 'Jervis', 'Jarrus']) {
    assert.equal(wakeCommand(`${spelling}, kholo chrome`), 'kholo chrome')
  }
  assert.equal(wakeCommand('Jarvys, kholo chrome'), null)
  assert.equal(wakeCommand('Harvest, kholo chrome'), null)
  assert.equal(wakeCommand('Travis, kholo chrome'), null)
})

test('Roman function words keep a thought open and do not inflate echo matches', async () => {
  const { continuesAfterRomanFunctionWord, isEcho } = await import('./src/lib/voicePolicy.ts')
  for (const word of ['pe', 'ka', 'mein', 'hai', 'ho', 'kaise', 'batao']) {
    assert.equal(ROMAN_FUNCTION_WORDS.has(word), true)
    assert.equal(continuesAfterRomanFunctionWord(`YouTube ${word}`), true)
  }
  assert.equal(isEcho('pe google chrome', 'pe chrome'), false)
  assert.equal(ROMAN_FUNCTION_WORDS.has('kholo'), false)
})
