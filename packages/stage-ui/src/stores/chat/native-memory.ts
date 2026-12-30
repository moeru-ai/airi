import type { FormationScope } from '@proj-airi/stage-shared/formation-contract-v1'

import type { ChatSessionRecord } from '../../types/chat-session'

import { persistedTurnOf } from './persisted-turn'

interface ConversationPort {
  retire?: (scope: FormationScope, ids: string[], whole?: boolean) => Promise<void>
  invalidate?: (session: string, next?: string) => Promise<void>
  deliver?: (generation: string, user: string, text: string, request: Request) => Promise<Response>
  exchange?: (generation: string, user: string, text: string, request: Request) => Promise<Response>
  route: (scope: FormationScope, signal: AbortSignal, user: string) => Promise<string | undefined>
  committed: (generation: string, user: string, assistant: string, reply?: string) => Promise<boolean>
}

let desktop: ConversationPort | undefined

/** Registered once by the desktop renderer. Web and pocket retain account memory. */
export function registerConversationMemory(port: ConversationPort) {
  desktop = port
}

export async function retireConversation(owner: Pick<ChatSessionRecord['meta'], 'userId' | 'characterId'>, session: string) {
  await desktop?.retire?.({ user: owner.userId, character: owner.characterId, session }, [], true)
}

export async function retireConversationSources(meta: ChatSessionRecord['meta'] | undefined, removed: ChatSessionRecord['messages']) {
  if (!desktop?.retire || !meta || !removed.length)
    return
  const scope = { user: meta.userId, character: meta.characterId, session: meta.sessionId }
  const ids = removed.flatMap(message => message.id ? [message.id] : [])
  for (let start = 0; start < ids.length; start += 64)
    await desktop.retire(scope, ids.slice(start, start + 64))
}

export function createConversationMemory() {
  const turns = new Map<string, { session: string, generation?: string }>()

  async function begin(key: string, scope: FormationScope, user: string) {
    if (!desktop)
      return
    const lease: { session: string, generation?: string } = { session: scope.session }
    turns.set(key, lease)
    try {
      const generation = await desktop.route(scope, AbortSignal.timeout(100), user)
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

  function invalidate(session: string, next?: string) {
    for (const [key, lease] of turns) {
      if (lease.session === session)
        turns.delete(key)
    }
    return desktop?.invalidate?.(session, next).catch(() => {})
  }

  function delivery(session: string, user: string, text: string) {
    const port = desktop?.deliver
    const lease = turns.get(JSON.stringify([session, user]))
    if (!port || !lease?.generation)
      return
    return (request: Request) => lease.generation ? port(lease.generation, user, text, request) : fetch(request)
  }

  function transport(session: string, user: string, text: string) {
    const port = desktop?.exchange
    if (!port)
      return
    const key = JSON.stringify([session, user])
    return (request: Request) => port(turns.get(key)?.generation ?? '', user, text, request)
  }

  function committed(session: string, user: string, assistant: string, messages: ChatSessionRecord['messages'], persist?: () => Promise<void>) {
    const key = JSON.stringify([session, user])
    const turn = turns.get(key)
    if (!desktop || !turn?.generation || !persistedTurnOf({ messages }, user, assistant))
      return
    const generation = turn.generation
    turn.generation = undefined
    // A hint only. Main must obtain the actual committed source independently.
    if (desktop.exchange) {
      const message = messages.find(entry => entry.id === assistant)
      if (typeof message?.content === 'string') {
        const content = message.content
        const port = desktop
        void Promise.resolve(persist?.()).then(() => port.committed(generation, user, assistant, content)).catch(() => {})
      }
      return
    }
    const port = desktop
    if (persist)
      void persist().then(() => port.committed(generation, user, assistant)).catch(() => {})
    else
      void port.committed(generation, user, assistant).catch(() => {})
  }

  return { begin, claimed, committed, delivery, invalidate, transport, finish: (key: string) => turns.delete(key) }
}
