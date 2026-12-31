import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { createVoiceAudio } from '../src/voiceAudio.ts'

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const visibility = Object.assign(new EventTarget(), { hidden: false })
  const spoken = []
  const heard = []
  const errors = []
  const statuses = []
  const recognition = {
    running: false,
    starts: 0,
    stops: 0,
    start() {
      assert.equal(this.running, false, 'must wait for onend before starting again')
      this.running = true
      this.starts += 1
      this.onstart()
    },
    stop() {
      this.stops += 1
    },
    abort: t.mock.fn(),
    end() {
      this.running = false
      this.onend()
    },
    hear(transcript) {
      this.onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript } }] })
    },
  }
  const replacement = { ...recognition }
  const createRecognition = t.mock.fn(() => recognition)
  createRecognition.mock.mockImplementationOnce(() => replacement, 1)
  const synthesis = { speak: (utterance) => spoken.push(utterance), resume() {}, cancel: t.mock.fn() }
  const audio = createVoiceAudio({
    createRecognition, synthesis, visibility, createUtterance: (text) => ({ text }),
    onMessage: (...message) => heard.push(message),
    onStatus: (status) => statuses.push(status),
    onError: (message) => errors.push(message),
    onFatal: (message) => assert.fail(message),
  })
  t.after(() => audio.stop())
  return { audio, recognition, replacement, visibility, synthesis, spoken, heard, errors, statuses }
}

test('waits for the mic to stop before reading consecutive replies, then hears the next turn', (t) => {
  const { audio, recognition, spoken, heard } = setup(t)
  audio.start()
  recognition.hear('最初の質問')
  audio.speak('先に設定を確認します。')
  audio.speak('設定を確認しました。')
  assert.equal(recognition.stops, 1)
  recognition.hear('停止直前の発話')
  assert.equal(spoken.length, 0)
  recognition.end()
  assert.deepEqual(spoken.map((utterance) => utterance.text), ['先に設定を確認します。'])
  spoken[0].onend()
  assert.equal(recognition.starts, 1)
  spoken[1].onend()
  recognition.hear('次の質問')
  audio.speak('次の回答です。')
  recognition.end()
  assert.equal(recognition.starts, 2)
  spoken[2].onend()
  assert.equal(recognition.starts, 3)
  assert.deepEqual(heard, [['最初の質問', false], ['停止直前の発話', true], ['次の質問', false]])
})

test('recovers the microphone if playback hangs, even when the answer arrives in a background tab', (t) => {
  const { audio, recognition, visibility, spoken, errors, synthesis } = setup(t)
  audio.start()
  visibility.hidden = true
  audio.speak('長い回答'.repeat(100))
  recognition.end()
  assert.ok(spoken[0].text.length <= 80)
  t.mock.timers.tick(20_000)
  assert.equal(synthesis.cancel.mock.callCount(), 1)
  assert.equal(errors.length, 1)
  assert.equal(recognition.starts, 2)
  spoken[0].onend()
  assert.equal(spoken.length, 1)
})

test('resets the speech watchdog on start and boundaries while preserving queued replies', (t) => {
  const { audio, recognition, spoken, errors, synthesis } = setup(t)
  audio.start()
  audio.speak('最初の回答。次の回答。')
  recognition.end()
  t.mock.timers.tick(19_000)
  spoken[0].onstart()
  t.mock.timers.tick(19_000)
  spoken[0].onboundary()
  t.mock.timers.tick(19_000)
  assert.equal(synthesis.cancel.mock.callCount(), 0)
  assert.deepEqual(errors, [])
  spoken[0].onend()
  assert.equal(spoken[1].text, '次の回答。')
  spoken[1].onend()
  assert.equal(recognition.starts, 2)
})

test('recovers after a full period of inactivity following a speech boundary', (t) => {
  const { audio, recognition, spoken, errors, synthesis } = setup(t)
  audio.start()
  audio.speak('回答です。')
  recognition.end()
  t.mock.timers.tick(19_000)
  spoken[0].onboundary()
  t.mock.timers.tick(19_000)
  assert.equal(synthesis.cancel.mock.callCount(), 0)
  t.mock.timers.tick(1_000)
  assert.equal(synthesis.cancel.mock.callCount(), 1)
  assert.equal(errors.length, 1)
  assert.equal(recognition.starts, 2)
})

test('ignores stale speech activity and recovers after inactivity', (t) => {
  const { audio, recognition, spoken, errors, synthesis } = setup(t)
  audio.start()
  audio.speak('最初の回答。次の回答。')
  recognition.end()
  spoken[0].onend()
  t.mock.timers.tick(19_000)
  spoken[0].onstart()
  spoken[0].onboundary()
  t.mock.timers.tick(1_000)
  assert.equal(synthesis.cancel.mock.callCount(), 1)
  assert.equal(errors.length, 1)
  assert.equal(recognition.starts, 2)
})

test('recovers with a fresh microphone if the browser never acknowledges stop', (t) => {
  const { audio, recognition, replacement, spoken, heard } = setup(t)
  audio.start()
  audio.speak('回答です。')
  t.mock.timers.tick(1_500)
  assert.equal(recognition.abort.mock.callCount(), 1)
  assert.equal(recognition.onresult, null)
  assert.equal(spoken.length, 1)
  spoken[0].onend()
  replacement.hear('次の発話')
  assert.equal(replacement.starts, 1)
  assert.deepEqual(heard, [['次の発話', false]])
})

test('resumes when the browser returns from a background microphone restriction, but not after stop', (t) => {
  const { audio, recognition, visibility, statuses, heard } = setup(t)
  audio.start()
  visibility.hidden = true
  recognition.onerror({ error: 'not-allowed' })
  recognition.end()
  t.mock.timers.tick(5_000)
  assert.equal(recognition.starts, 1)
  assert.equal(statuses.at(-1), 'paused')
  visibility.hidden = false
  visibility.dispatchEvent(new Event('visibilitychange'))
  assert.equal(recognition.starts, 2)
  audio.stop()
  recognition.hear('停止時の発話')
  recognition.end()
  t.mock.timers.tick(5_000)
  assert.deepEqual(heard, [['停止時の発話', true]])
  assert.equal(recognition.starts, 2)
})

test('keeps listening after synthesis reports an autoplay error and ignores stale callbacks', (t) => {
  const { audio, recognition, spoken, errors } = setup(t)
  audio.speak('音声会話を開始します。')
  spoken[0].onerror()
  assert.equal(errors.length, 1)
  assert.equal(recognition.starts, 1)
  audio.speak('回答です。')
  recognition.end()
  spoken[0].onend()
  assert.equal(recognition.starts, 1)
  audio.mute()
  assert.equal(recognition.starts, 2)
})
