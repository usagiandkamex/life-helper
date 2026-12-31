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

export class TurnEventHolds {
  private turns = new Map<string, { holds: number; queue: (() => void)[] }>()

  hold(turnId: string): () => void {
    const state = this.turns.get(turnId) ?? { holds: 0, queue: [] }
    this.turns.set(turnId, state)
    state.holds += 1
    return () => {
      state.holds -= 1
      if (state.holds !== 0) return
      this.turns.delete(turnId)
      for (const run of state.queue) this.run(turnId, run)
    }
  }

  run(turnId: string, run: () => void): void {
    const state = this.turns.get(turnId)
    if (state) state.queue.push(run)
    else run()
  }
}
