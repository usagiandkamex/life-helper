export type VoiceDraft = { sequence: number; text: string }
export type VoiceDraftBlock = { entries: VoiceDraft[]; text: string }

export function sequenceReturnedDrafts(messages: { text: string; sequence?: number }[]): VoiceDraft[] {
  const result: VoiceDraft[] = []
  for (let i = 0; i < messages.length;) {
    const message = messages[i]
    if (message.sequence !== undefined) {
      result.push({ text: message.text, sequence: message.sequence })
      i += 1
      continue
    }
    let end = i
    while (end < messages.length && messages[end].sequence === undefined) end += 1
    const next = messages[end]?.sequence
    const previous = result.at(-1)?.sequence
    const start = previous ?? (next === undefined ? 0 : next - 1)
    const limit = next ?? start + 1
    for (let j = i; j < end; j += 1) {
      result.push({ text: messages[j].text, sequence: start + (limit - start) * (j - i + 1) / (end - i + 1) })
    }
    i = end
  }
  return result
}

export function insertVoiceDraft(
  current: string,
  previous: VoiceDraftBlock | undefined,
  message: VoiceDraft,
): { input: string; block: VoiceDraftBlock } {
  let index = previous?.text ? current.indexOf(previous.text) : -1
  while (previous?.text && index >= 0) {
    const end = index + previous.text.length
    if ((index === 0 || current.slice(index - 2, index) === '\n\n') &&
        (end === current.length || current.slice(end, end + 2) === '\n\n')) break
    index = current.indexOf(previous.text, index + 1)
  }
  const entries = [...(index >= 0 ? previous!.entries : []), message].sort((a, b) => a.sequence - b.sequence)
  const text = entries.map((entry) => entry.text).join('\n\n')
  const input = index >= 0
    ? current.slice(0, index) + text + current.slice(index + previous!.text.length)
    : [text, current.trim()].filter(Boolean).join('\n\n')
  return { input, block: { entries, text } }
}

export function submittedVoiceDrafts(answer: string, drafts: VoiceDraft[]): number[] {
  const used: { start: number; end: number }[] = []
  const sequences: number[] = []
  for (const draft of drafts) {
    if (!draft.text) continue
    let start = answer.indexOf(draft.text)
    while (start >= 0 && used.some((range) => start < range.end && start + draft.text.length > range.start))
      start = answer.indexOf(draft.text, start + 1)
    if (start < 0) continue
    used.push({ start, end: start + draft.text.length })
    sequences.push(draft.sequence)
  }
  return sequences
}
