export type VoiceDraft = { sequence: number; text: string }
export type VoiceDraftBlock = { entries: VoiceDraft[]; text: string }

export function insertVoiceDraft(
  current: string,
  previous: VoiceDraftBlock | undefined,
  message: VoiceDraft,
): { input: string; block: VoiceDraftBlock } {
  let index = previous ? current.indexOf(previous.text) : -1
  while (previous && index >= 0) {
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
