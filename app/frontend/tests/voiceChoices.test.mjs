import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { voiceChoiceIndex } from '../src/voiceChoices.ts'

test('preserves punctuation for exact matches and rejects ambiguous normalized matches', () => {
  assert.equal(voiceChoiceIndex('1.5', ['15', '1.5']), 1)
  assert.equal(voiceChoiceIndex('1 5', ['15', '1.5']), -1)
  assert.equal(voiceChoiceIndex('Ａ！', ['a!']), 0)
  assert.equal(voiceChoiceIndex('２番目', ['a', 'b']), 1)
  assert.equal(voiceChoiceIndex('a', ['a', 'a']), -1)
})
