type RecognitionResult = { isFinal: boolean; 0: { transcript: string } }
export type Recognition = {
  continuous: boolean
  interimResults: boolean
  lang: string
  onstart: (() => void) | null
  onresult: ((event: { resultIndex: number; results: ArrayLike<RecognitionResult> }) => void) | null
  onerror: ((event: { error: string }) => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
}

type VoiceStatus = 'starting' | 'listening' | 'speaking' | 'paused'
type VoiceAudioOptions = {
  recognition: Recognition
  synthesis?: SpeechSynthesis
  createUtterance: (text: string) => SpeechSynthesisUtterance
  visibility: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>
  onMessage: (text: string, draftOnly: boolean) => void
  onStatus: (status: VoiceStatus) => void
  onError: (message: string) => void
  onFatal: (message: string) => void
}

const SPEECH_TIMEOUT_MS = 20_000
const SPEECH_ERROR = '読み上げを再生できませんでした。回答は画面で確認できます。'

export function createVoiceAudio({
  recognition, synthesis, createUtterance, visibility, onMessage, onStatus, onError, onFatal,
}: VoiceAudioOptions) {
  let active = true
  let recognizing = false
  let draining = false
  let retryOnReturn = false
  let failures = 0
  let retry: ReturnType<typeof setTimeout> | undefined
  let watchdog: ReturnType<typeof setTimeout> | undefined
  let utterance: SpeechSynthesisUtterance | undefined
  let queue: string[] = []

  const start = () => {
    if (!active || recognizing || utterance || retryOnReturn) return
    clearTimeout(retry)
    onStatus('starting')
    recognizing = true
    try {
      recognition.start()
    } catch {
      recognizing = false
      recover('音声認識を開始できませんでした。マイクの権限を確認してください。')
    }
  }
  const schedule = (delay = 300) => {
    if (!active || recognizing || utterance || retryOnReturn) return
    clearTimeout(retry)
    retry = setTimeout(start, delay)
  }
  const pauseInBackground = () => {
    retryOnReturn = true
    onStatus('paused')
  }
  const recover = (message: string) => {
    failures += 1
    if (failures >= 3) {
      if (visibility.hidden) pauseInBackground()
      else onFatal(message)
    } else {
      schedule(failures * 1_000)
    }
  }
  const onVisibilityChange = () => {
    if (!active || visibility.hidden || !retryOnReturn) return
    retryOnReturn = false
    failures = 0
    onStatus(utterance ? 'speaking' : 'starting')
    start()
  }

  recognition.continuous = true
  recognition.interimResults = false
  recognition.lang = 'ja-JP'
  recognition.onstart = () => {
    if (active && !draining) onStatus('listening')
  }
  recognition.onresult = ({ resultIndex, results }) => {
    const transcript = Array.from({ length: results.length - resultIndex }, (_, index) => {
      const result = results[resultIndex + index]
      return result.isFinal ? result[0].transcript.trim() : ''
    }).filter(Boolean).join(' ')
    if (transcript) {
      failures = 0
      onMessage(transcript, draining || !active || !!utterance)
    }
  }
  let recoverableError: string | undefined
  recognition.onerror = ({ error }) => {
    if (!active || draining) return
    if (error === 'not-allowed' && visibility.hidden) pauseInBackground()
    else if (error === 'not-allowed' || error === 'service-not-allowed') {
      onFatal('マイクの使用が許可されませんでした。ブラウザーのサイト設定を確認してください。')
    } else if (error === 'audio-capture') {
      onFatal('マイクを利用できません。接続を確認して、もう一度開始してください。')
    } else if (error === 'language-not-supported') {
      onFatal('この言語の音声認識に対応していません。')
    } else if (error === 'network') {
      recoverableError = '音声認識のネットワークエラーが発生しました。接続を確認してください。'
    } else if (error === 'aborted' && visibility.hidden) {
      recoverableError = '音声認識が中断されました。'
    }
  }
  recognition.onend = () => {
    recognizing = false
    draining = false
    if (!active) {
      recognition.onresult = null
      return
    }
    if (recoverableError && !retryOnReturn) {
      const message = recoverableError
      recoverableError = undefined
      if (!utterance) onStatus('starting')
      recover(message)
    } else {
      if (!utterance && !retryOnReturn) onStatus('starting')
      schedule()
    }
  }
  visibility.addEventListener('visibilitychange', onVisibilityChange)

  const pauseRecognition = () => {
    clearTimeout(retry)
    if (!recognizing || draining) return
    draining = true
    recognition.stop()
  }
  const clearSpeech = () => {
    clearTimeout(watchdog)
    queue = []
    if (!utterance) return
    utterance = undefined
    synthesis?.cancel()
  }
  const playNext = () => {
    const text = queue.shift()
    if (!text || !synthesis) {
      onStatus(retryOnReturn ? 'paused' : 'starting')
      start()
      return
    }
    const current = createUtterance(text)
    utterance = current
    current.lang = 'ja-JP'
    const finish = (failed: boolean) => {
      if (utterance !== current) return
      clearTimeout(watchdog)
      if (failed) {
        clearSpeech()
        onError(SPEECH_ERROR)
      } else {
        utterance = undefined
      }
      playNext()
    }
    current.onend = () => finish(false)
    current.onerror = () => finish(true)
    // Some voices stop without emitting end/error. Never leave the mic paused indefinitely.
    watchdog = setTimeout(() => finish(true), SPEECH_TIMEOUT_MS)
    onStatus('speaking')
    pauseRecognition()
    try {
      synthesis.resume()
      synthesis.speak(current)
    } catch {
      finish(true)
    }
  }

  return {
    start,
    speak(text: string) {
      if (!active) return
      if (!synthesis) {
        onError('このブラウザーでは回答の読み上げを利用できません。')
        return
      }
      // Short utterances avoid browser voice limits; prefer sentence boundaries.
      queue.push(...(text.trim().slice(0, 8_000).match(/[^。！？\n]{1,80}[。！？]?|[。！？]/gu) ?? []))
      if (!utterance && queue.length) playNext()
    },
    mute() {
      if (!utterance) return
      clearSpeech()
      playNext()
    },
    stop() {
      active = false
      visibility.removeEventListener('visibilitychange', onVisibilityChange)
      clearSpeech()
      pauseRecognition()
    },
  }
}
