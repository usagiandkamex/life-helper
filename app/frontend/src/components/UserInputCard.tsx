import { useState, type FormEvent } from 'react'
import { api, ApiError, json } from '../api'
import type { UserInputItem } from '../chatItems'

const CUSTOM_ANSWER = '__custom__'

export function UserInputCard({ item }: { item: UserInputItem }) {
  const [selection, setSelection] = useState(item.choices[0] ?? (item.allowFreeform ? CUSTOM_ANSWER : ''))
  const [customAnswer, setCustomAnswer] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const isFreeform = !item.choices.length || selection === CUSTOM_ANSWER
  const answer = isFreeform ? customAnswer : selection

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!answer.trim()) return
    setSending(true)
    setError('')
    try {
      await api(`/api/turns/${item.turnId}/inputs/${item.id}`, {
        method: 'POST',
        body: json({ answer, freeform: isFreeform }),
      })
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 409)) setError((e as Error).message)
    } finally {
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
    return <div className={`msg user-input ${item.status}`}>{status}</div>
  }

  return (
    <form className="msg user-input pending" onSubmit={submit}>
      <p className="user-input-question">{item.question}</p>
      {item.choices.length > 0 && (
        <fieldset>
          <legend>回答を選んでください</legend>
          {item.choices.map((choice, index) => (
            <label key={`${choice}-${index}`}>
              <input
                type="radio"
                name={`user-input-${item.id}`}
                value={choice}
                checked={selection === choice}
                onChange={() => setSelection(choice)}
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
          onChange={(e) => setCustomAnswer(e.target.value)}
          rows={2}
          autoFocus={isFreeform}
        />
      )}
      <div className="user-input-actions">
        <button className="button primary small" type="submit" disabled={sending || !answer.trim()}>
          {sending ? '送信中…' : '回答する'}
        </button>
      </div>
      {error && <p className="error-text">{error}</p>}
    </form>
  )
}
