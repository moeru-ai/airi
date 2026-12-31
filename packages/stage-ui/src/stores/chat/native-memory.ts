import type { FormationScope } from '@proj-airi/stage-shared/formation-contract-v1'
import type { MemoryProviderSelection } from '@proj-airi/stage-shared/memory-policy'

import type { ChatSessionRecord } from '../../types/chat-session'

import { persistedTurnOf } from './persisted-turn'

interface ConversationPort {
  retire?: (scope: FormationScope, ids: string[], whole?: boolean) => Promise<void>
  invalidate?: (session: string, next?: string) => Promise<void>
  deliver?: (generation: string, user: string, text: string, request: Request, selection: MemoryProviderSelection, shared: () => void) => Promise<Response>
  approveTool?: (generation: string, name: string, input: unknown) => Promise<boolean>
  exchange?: (generation: string, user: string, text: string, request: Request) => Promise<Response>
  release?: (generation: string) => Promise<void>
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
  interface Turn {
    session: string
    generation?: string
    shared?: boolean
    release: () => void
    commit?: Promise<unknown>
  }

  const turns = new Map<string, Turn>()
  const tails = new Map<string, Promise<void>>()

  function finish(key: string) {
    const turn = turns.get(key)
    if (!turn)
      return
    turns.delete(key)
    const generation = turn.generation
    if (turn.commit)
      void turn.commit.then(turn.release, turn.release)
    else if (generation && desktop?.release)
      void desktop.release(generation).then(turn.release, turn.release)
    else
      turn.release()
  }

  async function begin(key: string, scope: FormationScope, user: string, cancellation?: AbortSignal) {
    if (!desktop)
      return
    finish(key)
    const { session } = scope
    const previous = tails.get(session)
    const done = Promise.withResolvers<void>()
    const lease: Turn = { session, release: done.resolve }
    turns.set(key, lease)
    // A cancelled middle turn must not let its successor overtake a live stream.
    const tail = Promise.all([previous, done.promise]).then(() => {
      if (tails.get(session) === tail)
        tails.delete(session)
    })
    tails.set(session, tail)
    try {
      if (previous) {
        cancellation?.throwIfAborted()
        cancellation?.addEventListener('abort', lease.release, { once: true })
        try {
          await Promise.race([previous, done.promise])
        }
        finally {
          cancellation?.removeEventListener('abort', lease.release)
        }
      }
      if (cancellation?.aborted || turns.get(key) !== lease)
        return
      // Cold worker startup can outlast the recall deadline. Keep chat bounded independently.
      const timeout = AbortSignal.timeout(5000)
      const signal = cancellation ? AbortSignal.any([cancellation, timeout]) : timeout
      const generation = await desktop.route(scope, signal, user)
      if (signal.aborted || turns.get(key) !== lease) {
        if (generation)
          await desktop.release?.(generation)
        return
      }
      if (generation)
        lease.generation = generation
      else
        finish(key)
    }
    catch {
      // If the desktop cannot attest to a route, send the ordinary turn without either memory source.

    }
  }

  function claimed(session: string) {
    return Array.from(turns.values()).some(turn => turn.session === session)
  }

  function invalidate(session: string, next?: string) {
    tails.delete(session)
    for (const [key, lease] of turns) {
      if (lease.session === session) {
        turns.delete(key)
        lease.release()
      }
    }
    return desktop?.invalidate?.(session, next).catch(() => {})
  }

  function delivery(session: string, user: string, text: string, selection: MemoryProviderSelection) {
    const port = desktop?.deliver
    const lease = turns.get(JSON.stringify([session, user]))
    if (!port || !lease?.generation)
      return
    return (request: Request) => {
      if (!lease.generation || turns.get(JSON.stringify([session, user])) !== lease)
        return fetch(request, { redirect: 'error' })
      return port(lease.generation, user, text, request, selection, () => {
        lease.shared = true
      })
    }
  }

  function toolGuard(session: string, user: string) {
    const key = JSON.stringify([session, user])
    const lease = turns.get(key)
    if (!lease?.generation)
      return
    const generation = lease.generation
    return async (name: string, input: unknown) => {
      if (!lease.shared)
        return true
      if (turns.get(key) !== lease || !await desktop?.approveTool?.(generation, name, input))
        return false
      return turns.get(key) === lease && lease.generation === generation
    }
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
    const port = desktop
    const complete = async (reply?: string) => {
      try {
        if (persist)
          await persist()
        if (reply === undefined)
          await port.committed(generation, user, assistant)
        else
          await port.committed(generation, user, assistant, reply)
      }
      finally {
        await port.release?.(generation)
      }
    }
    // A hint only. Main must obtain the actual committed source independently.
    const message = desktop.exchange && messages.find(entry => entry.id === assistant)
    turn.commit = complete(typeof message?.content === 'string' ? message.content : undefined).catch(() => {})
  }

  return { begin, claimed, committed, delivery, toolGuard, invalidate, transport, finish }
}
