import { useCallback, useEffect, useRef, useState } from 'react'

type RecognitionResult = { isFinal: boolean; 0: { transcript: string } }
type RecognitionEvent = { resultIndex: number; results: ArrayLike<RecognitionResult> }
type RecognitionError = { error: string }
type Recognition = {
  continuous: boolean
  interimResults: boolean
  lang: string
  onresult: ((event: RecognitionEvent) => void) | null
  onerror: ((event: RecognitionError) => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
}
type RecognitionConstructor = new () => Recognition
type SpeechWindow = Window & {
  SpeechRecognition?: RecognitionConstructor
  webkitSpeechRecognition?: RecognitionConstructor
}

type LiveConversationControlsProps = {
  onVoiceStart: () => { onMessage: (text: string, draftOnly: boolean) => void; onStop: () => void }
  stopVoiceRef: { current: (() => void) | null }
  captureRef: { current: (() => Promise<File | null>) | null }
  speakRef: { current: ((text: string) => void) | null }
  queuedMessages: number
}

export function LiveConversationControls({
  onVoiceStart,
  stopVoiceRef,
  captureRef,
  speakRef,
  queuedMessages,
}: LiveConversationControlsProps) {
  const [voiceActive, setVoiceActive] = useState(false)
  const [screenActive, setScreenActive] = useState(false)
  const [screenStarting, setScreenStarting] = useState(false)
  const [attachScreen, setAttachScreen] = useState(false)
  const [readAnswers, setReadAnswers] = useState(true)
  const [error, setError] = useState('')
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const screenRequestRef = useRef(false)
  const recognitionRef = useRef<Recognition | null>(null)
  const stopRecognitionRef = useRef<() => void>(() => {})
  const resumeRef = useRef<() => void>(() => {})
  const mountedRef = useRef(true)
  const activeRef = useRef(false)
  const speakingRef = useRef(false)
  const speechGenerationRef = useRef(0)
  const pendingSpeechRef = useRef(0)
  const readAnswersRef = useRef(true)
  const attachScreenRef = useRef(false)
  const restartRef = useRef<number | null>(null)
  const voiceSessionRef = useRef<ReturnType<LiveConversationControlsProps['onVoiceStart']> | null>(null)

  useEffect(() => {
    readAnswersRef.current = readAnswers
    attachScreenRef.current = attachScreen
  }, [attachScreen, readAnswers])

  const captureScreen = async (): Promise<File | null> => {
    const stream = streamRef.current
    const video = videoRef.current
    if (!attachScreenRef.current || !stream?.getVideoTracks().some((track) => track.readyState === 'live') || !video)
      return null
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || video.videoWidth === 0 || video.videoHeight === 0)
      throw new Error('共有画面を読み込めませんでした。画面共有を確認して、もう一度送信してください。')
    const scale = Math.min(1, 1600 / Math.max(video.videoWidth, video.videoHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(video.videoWidth * scale)
    canvas.height = Math.round(video.videoHeight * scale)
    const context = canvas.getContext('2d')
    if (!context) throw new Error('共有画面を画像にできませんでした。')
    context.drawImage(video, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.75))
    if (!blob) throw new Error('共有画面を画像にできませんでした。')
    return new File([blob], `screen-${Date.now()}.jpg`, { type: 'image/jpeg' })
  }

  useEffect(() => {
    mountedRef.current = true
    captureRef.current = captureScreen
    const speak = (text: string) => {
      if (!activeRef.current || !readAnswersRef.current || !('speechSynthesis' in window)) return
      const generation = speechGenerationRef.current
      if (!speakingRef.current) {
        speakingRef.current = true
        stopRecognitionRef.current()
      }
      pendingSpeechRef.current += 1
      const utterance = new SpeechSynthesisUtterance(text.slice(0, 8_000))
      utterance.lang = 'ja-JP'
      utterance.onend = utterance.onerror = () => {
        if (generation !== speechGenerationRef.current) return
        pendingSpeechRef.current -= 1
        if (pendingSpeechRef.current === 0) {
          speakingRef.current = false
          resumeRef.current()
        }
      }
      window.speechSynthesis.speak(utterance)
    }
    speakRef.current = speak
    return () => {
      mountedRef.current = false
      if (captureRef.current === captureScreen) captureRef.current = null
      if (speakRef.current === speak) speakRef.current = null
      activeRef.current = false
      speechGenerationRef.current += 1
      pendingSpeechRef.current = 0
      stopRecognitionRef.current()
      window.speechSynthesis?.cancel()
      const stream = streamRef.current
      streamRef.current = null
      stream?.getTracks().forEach((track) => track.stop())
      if (restartRef.current !== null) window.clearTimeout(restartRef.current)
    }
  }, [captureRef, speakRef])

  const stopVoice = useCallback(() => {
    if (!activeRef.current) return
    activeRef.current = false
    setVoiceActive(false)
    speechGenerationRef.current += 1
    pendingSpeechRef.current = 0
    speakingRef.current = false
    resumeRef.current = () => {}
    if (restartRef.current !== null) window.clearTimeout(restartRef.current)
    stopRecognitionRef.current()
    window.speechSynthesis?.cancel()
    voiceSessionRef.current?.onStop()
    voiceSessionRef.current = null
  }, [])

  useEffect(() => {
    stopVoiceRef.current = stopVoice
    return () => {
      stopVoiceRef.current = null
      voiceSessionRef.current?.onStop()
      voiceSessionRef.current = null
    }
  }, [stopVoice, stopVoiceRef])

  const startVoice = () => {
    const SpeechRecognitionApi =
      (window as SpeechWindow).SpeechRecognition ?? (window as SpeechWindow).webkitSpeechRecognition
    if (!SpeechRecognitionApi) {
      setError('このブラウザーは音声認識に対応していません。対応ブラウザーでお試しください。')
      return
    }
    setError('')
    const session = onVoiceStart()
    voiceSessionRef.current = session
    activeRef.current = true
    setVoiceActive(true)
    const recognition = new SpeechRecognitionApi()
    recognition.continuous = true
    recognition.interimResults = false
    recognition.lang = 'ja-JP'
    let draining = false
    stopRecognitionRef.current = () => {
      draining = true
      recognition.stop()
    }
    const restartRecognition = () => {
      if (!activeRef.current || speakingRef.current || recognitionRef.current !== recognition) return
      if (restartRef.current !== null) window.clearTimeout(restartRef.current)
      restartRef.current = window.setTimeout(() => {
        restartRef.current = null
        if (!activeRef.current || speakingRef.current || recognitionRef.current !== recognition) return
        try {
          recognition.start()
          draining = false
        } catch {
          restartRef.current = window.setTimeout(() => {
            restartRef.current = null
            if (!activeRef.current || speakingRef.current || recognitionRef.current !== recognition) return
            try {
              recognition.start()
              draining = false
            } catch {
              stopVoice()
              setError('音声認識を再開できませんでした。もう一度開始してください。')
            }
          }, 1_000)
        }
      }, 300)
    }
    resumeRef.current = restartRecognition
    recognition.onresult = (event) => {
      const transcript = Array.from({ length: event.results.length - event.resultIndex }, (_, index) => {
        const result = event.results[event.resultIndex + index]
        return result.isFinal ? result[0].transcript.trim() : ''
      })
        .filter(Boolean)
        .join(' ')
      if (transcript) session.onMessage(transcript, draining || !activeRef.current || speakingRef.current)
    }
    recognition.onerror = (event) => {
      if (recognitionRef.current !== recognition || !activeRef.current) return
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        setError('マイクの使用が許可されませんでした。ブラウザーのサイト設定を確認してください。')
        stopVoice()
      } else if (event.error === 'audio-capture' || event.error === 'language-not-supported' || event.error === 'network') {
        stopVoice()
        setError(
          event.error === 'audio-capture'
            ? 'マイクを利用できません。接続を確認して、もう一度開始してください。'
            : event.error === 'language-not-supported'
              ? 'この言語の音声認識に対応していません。'
              : '音声認識のネットワークエラーが発生しました。接続を確認して、もう一度開始してください。',
        )
      } else if (event.error !== 'no-speech' && event.error !== 'aborted') {
        setError('音声を認識できませんでした。聞き取りを続けます。')
      }
    }
    recognition.onend = restartRecognition
    recognitionRef.current = recognition
    try {
      recognition.start()
    } catch {
      stopVoice()
      setError('音声認識を開始できませんでした。マイクの権限を確認してください。')
    }
  }

  const toggleScreen = async () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop())
      streamRef.current = null
      if (videoRef.current) videoRef.current.srcObject = null
      setScreenActive(false)
      setAttachScreen(false)
      return
    }
    if (screenRequestRef.current) return
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setError('このブラウザーでは画面共有を利用できません。')
      return
    }
    screenRequestRef.current = true
    setScreenStarting(true)
    setError('')
    let stream: MediaStream | null = null
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: false,
        selfBrowserSurface: 'exclude',
      } as DisplayMediaStreamOptions)
      if (!mountedRef.current) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }
      streamRef.current = stream
      const track = stream.getVideoTracks()[0]
      track?.addEventListener(
        'ended',
        () => {
          if (streamRef.current !== stream) return
          streamRef.current = null
          if (videoRef.current) videoRef.current.srcObject = null
          setScreenActive(false)
          setAttachScreen(false)
        },
        { once: true },
      )
      if (videoRef.current) {
        videoRef.current.srcObject = stream
        await videoRef.current.play()
      }
      if (!mountedRef.current) return
      if (track?.readyState !== 'live') return
      setScreenActive(true)
    } catch (e) {
      stream?.getTracks().forEach((track) => track.stop())
      streamRef.current = null
      if (videoRef.current) videoRef.current.srcObject = null
      if (mountedRef.current)
        setError((e as Error).name === 'NotAllowedError' ? '画面共有をキャンセルしました。' : '画面共有を開始できませんでした。')
    } finally {
      screenRequestRef.current = false
      if (mountedRef.current) setScreenStarting(false)
    }
  }

  return (
    <div className="live-controls" aria-label="音声会話と画面共有">
      <div className="live-control-buttons">
        <button
          type="button"
          className={`button small ${voiceActive ? 'primary' : ''}`}
          onClick={voiceActive ? stopVoice : startVoice}
          aria-pressed={voiceActive}
        >
          {voiceActive ? '音声会話を停止' : '音声会話を開始'}
        </button>
        <button
          type="button"
          className={`button small ${screenActive ? 'primary' : ''}`}
          onClick={toggleScreen}
          disabled={screenStarting}
        >
          {screenStarting ? '画面共有を開始中…' : screenActive ? '画面共有を停止' : '画面を共有'}
        </button>
        {screenActive && (
          <label className="live-option">
            <input type="checkbox" checked={attachScreen} onChange={(e) => setAttachScreen(e.target.checked)} />
            質問に画面を添付
          </label>
        )}
        {voiceActive && (
          <label className="live-option">
            <input
              type="checkbox"
              checked={readAnswers}
              onChange={(e) => {
                setReadAnswers(e.target.checked)
                if (!e.target.checked) {
                  const wasSpeaking = speakingRef.current
                  speechGenerationRef.current += 1
                  pendingSpeechRef.current = 0
                  window.speechSynthesis?.cancel()
                  speakingRef.current = false
                  if (wasSpeaking) resumeRef.current()
                }
              }}
            />
            回答を読み上げる
          </label>
        )}
      </div>
      <video ref={videoRef} className="live-screen-preview" muted playsInline hidden={!screenActive} />
      {voiceActive && (
        <p className="hint">
          聞き取り中。タブを開いたままなら他の画面に切り替えても動作しますが、ブラウザーや OS が停止すると中断されます。音声認識はブラウザーのサービスで処理される場合があります。
        </p>
      )}
      {queuedMessages > 0 && <p className="hint" role="status">音声メッセージを送信中または送信待ち：{queuedMessages} 件</p>}
      {screenActive && (
        <p className="hint">
          画面は常時送信されません。「質問に画面を添付」を選ぶと、送信時の静止画が会話に保存されます。画像は機微情報チェックの対象外です。
        </p>
      )}
      {error && <p className="live-error" role="status">{error}</p>}
    </div>
  )
}
