import type { WSContext } from 'hono/ws'
import type Redis from 'ioredis'

import type { ChatService } from '../../../services/domain/chats'
import type { ChatWsRuntime } from '../runtime'

import { describe, expect, it, vi } from 'vitest'

import { createChatWsV2Handlers } from './index'

describe('createChatWsV2Handlers cookie pre-authentication', () => {
  it('registers a pre-authenticated cookie upgrade on open and restores the payload limit without closing', () => {
    const restorePayloadLimit = vi.fn()
    const resolveUserId = vi.fn(async () => null)
    const runtime: ChatWsRuntime = {
      registry: {
        add: vi.fn(),
        remove: vi.fn(),
      },
      broadcast: {
        ensureSubscribed: vi.fn(),
        maybeUnsubscribe: vi.fn(),
      },
    } as unknown as ChatWsRuntime

    const setupPeer = createChatWsV2Handlers(
      {} as unknown as ChatService,
      {} as unknown as Redis,
      'instance-1',
      resolveUserId,
      null,
      runtime,
      restorePayloadLimit,
    )

    const hooks = setupPeer('cookie-user-1')
    const rawSocket = { id: 'raw-socket' }
    const ws = {
      raw: rawSocket,
      close: vi.fn(),
      send: vi.fn(),
    } as unknown as WSContext

    hooks.onOpen?.(new Event('open'), ws)
    expect(restorePayloadLimit).toHaveBeenCalledExactlyOnceWith(rawSocket)

    // A non-authenticate frame must not trigger the unauthenticated close gate.
    hooks.onMessage?.({ data: '{"type":"ping"}' } as MessageEvent, ws)
    expect(ws.close).not.toHaveBeenCalled()
    expect(resolveUserId).not.toHaveBeenCalled()

    hooks.onClose?.(new CloseEvent('close'), ws)
  })
})
