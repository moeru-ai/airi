import type { Route } from './contracts'

import { createHash } from 'node:crypto'

interface Envelope {
  model: string
  messages?: unknown[]
  input?: unknown[]
  [key: string]: unknown
}

export function envelopeHash(body: string): string {
  return createHash('sha256').update(body).digest('hex')
}

export function envelopeWithData(base: Envelope, protocol: Route['protocol'], data: string): string | undefined {
  const field = protocol === 'chat' ? 'messages' : 'input'
  const entries = base[field]
  if (!entries?.length)
    return
  const last = entries.at(-1) as { role?: string } | undefined
  if (last?.role !== 'user')
    return
  const context = protocol === 'chat'
    ? { role: 'user', content: data }
    : { type: 'message', role: 'user', content: [{ type: 'input_text', text: data }] }
  return JSON.stringify({ ...base, [field]: [...entries.slice(0, -1), context, last] })
}
