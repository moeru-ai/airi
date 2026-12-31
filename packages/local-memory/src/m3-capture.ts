import type { Authority, PreparedCapture } from './contracts'
import type { Excerpt } from './egress'

import { Buffer } from 'node:buffer'

import { bindEnvelope, envelopeHash } from './egress'

interface Packet {
  bytes: string
  keys: { id: string, revision: number, span: Excerpt['span'] }[]
}

interface Options {
  query: string
  baseBody: string
  authority: Authority
  check: () => void
  publish: (receipt: PreparedCapture) => void
}

function failure(reason: string): Error {
  return Object.assign(new Error(reason), { reason })
}

// A byte limit bounds candidate work. The host alone checks the provider token budget.
export function createCandidate({ query, baseBody, authority: { route }, check, publish }: Options) {
  const envelope = bindEnvelope(baseBody, route, query)
  if (!envelope)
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
      const bytes = envelope.serialize(evidence)
      if (!bytes)
        throw failure('counting_failed')
      const packet = Object.freeze({ bytes, keys: evidence.map(({ id, revision, span }) => ({ id, revision, span })) })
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
      publish({
        baseDigest: envelopeHash(baseBody),
        body: packet.bytes,
        bodyDigest: envelopeHash(packet.bytes),
        tokenizer: route.tokenizer,
        baseTokens: baseline,
        totalTokens: total,
      })
      return true
    },
  }
}
