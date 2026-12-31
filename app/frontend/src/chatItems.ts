import type {
  ApprovalStatus,
  AttachmentInfo,
  ChartData,
  FollowUpMode,
  GeneratedImage,
  HistoryMessage,
  Screenshot,
  SentAttachment,
  TurnEvent,
} from './types'

// url: a thumbnail of an image attached in this browser session (data: URL; CSP allows no blob: images).
export type ShownAttachment = AttachmentInfo & { url?: string }

// thumbnails: the images' data URLs by their place among the files sent (missing ones are shown by name).
export function shownAttachments(items: SentAttachment[], thumbnails: (string | undefined)[]): ShownAttachment[] {
  return items.map(({ index, ...a }) => ({ ...a, url: a.kind === 'image' ? thumbnails[index] : undefined }))
}

export type ApprovalItem = {
  kind: 'approval'
  id: string
  turnId: string
  path: string
  diff: string
  status: ApprovalStatus
  written?: boolean
}

export type UserInputItem = {
  kind: 'input'
  id: string
  turnId: string
  question: string
  choices: string[]
  allowFreeform: boolean
  status: 'pending' | 'answered' | 'cancelled' | 'expired'
  answer?: string
  voiceDrafts?: { text: string; sequence: number }[]
}

export type Item =
  // at: when the message was posted (ISO 8601), shown next to it; missing while an answer is still being written,
  // and on the messages of conversations from before the time was recorded.
  | { kind: 'user'; text: string; attachments?: ShownAttachment[]; at?: string }
  | { kind: 'assistant'; text: string; streaming?: boolean; at?: string }
  | {
      kind: 'tool'
      id?: string
      name: string
      args: string
      success?: boolean
      error?: string
      subagent?: boolean
      chart?: ChartData
      screenshot?: Screenshot
      image?: GeneratedImage
    }
  | { kind: 'file_write'; path: string; diff: string }
  | ApprovalItem
  | UserInputItem
  | { kind: 'error'; message: string }
  | { kind: 'note'; text: string }

// turnId is the chat turn the events belong to; approval cards post their decision to it.
// thumbnails: those of the files sent with a 'user' event's message, when this browser sent them.
export function applyEvent(
  items: Item[],
  ev: TurnEvent,
  turnId = '',
  thumbnails: (string | undefined)[] = [],
): Item[] {
  const next = [...items]
  // The streaming assistant, if any: the answer's continuation appends to it as more deltas arrive.
  const streaming = next.findLastIndex((i) => i.kind === 'assistant' && i.streaming)
  const current = streaming >= 0 ? (next[streaming] as Extract<Item, { kind: 'assistant' }>) : null
  const closeStreaming = () => {
    if (current) next[streaming] = { ...current, streaming: false }
  }
  const approvalIndex = (id: string) => next.findIndex((i) => i.kind === 'approval' && i.id === id)
  switch (ev.type) {
    case 'delta':
      if (current) next[streaming] = { ...current, text: current.text + ev.text }
      else next.push({ kind: 'assistant', text: ev.text, streaming: true })
      return next
    case 'message':
      if (current) next[streaming] = { kind: 'assistant', text: ev.content, at: ev.at }
      else if (ev.content) next.push({ kind: 'assistant', text: ev.content, at: ev.at })
      return next
    case 'tool_start':
      closeStreaming()
      next.push({ kind: 'tool', id: ev.id, name: ev.name, args: ev.args, subagent: ev.subagent })
      return next
    case 'tool_end': {
      const idx = next.findIndex((i) => i.kind === 'tool' && i.id === ev.id)
      if (idx >= 0)
        next[idx] = {
          ...(next[idx] as Extract<Item, { kind: 'tool' }>),
          success: ev.success,
          error: ev.error,
          chart: ev.chart,
          screenshot: ev.screenshot,
          image: ev.image,
        }
      return next
    }
    case 'file_write': {
      // A write the user approved on a card is shown on that card instead of a separate line.
      const idx = ev.approval_id ? approvalIndex(ev.approval_id) : -1
      if (idx >= 0) {
        next[idx] = { ...(next[idx] as ApprovalItem), written: true }
        return next
      }
      closeStreaming()
      next.push({ kind: 'file_write', path: ev.path, diff: ev.diff })
      return next
    }
    case 'approval_request':
      if (approvalIndex(ev.id) >= 0) return items
      closeStreaming()
      next.push({ kind: 'approval', id: ev.id, turnId, path: ev.path, diff: ev.diff, status: 'pending' })
      return next
    case 'approval_result': {
      const idx = approvalIndex(ev.id)
      if (idx >= 0) next[idx] = { ...(next[idx] as ApprovalItem), status: ev.status }
      return next
    }
    case 'input_request':
      if (next.some((item) => item.kind === 'input' && item.id === ev.id)) return items
      closeStreaming()
      next.push({
        kind: 'input',
        id: ev.id,
        turnId,
        question: ev.question,
        choices: ev.choices,
        allowFreeform: ev.allow_freeform,
        status: 'pending',
      })
      return next
    case 'input_result': {
      const idx = next.findIndex((item) => item.kind === 'input' && item.id === ev.id)
      if (idx >= 0) next[idx] = { ...(next[idx] as UserInputItem), status: ev.status, answer: ev.answer }
      return next
    }
    case 'error':
      closeStreaming()
      next.push({ kind: 'error', message: ev.message })
      return next
    case 'follow_up':
      // Only in automation runs: the answers below replied to a second request, not to the instruction.
      closeStreaming()
      next.push({ kind: 'note', text: '結果の報告を依頼し直しました' })
      return next
    case 'user':
      // Copilot took a waiting message: finalize the answer so far so the follow-up, and the continuation Copilot
      // writes after it, keep the order the reloaded history shows (a 'now' message joins the same turn's answer).
      closeStreaming()
      next.push({
        kind: 'user',
        text: ev.text,
        attachments: ev.attachments && shownAttachments(ev.attachments, thumbnails),
        at: ev.at,
      })
      return next
    case 'done':
    case 'end':
      closeStreaming()
      return next
    default:
      return items
  }
}

export function fromHistory(messages: HistoryMessage[]): Item[] {
  return messages.map((m, index) =>
    m.role === 'tool'
      ? { kind: 'tool', name: m.name, args: m.args, success: true, subagent: m.subagent, image: m.image }
      : m.role === 'user'
        ? { kind: 'user', text: m.content, attachments: m.attachments, at: m.at }
        : m.role === 'input'
          ? {
              kind: 'input',
              id: `history-${index}`,
              turnId: '',
              question: m.question,
              choices: m.choices,
              allowFreeform: m.allow_freeform,
              status: 'answered',
              answer: m.answer,
            }
          : { kind: 'assistant', text: m.content, at: m.at },
  )
}

// A message sent while the chat answers that Copilot has not taken yet; it is shown above the composer.
export type WaitingMessage = { id: string; text: string; mode: FollowUpMode; attachments?: AttachmentInfo[] }

export function applyWaitingEvent(waiting: WaitingMessage[], ev: TurnEvent): WaitingMessage[] {
  switch (ev.type) {
    case 'queued':
      return waiting.some((m) => m.id === ev.id)
        ? waiting
        : [...waiting, { id: ev.id, text: ev.text, mode: ev.mode, attachments: ev.attachments }]
    case 'user':
    case 'unqueued':
      return waiting.some((m) => m.id === ev.id) ? waiting.filter((m) => m.id !== ev.id) : waiting
    case 'end':
      // What was still waiting comes back in end.unsent.
      return waiting.length ? [] : waiting
    default:
      return waiting
  }
}

export const TOOL_LABELS: Record<string, string> = {
  ask_user: '確認中',
  view: 'ファイルを読む',
  grep: '知識を検索',
  rg: '知識を検索',
  glob: 'ファイルを探す',
  // create / edit are no longer exposed, but older conversations still show them in their history.
  create: 'ファイルを作成',
  edit: 'ファイルを編集',
  write_knowledge_file: 'ファイルに保存',
  edit_knowledge_file: 'ファイルを編集',
  web_fetch: 'Web ページを参照',
  skill: 'スキルを使用',
  task: '調査を任せる',
  browser_open: 'ブラウザで開く',
  browser_read: 'ページを読む',
  browser_click: 'ページをクリック',
  browser_fill: 'フォームに入力',
  browser_scroll: 'ページをスクロール',
  browser_screenshot: 'スクリーンショット',
}
