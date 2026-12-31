import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { insertVoiceInputDraft, TurnEventHolds, voiceInputTarget } from '../src/voiceInputs.ts'

test('preserves multiple restored answers in utterance order without duplicating a delivery', () => {
  let drafts = insertVoiceInputDraft([], { sequence: 2, text: 'B' })
  drafts = insertVoiceInputDraft(drafts, { sequence: 1, text: 'A' })
  drafts = insertVoiceInputDraft(drafts, { sequence: 2, text: 'B' })
  assert.deepEqual(drafts.map((draft) => draft.text), ['A', 'B'])
})

test('holds events independently per turn and releases nested holds in order', () => {
  const held = new TurnEventHolds()
  const events = []
  const releaseA = held.hold('A')
  const releaseAgain = held.hold('A')
  held.run('A', () => events.push('A'))
  held.run('B', () => events.push('B'))
  assert.deepEqual(events, ['B'])
  releaseA()
  assert.deepEqual(events, ['B'])
  releaseAgain()
  assert.deepEqual(events, ['B', 'A'])
  held.run('A', () => events.push('after'))
  assert.deepEqual(events, ['B', 'A', 'after'])
})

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
