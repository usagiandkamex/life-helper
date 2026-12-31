import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { voiceInputTarget } from '../src/voiceInputs.ts'

test('captures the question at enqueue time, not when a message is sent', () => {
  const pending = new Map()
  const ordinary = voiceInputTarget(pending, 'turn', false)
  pending.set('first', { turnId: 'turn' })
  const answer = voiceInputTarget(pending, 'turn', false)
  pending.delete('first')
  pending.set('second', { turnId: 'turn' })
  assert.equal(ordinary, undefined)
  assert.deepEqual(answer, { id: 'first', turnId: 'turn' })
  assert.equal(voiceInputTarget(pending, 'other', false), undefined)
  assert.equal(voiceInputTarget(pending, 'turn', true), undefined)
  pending.set('third', { turnId: 'turn' })
  assert.deepEqual(voiceInputTarget(pending, 'turn', false, 'third'), { id: 'third', turnId: 'turn' })
})
