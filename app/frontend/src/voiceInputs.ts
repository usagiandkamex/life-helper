export function insertVoiceInputDraft<T extends { sequence: number }>(drafts: T[], message: T): T[] {
  return [...drafts.filter((draft) => draft.sequence !== message.sequence), message]
    .sort((a, b) => a.sequence - b.sequence)
}

export function voiceInputTarget(
  pending: Map<string, { turnId: string }>,
  turnId: string | null,
  replaying: boolean,
  lastSpoken?: string | null,
): { id: string; turnId: string } | undefined {
  if (!turnId || replaying) return undefined
  if (lastSpoken && pending.get(lastSpoken)?.turnId === turnId) return { id: lastSpoken, turnId }
  for (const [id, request] of pending) {
    if (request.turnId === turnId) return { id, turnId }
  }
}
