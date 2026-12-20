import test from 'node:test'
import assert from 'node:assert/strict'
import { sttLanguage, wakeCommand } from './src/lib/voicePolicy.ts'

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
