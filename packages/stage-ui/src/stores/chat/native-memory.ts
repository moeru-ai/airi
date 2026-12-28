import type { FormationScope } from '@proj-airi/stage-shared/formation-contract-v1'

import type { ChatSessionRecord } from '../../types/chat-session'

import { persistedTurnOf } from './persisted-turn'

interface ConversationPort {
  route: (scope: FormationScope, signal: AbortSignal) => Promise<string | undefined>
  committed: (generation: string, user: string, assistant: string) => Promise<boolean>
}

let desktop: ConversationPort | undefined

/** Registered once by the desktop renderer. Web and pocket retain account memory. */
export function registerConversationMemory(port: ConversationPort) {
  desktop = port
}

export function createConversationMemory() {
  const turns = new Map<string, { session: string, generation?: string }>()

  async function begin(key: string, scope: FormationScope) {
    if (!desktop)
      return
    const lease: { session: string, generation?: string } = { session: scope.session }
    turns.set(key, lease)
    try {
      const generation = await desktop.route(scope, AbortSignal.timeout(100))
      if (turns.get(key) !== lease)
        return
      if (generation)
        lease.generation = generation
      else
        turns.delete(key)
    }
    catch {
      // If the desktop cannot attest to a route, send the ordinary turn without either memory source.

    }
  }

  function claimed(session: string) {
    return Array.from(turns.values()).some(turn => turn.session === session)
  }

  function committed(session: string, user: string, assistant: string, messages: ChatSessionRecord['messages']) {
    const key = JSON.stringify([session, user])
    const turn = turns.get(key)
    if (!desktop || !turn?.generation || !persistedTurnOf({ messages }, user, assistant))
      return
    const generation = turn.generation
    turn.generation = undefined
    // A hint only. Main must obtain the actual committed source independently.
    void desktop.committed(generation, user, assistant).catch(() => {})
  }

  return { begin, claimed, committed, finish: (key: string) => turns.delete(key) }
}
