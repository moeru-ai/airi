import type { Authority, Evidence } from './contracts'
import type { Envelope } from './egress'

import { Buffer } from 'node:buffer'

import { envelopeHash, envelopeQuery, envelopeWithData } from './egress'

interface Excerpt {
  id: string
  revision: number
  span: { start: number, end: number }
  proof: string
  text: string
  temporal?: Evidence['temporal']
  edges?: { id: string, revision: number, span: { start: number, end: number }, text?: string }[]
}

interface Packet {
  bytes: string
  keys: { id: string, revision: number, span: Excerpt['span'] }[]
}

interface Options {
  query: string
  baseBody: string
  authority: Authority
  check: () => void
  publish: (receipt: { bytes: string, packetSha256: string, baseTokens: number, totalTokens: number }) => void
}

function failure(reason: string): Error {
  return Object.assign(new Error(reason), { reason })
}

// A byte limit bounds candidate work. The host alone checks the provider token budget.
export function createCandidate({ query, baseBody, authority, check, publish }: Options) {
  const route = authority.route
  let base: Envelope
  try {
    base = JSON.parse(baseBody)
  }
  catch {
    throw failure('counting_failed')
  }
  const latestText = base && envelopeQuery(base, route)
  if (!latestText)
    throw failure('counting_failed')
  const projected = latestText?.replace(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\] /u, '')
  // AIRI's runtime-context segment follows the original authored text.
  const contextPrefix = `${query}\n[Context]\n- system:airi-runtime-prompt: `
  const boundContext = projected?.startsWith(contextPrefix) && projected.length > contextPrefix.length
  if (latestText !== query && projected !== query && !boundContext)
    throw failure('counting_failed')
  const count = (bytes: string) => {
    check()
    return Buffer.byteLength(bytes)
  }
  const baseline = count(baseBody)
  const window = 131072
  const available = Math.max(0, window - baseline)
  const spend = Math.min(8192, Math.floor(0.20 * available))
  const issued = new WeakSet<Packet>()
  let committed = false
  return {
    tokenizer: () => ({ id: route.tokenizer, count: (packet: Packet) => count(packet.bytes) - baseline }),
    policy: () => ({ used: baseline, available, spend, window, share: 0.20 }),
    format(_lease: object, evidence: Excerpt[]): Packet {
      const excerpts = evidence.map(({ id, revision, span, proof, text, temporal, edges }) => ({
        id,
        revision,
        span,
        proof,
        text,
        ...(temporal ? { temporal } : {}),
        ...(edges?.length ? { edges: edges.map(({ id, revision, span, text }) => ({ id, revision, span, text })) } : {}),
      }))
      const bytes = envelopeWithData(base, route.protocol, JSON.stringify(excerpts))
      if (!bytes)
        throw failure('counting_failed')
      const packet = Object.freeze({ bytes, keys: excerpts.map(({ id, revision, span }) => ({ id, revision, span })) })
      issued.add(packet)
      return packet
    },
    commit({ packet }: { packet: Packet }, authorize: () => boolean): boolean {
      if (committed || !issued.has(packet))
        return false
      const total = count(packet.bytes)
      if (total <= baseline || total - baseline > spend || total > window || !authorize())
        return false
      check()
      committed = true
      publish({ bytes: packet.bytes, packetSha256: envelopeHash(packet.bytes), baseTokens: baseline, totalTokens: total })
      return true
    },
    ordinaryBytes: () => baseBody,
  }
}
