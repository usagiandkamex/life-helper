import { useCallback, useEffect, useRef, useState } from 'react'
import { createVoiceAudio, type Recognition } from '../voiceAudio'

type RecognitionConstructor = new () => Recognition
type SpeechWindow = Window & {
  SpeechRecognition?: RecognitionConstructor
  webkitSpeechRecognition?: RecognitionConstructor
}
type CaptureWindow = Window & {
  ImageCapture?: new (track: MediaStreamTrack) => { grabFrame: () => Promise<ImageBitmap> }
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
  const [voiceStatus, setVoiceStatus] = useState<'off' | 'starting' | 'listening' | 'speaking' | 'paused'>('off')
  const voiceActive = voiceStatus !== 'off'
  const [screenActive, setScreenActive] = useState(false)
  const [screenStarting, setScreenStarting] = useState(false)
  const [attachScreen, setAttachScreen] = useState(false)
  const [readAnswers, setReadAnswers] = useState(true)
  const [error, setError] = useState('')
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const screenRequestRef = useRef(false)
  const mountedRef = useRef(true)
  const readAnswersRef = useRef(true)
  const attachScreenRef = useRef(false)
  const audioRef = useRef<ReturnType<typeof createVoiceAudio> | null>(null)
  const voiceSessionRef = useRef<ReturnType<LiveConversationControlsProps['onVoiceStart']> | null>(null)

  const captureScreen = async (): Promise<File | null> => {
    const stream = streamRef.current
    const track = stream?.getVideoTracks().find((track) => track.readyState === 'live')
    if (!attachScreenRef.current || !track) return null
    const video = videoRef.current
    const ImageCaptureApi = (window as CaptureWindow).ImageCapture
    // A background tab can stop rendering its video element while the capture track remains live.
    let frame: ImageBitmap | undefined
    if (ImageCaptureApi && (document.hidden || !video || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA)) {
      try {
        frame = await new ImageCaptureApi(track).grabFrame()
      } catch {
        // A ready preview is still usable in the foreground.
      }
    }
    const stillShared = () => attachScreenRef.current && streamRef.current === stream && track.readyState === 'live'
    if (!stillShared()) {
      frame?.close()
      return null
    }
    const previewReady = !document.hidden && video && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
    const width = frame?.width ?? (previewReady ? video.videoWidth : 0)
    const height = frame?.height ?? (previewReady ? video.videoHeight : 0)
    if (!width || !height || track.muted) {
      frame?.close()
      throw new Error('共有画面を読み込めませんでした。共有する画面を開いたまま、もう一度送信してください。')
    }
    const scale = Math.min(1, 1600 / Math.max(width, height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
    const context = canvas.getContext('2d')
    try {
      if (!context) throw new Error('共有画面を画像にできませんでした。')
      context.drawImage(frame ?? video!, 0, 0, canvas.width, canvas.height)
    } finally {
      frame?.close()
    }
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.75))
    if (!stillShared()) return null
    if (!blob) throw new Error('共有画面を画像にできませんでした。')
    return new File([blob], `screen-${Date.now()}.jpg`, { type: 'image/jpeg' })
  }

  useEffect(() => {
    mountedRef.current = true
    captureRef.current = captureScreen
    const speak = (text: string) => {
      if (readAnswersRef.current) audioRef.current?.speak(text)
    }
    speakRef.current = speak
    return () => {
      mountedRef.current = false
      if (captureRef.current === captureScreen) captureRef.current = null
      if (speakRef.current === speak) speakRef.current = null
      audioRef.current?.stop()
      audioRef.current = null
      const stream = streamRef.current
      streamRef.current = null
      stream?.getTracks().forEach((track) => track.stop())
    }
  }, [captureRef, speakRef])

  const stopVoice = useCallback(() => {
    audioRef.current?.stop()
    audioRef.current = null
    setVoiceStatus('off')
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
    const audio = createVoiceAudio({
      recognition: new SpeechRecognitionApi(),
      synthesis: typeof SpeechSynthesisUtterance === 'function' ? window.speechSynthesis : undefined,
      createUtterance: (text) => new SpeechSynthesisUtterance(text),
      visibility: document,
      onMessage: session.onMessage,
      onStatus: setVoiceStatus,
      onError: setError,
      onFatal: (message) => {
        stopVoice()
        setError(message)
      },
    })
    audioRef.current = audio
    // Start the first playback inside the user gesture, before replies arrive over SSE.
    if (readAnswersRef.current && window.speechSynthesis && typeof SpeechSynthesisUtterance === 'function')
      audio.speak('音声会話を開始します。')
    else audio.start()
  }

  const toggleScreen = async () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop())
      streamRef.current = null
      if (videoRef.current) videoRef.current.srcObject = null
      attachScreenRef.current = false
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
          attachScreenRef.current = false
          setScreenActive(false)
          setAttachScreen(false)
        },
        { once: true },
      )
      if (track?.readyState !== 'live') throw new Error('No live display track')
      if (videoRef.current) videoRef.current.srcObject = stream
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
            <input type="checkbox" checked={attachScreen} onChange={(e) => {
              attachScreenRef.current = e.target.checked
              setAttachScreen(e.target.checked)
            }} />
            質問に画面を添付
          </label>
        )}
        {voiceActive && (
          <label className="live-option">
            <input
              type="checkbox"
              checked={readAnswers}
              onChange={(e) => {
                readAnswersRef.current = e.target.checked
                setReadAnswers(e.target.checked)
                if (!e.target.checked) audioRef.current?.mute()
                else audioRef.current?.speak('回答の読み上げを再開します。')
              }}
            />
            回答を読み上げる
          </label>
        )}
      </div>
      <video ref={videoRef} className="live-screen-preview" autoPlay muted playsInline hidden={!screenActive} />
      {voiceActive && (
        <>
          <p className="hint" role="status">{
            voiceStatus === 'listening' ? '聞き取り中。'
              : voiceStatus === 'speaking' ? '読み上げ中（マイクは一時停止）。'
              : voiceStatus === 'paused' ? 'ブラウザーが別画面での聞き取りを停止しました。このタブに戻ると再開します。'
              : 'マイクを準備中…'
          }</p>
          <p className="hint">
            デスクトップの対応ブラウザーでは、タブを開いたまま別画面で会話できます。ブラウザーや OS がページを停止すると中断されます。音声認識はブラウザーのサービスで処理される場合があります。
          </p>
        </>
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
