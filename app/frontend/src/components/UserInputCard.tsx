import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api, ApiError, json } from '../api'
import type { UserInputItem } from '../chatItems'
import { insertVoiceDraft, type VoiceDraftBlock } from '../voiceDrafts'

const CUSTOM_ANSWER = '__custom__'

export function UserInputCard({ item, onSubmitDrafts }: {
  item: UserInputItem
  onSubmitDrafts?: (sequences: number[]) => (sent: boolean) => void
}) {
  const initialDrafts = item.voiceDrafts ?? []
  const initialText = initialDrafts.map((draft) => draft.text).join('\n\n')
  const [selection, setSelection] = useState<number | string>(
    initialDrafts.length && item.allowFreeform ? CUSTOM_ANSWER : item.choices.length ? 0 : item.allowFreeform ? CUSTOM_ANSWER : '',
  )
  const [customAnswer, setCustomAnswer] = useState(initialText)
  const answerRef = useRef(initialText)
  const blockRef = useRef<VoiceDraftBlock | undefined>(
    initialDrafts.length ? { entries: initialDrafts, text: initialText } : undefined,
  )
  const seenDraftsRef = useRef(new Set(initialDrafts.map((draft) => draft.sequence)))
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const isFreeform = !item.choices.length || selection === CUSTOM_ANSWER
  const choiceIndex = typeof selection === 'number' ? selection : -1
  const answer = isFreeform ? customAnswer : item.choices[choiceIndex] ?? ''

  useEffect(() => {
    let updated = false
    for (const draft of item.voiceDrafts ?? []) {
      if (seenDraftsRef.current.has(draft.sequence)) continue
      seenDraftsRef.current.add(draft.sequence)
      const result = insertVoiceDraft(answerRef.current, blockRef.current, draft)
      answerRef.current = result.input
      blockRef.current = result.block
      updated = true
    }
    if (updated) {
      setCustomAnswer(answerRef.current)
      if (item.allowFreeform) setSelection(CUSTOM_ANSWER)
    }
  }, [item.voiceDrafts, item.allowFreeform])

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (sending || !answer.trim()) return
    setSending(true)
    setError('')
    const finishDrafts = onSubmitDrafts?.(
      isFreeform ? (item.voiceDrafts ?? []).filter((draft) => answer.includes(draft.text)).map((draft) => draft.sequence) : [],
    )
    let sent = false
    const send = (confirmSensitive = false) =>
      api(`/api/turns/${item.turnId}/inputs/${item.id}`, {
        method: 'POST',
        body: json({
          answer: isFreeform ? answer : '',
          freeform: isFreeform,
          choice_index: isFreeform ? undefined : choiceIndex,
          confirm_sensitive: confirmSensitive,
        }),
      })
    try {
      try {
        await send()
        sent = true
      } catch (e) {
        if (!(e instanceof ApiError && e.code === 'sensitive_data')) throw e
        if (window.confirm(`${e.message}\nこの回答を Copilot に送信しますか？`)) {
          await send(true)
          sent = true
        }
      }
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 409)) setError((e as Error).message)
    } finally {
      finishDrafts?.(sent)
      setSending(false)
    }
  }

  if (item.status !== 'pending') {
    const status =
      item.status === 'answered'
        ? `回答しました${item.answer ? `：${item.answer}` : ''}`
        : item.status === 'expired'
          ? '時間切れになりました。必要なら、もう一度質問してください。'
          : '回答が中断されました。'
    return (
      <div className={`msg user-input ${item.status}`}>
        <p className="user-input-question">{item.question}</p>
        {status}
      </div>
    )
  }

  return (
    <form className="msg user-input pending" onSubmit={submit}>
      <p className="user-input-question">{item.question}</p>
      {item.choices.length > 0 && (
        <fieldset disabled={sending}>
          <legend>回答を選んでください</legend>
          {item.choices.map((choice, index) => (
            <label key={index}>
              <input
                type="radio"
                name={`user-input-${item.id}`}
                value={index}
                checked={selection === index}
                onChange={() => setSelection(index)}
              />
              {choice}
            </label>
          ))}
          {item.allowFreeform && (
            <label>
              <input
                type="radio"
                name={`user-input-${item.id}`}
                value={CUSTOM_ANSWER}
                checked={selection === CUSTOM_ANSWER}
                onChange={() => setSelection(CUSTOM_ANSWER)}
              />
              自分で入力
            </label>
          )}
        </fieldset>
      )}
      {isFreeform && (
        <textarea
          aria-label="回答"
          value={customAnswer}
          onChange={(e) => {
            answerRef.current = e.target.value
            setCustomAnswer(e.target.value)
          }}
          disabled={sending}
          rows={2}
          autoFocus={isFreeform}
        />
      )}
      {!item.allowFreeform && customAnswer && <p className="hint">未送信の音声入力：{customAnswer}</p>}
      <div className="user-input-actions">
        <button className="button primary small" type="submit" disabled={sending || !answer.trim()}>
          {sending ? '送信中…' : '回答する'}
        </button>
      </div>
      {error && <p className="error-text">{error}</p>}
    </form>
  )
}
