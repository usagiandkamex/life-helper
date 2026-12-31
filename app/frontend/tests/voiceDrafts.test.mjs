import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { insertVoiceDraft, sequenceReturnedDrafts, submittedVoiceDrafts } from '../src/voiceDrafts.ts'

test('restores utterances in order regardless of failure or stop order', () => {
  let state = insertVoiceDraft('existing draft', undefined, { sequence: 2, text: 'B' })
  state = insertVoiceDraft(state.input, state.block, { sequence: 3, text: 'C' })
  state = insertVoiceDraft(state.input, state.block, { sequence: 1, text: 'A' })
  assert.equal(state.input, 'A\n\nB\n\nC\n\nexisting draft')
})

test('places a returned accepted utterance after an earlier failed one', () => {
  let state = insertVoiceDraft('typed', undefined, { sequence: 1, text: 'A' })
  state = insertVoiceDraft(state.input, state.block, { sequence: 2, text: 'B' })
  assert.equal(state.input, 'A\n\nB\n\ntyped')
})

test('preserves mixed returned messages while ordering earlier failed voice input', () => {
  let state = insertVoiceDraft('', undefined, { sequence: 1, text: 'A' })
  const messages = sequenceReturnedDrafts([
    { text: 'typed before' }, { sequence: 2, text: 'B' }, { text: 'typed after' },
  ])
  for (const message of messages) state = insertVoiceDraft(state.input, state.block, message)
  assert.equal(state.input, 'A\n\ntyped before\n\nB\n\ntyped after')
})

test('preserves surrounding edits and repeated utterances', () => {
  let state = insertVoiceDraft('draft', undefined, { sequence: 2, text: 'same' })
  state = insertVoiceDraft(`new\n\n${state.input}`, state.block, { sequence: 1, text: 'same' })
  assert.equal(state.input, 'new\n\nsame\n\nsame\n\ndraft')
})

test('preserves an edited draft when its restored block is no longer present', () => {
  const first = insertVoiceDraft('draft', undefined, { sequence: 1, text: 'old' })
  const next = insertVoiceDraft('edited\n\ndraft', first.block, { sequence: 2, text: 'new' })
  assert.equal(next.input, 'new\n\nedited\n\ndraft')
})

test('does not mistake part of a draft for a restored utterance', () => {
  const first = insertVoiceDraft('', undefined, { sequence: 1, text: 'a' })
  const next = insertVoiceDraft('cats', first.block, { sequence: 2, text: 'new' })
  assert.equal(next.input, 'new\n\ncats')
})

test('restores a voice draft after an attachment-only message', () => {
  const first = insertVoiceDraft('typed', undefined, { sequence: 1, text: '' })
  const next = insertVoiceDraft(first.input, first.block, { sequence: 2, text: 'voice' })
  assert.equal(next.input, 'voice\n\ntyped')
})

test('matches each submitted occurrence to at most one restored utterance', () => {
  const drafts = [{ sequence: 1, text: 'same' }, { sequence: 2, text: 'same' }]
  assert.deepEqual(submittedVoiceDrafts('same', drafts), [1])
  assert.deepEqual(submittedVoiceDrafts('same\n\nsame', drafts), [1, 2])
  assert.deepEqual(submittedVoiceDrafts('same', [{ sequence: 1, text: 'same' }, { sequence: 2, text: 'ame' }]), [1])
})
