import { createHash } from 'node:crypto'

import { checkpointError } from './checkpoint-error'
import { createCandidate } from './m3-capture'
/* eslint-disable no-restricted-syntax -- The pinned Node ESM loader resolves the verified JavaScript snapshot by filename. */
import { channels, highestTime, inView, recordKey, runtimeContract, wireView } from './retrieval/evidence/contract.mjs'
import { interpretQuery } from './retrieval/interpretation/v2/interpret-lifecycle.mjs'
import { planInlineEpisode, validateInlineEpisode } from './retrieval/interpretation/v5/inline-episode-v5.mjs'
import { createIntelAdapter } from './retrieval/interpretation/v5/intel-route-v4.mjs'
import { interpretMemory } from './retrieval/interpretation/v5/interpret-historical-v4.mjs'
import { warmMatchPatterns } from './retrieval/interpretation/v5/language-v4.mjs'
import { issueLease } from './retrieval/interpretation/v5/trusted-route-v4.mjs'
import { normalizeQuery } from './retrieval/system/protocol.mjs'
/* eslint-enable no-restricted-syntax */

const history = ['closed', 'superseded']
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

function captureRoute(input) {
  return Boolean(input.v5?.m3 && input.v5.captureBody)
}

const reasons = {
  no_recall_intent: 'intentional-abstention',
  ambiguous_reference: 'ambiguous',
  ambiguous_association: 'ambiguous',
  invalid_input: 'invalid-scope',
  invalid_request_identity: 'invalid-scope',
  unauthorized: 'restricted',
  unauthorized_view: 'restricted',
  query_ineligible: 'restricted',
  unavailable: 'worker-unavailable',
  invalid_runtime_reply: 'internal-failure',
  hydration_unavailable: 'stale-revision',
  stale: 'stale-revision',
  source_invalidated: 'stale-revision',
  route_changed: 'route-invalidation',
  tokenizer_unavailable: 'token-authority-unavailable',
  tokenizer_changed: 'token-authority-unavailable',
  counting_failed: 'token-authority-unavailable',
  serialization_denied: 'final-egress-unavailable',
  deadline: 'deadline',
  overload: 'overload',
  cancelled: 'cancelled',
  error: 'internal-failure',
}

export function loadProfile() {
  warmMatchPatterns()
  const now = 0
  const aliases = [{ form: 'Aster Vale', id: 'synthetic-aster' }]
  const context = [{ id: 'synthetic-context', revision: 1, text: 'We were just discussing Aster Vale.', observedAt: now }]
  const source = { id: 'synthetic-source', revision: 1, observedAt: now, state: 'active', text: 'Aster Vale prefers mint.' }
  interpretQuery({ ...source, text: 'Does she prefer mint?' }, { aliases, context, now }, 'context-ellipsis')
  interpretQuery({ ...source, text: 'Does Aster Vale use a paper ruler?' }, { aliases, context: [], now }, 'context-ellipsis')
  interpretMemory(source, { aliases, context: [], now })
  interpretMemory({ ...source, text: 'Aster Vale uses a paper ruler.' }, { aliases, context: [], now })
  const warmup = [
    'क्या Aster Vale तुलसी पसंद करता है?',
    'Aster Vale কি তুলসী পছন্দ করে?',
    'Aster Valeはミントが好きですか？',
  ]
  for (const text of warmup) {
    const sample = { ...source, text }
    interpretQuery(sample, { aliases, context: [], now }, 'context-ellipsis')
    interpretMemory(sample, { aliases, context: [], now })
  }
  const scope = { userId: 'synthetic-readiness', characterId: 'synthetic-readiness' }
  const episodeAliases = [{ id: 'synthetic-studio', form: 'Alder Studio' }]
  const episode = planInlineEpisode({
    ...source,
    scope,
    text: 'What happened at Alder Studio during model painting?',
  }, { aliases: episodeAliases, now })
  validateInlineEpisode(episode, [{
    ...source,
    scope,
    origin: 'user',
    provenance: 'verified',
    text: 'I was at Alder Studio during model painting, we inspected the finished panel',
  }], { ...scope, scopeMode: 'exact' }, () => episodeAliases, () => {})
  return { id: 'byte-limit' }
}

/** Pack an already verified formation proof through the existing capture authority. */
export function captureFormation(input, result, tokenizer, check, traced, proofKind = 'claim') {
  if (result.status !== 'attachable')
    return result
  const { authority, v5 } = input
  const route = captureRoute(input)
  if (!route)
    return { status: 'token-authority-unavailable' }
  let capture
  const publish = ({ bytes, packetSha256, baseTokens, totalTokens }) => {
    capture = { baseDigest: sha(v5.captureBody), body: bytes, bodyDigest: packetSha256, tokenizer: authority.route.tokenizer, baseTokens, totalTokens }
  }
  const prompt = createCandidate({ query: input.query, baseBody: v5.captureBody, authority, check, publish })
  const counter = prompt.tokenizer()
  const packet = prompt.format(authority.route, result.evidence.map(({ terminal: proof }) => ({
    id: proof.item,
    revision: proof.revision,
    span: { start: proof.span[0], end: proof.span[1] },
    proof: proofKind,
    text: proof.quote,
    temporal: proof.temporal,
  })))
  const policy = prompt.policy()
  const tokens = counter.count(packet)
  if (tokens <= 0 || tokens > Math.min(policy.spend, policy.available, Math.floor(policy.window * policy.share)))
    return { status: 'no-relevant-evidence' }
  check()
  if (!prompt.commit({ packet, requestId: 1 }, () => {
    check()
    return true
  }) || !capture) {
    return { status: 'final-egress-unavailable' }
  }
  return { ...result, capture, ...(traced ? { trace: { status: 'attached', stage: 'authorization', timingsMs: {}, trace: { formationExactSlot: true } } } : {}) }
}

/** Validate the exact projected setting/activity intersection using the inherited inline validator. */
export function captureFormationEpisode(input, lookup, tokenizer, check, traced) {
  const { authority, v5 } = input
  if (!captureRoute(input))
    return { status: 'token-authority-unavailable' }
  const scope = { userId: authority.scope.user, characterId: authority.scope.character }
  const typed = planInlineEpisode({ text: input.query, scope }, { aliases: lookup.aliases, now: v5.now })
  if (!typed || typed.intent !== 'episode')
    return { status: typed?.intent === 'ambiguous' ? 'ambiguous' : 'no-relevant-evidence' }
  if (lookup.overflow)
    return { status: 'ambiguous' }
  const sources = lookup.sources.map(row => ({ id: row.evidence.item, revision: row.evidence.revision, scope, text: row.record.source.text, state: 'active', observedAt: row.record.source.at, validFrom: row.validFrom, origin: 'user', provenance: 'verified', reviewedLabel: 'normal' }))
  const aliases = source => lookup.sources.find(row => row.evidence.item === source.id && row.evidence.revision === source.revision)?.record.entities?.flatMap(entity => [entity.name, ...entity.aliases].map(form => ({ id: entity.id, form }))) ?? []
  const validated = validateInlineEpisode(typed, sources, { ...scope, scopeMode: 'exact' }, aliases, check)
  const selected = validated.ranked[0]?.evidence
  if (!selected)
    return { status: validated.reason === 'ambiguous_reference' ? 'ambiguous' : 'no-relevant-evidence' }
  const exact = lookup.sources.find(row => row.evidence.item === selected.id && row.evidence.revision === selected.revision)
  if (!exact || selected.span.start < exact.evidence.span[0] || selected.span.end > exact.evidence.span[1] || exact.record.source.text.slice(selected.span.start, selected.span.end) !== selected.text)
    return { status: 'stale-revision' }
  check()
  const terminal = { ...exact.evidence, quote: selected.text, span: [selected.span.start, selected.span.end], rank: 1 }
  return captureFormation(input, { status: 'attachable', authority, evidence: [{ terminal }] }, tokenizer, check, traced, 'episode')
}

/** Connect the verified interpretation and validation to revision-bound Core storage. */
export async function recallV5(input, store, checkpoint, phase, tokenizer, traced, workUntil = input.authority.deadline) {
  const { authority, v5 } = input
  if (!v5 || authority.global)
    return { status: 'restricted' }
  const captureMode = captureRoute(input)
  if (!captureMode)
    return { status: 'token-authority-unavailable' }
  const scope = { userId: authority.scope.user, characterId: authority.scope.character }
  const lease = issueLease({ ...scope, provider: authority.route.provider, locality: 'local', policyEpoch: authority.policy, deletionEpoch: authority.deletion, grantId: authority.attempt, memoryAllowed: true, allowUserGlobal: false, historicalStates: history })
  const life = { ready: true, ownerGeneration: String(authority.generation), workerEpoch: authority.generation, catalogEpoch: authority.catalog, viewGeneration: authority.routeEpoch }
  const ids = { requestId: 1, runtimeRequestId: 1, ...life, policyEpoch: lease.policyEpoch, deletionEpoch: lease.deletionEpoch }
  const check = () => {
    try {
      checkpoint()
    }
    catch (error) {
      throw checkpointError(error)
    }
  }
  const project = row => row && ({
    id: row.id,
    scope,
    revision: row.revision,
    text: row.text,
    state: row.state,
    observedAt: row.observedAt,
    roles: row.roles,
    validFrom: row.validFrom,
    validTo: row.validTo ?? undefined,
    origin: 'user',
    provenance: 'verified',
    reviewedLabel: 'normal',
  })
  const read = (id, rev) => project(store.read(id, rev))
  const isCurrent = pointer => pointer.scope.userId === scope.userId && pointer.scope.characterId === scope.characterId
  const turn = (id, text, observedAt, roles) => ({
    id,
    text,
    scope,
    revision: 1,
    state: 'active',
    origin: 'user',
    provenance: 'verified',
    reviewedLabel: 'normal',
    observedAt,
    roles,
  })
  let approved
  let capture
  const bridge = {
    checkpoint: check,
    phase,
    historicalSourceGrammar: true,
    catalog: {
      readExact: p => isCurrent(p) ? read(p.id, p.revision) : undefined,
      readCurrent: p => isCurrent(p) ? read(p.id) : undefined,
      // The SQL read already proves exact revision and eligibility, including prior revisions.
      isCurrentSource: p => isCurrent(p) && Boolean(read(p.id, p.revision)),
    },
    isAuthoritativeRevision: p => isCurrent(p) && Boolean(read(p.id, p.revision)),
    getRoute: () => lease,
    nextRequestId: () => 1,
    aliases: (_, q, context) => store.aliases([q, ...context].map(row => row.text).join('\n')).map(row => ({ ...row, source: { ...row.source, scope } })),
    prepareEvidenceAliases: v5.m3 ? undefined : (sources, checkpoint) => store.prepareAliases(sources, checkpoint),
    evidenceAliases: (_, source) => (v5.m3 ? store.sourceAliases(source) : store.aliases(source.text))
      .map(row => ({ ...row, source: { ...row.source, scope } })),
    edgePointers: (anchor, query) => store.edges(anchor, query).map(row => ({ ...row, scope })),
    bridgeTerminals: (subject, query) => store.terminals(subject, query).map(row => ({ ...row, scope })),
    runtime: {
      getLifecycle: () => life,
      isCurrent: reply => approved === reply,
      async retrieve(selector, options) {
        const query = normalizeQuery(selector, history)
        const union = new Map()
        const timingsMs = {}
        const measures = {}
        const cutoff = performance.now() + options.cooperativeBudgetMs
        const active = () => {
          check()
          if (options.signal.aborted || performance.now() >= cutoff)
            throw Object.assign(new Error('deadline'), { reason: 'deadline' })
        }
        for (const lane of channels) {
          active()
          const start = performance.now()
          const hits = await store.search(lane, query, options.contextAlias, active)
          timingsMs[lane] = performance.now() - start
          measures[lane] = { requestedK: query.topK, returned: hits.length }
          for (const [offset, hit] of hits.entries()) {
            const candidate = { ...ids, id: hit.id, revision: hit.revision, scope, lane: query.lane, state: hit.state, validFrom: hit.validFrom, validTo: hit.validTo ?? highestTime }
            if (!inView(candidate, query))
              continue
            const key = recordKey(candidate)
            const row = union.get(key) ?? { ...candidate, ranks: {} }
            row[lane] = hit.score
            row.ranks[lane] = offset + 1
            union.set(key, row)
          }
        }
        active()
        approved = {
          ...ids,
          queryId: query.id,
          contract: runtimeContract,
          route: lease,
          status: 'ok',
          view: wireView(query),
          scope: { ...scope, mode: 'exact' },
          candidates: [...union.values()],
          deadline: { qualified: true },
          timingsMs,
          diagnostics: { channels: measures },
        }
        return approved
      },
    },
    hydrateCandidates(reply) {
      phase('hydrate')
      if (reply !== approved)
        return { status: 'stale' }
      const evidence = reply.candidates.flatMap((key) => {
        check()
        const source = read(key.id, key.revision)
        return source ? [{ key, sourceText: source.text }] : []
      })
      return { status: 'ok', evidence }
    },
    createPrompt(_admitted, _, guard) {
      const publish = ({ bytes, packetSha256, baseTokens, totalTokens }) => {
        capture = { baseDigest: sha(v5.captureBody), body: bytes, bodyDigest: packetSha256, tokenizer: authority.route.tokenizer, baseTokens, totalTokens }
      }
      const result = createCandidate({ query: input.query, baseBody: v5.captureBody, authority, check: guard, publish })
      return result
    },
  }
  const runner = createIntelAdapter(bridge, { exposed: Boolean(traced), interpretation: 'context-ellipsis' })
  phase('interpret')
  const result = await runner({ query: turn(v5.queryId, input.query, v5.observedAt, v5.roles), context: v5.context.map(item => turn(item.id, item.text, item.observedAt, item.roles)), now: v5.now, ...(v5.history ? { history: { ...v5.history, states: history } } : {}) }, { deadlineAtMs: workUntil - performance.timeOrigin })
  check()
  const trace = traced ? { status: result.status, stage: result.stage, timingsMs: result.timingsMs, trace: result.trace } : undefined
  if (result.status !== 'attached' || !capture)
    return { status: reasons[result.status] ?? 'no-relevant-evidence', trace }
  const evidence = []
  for (const item of result.attached) {
    check()
    const terminal = store.evidence(item, item.span)
    const edges = item.edges ?? []
    const links = edges.map(edge => store.evidence(edge, edge.span))
    if (!terminal || links.some(edge => !edge) || (item.proof === 'association' && !links.length))
      return { status: 'stale-revision', trace }
    evidence.push({ terminal: item.temporal ? { ...terminal, temporal: item.temporal } : terminal, connection: links[0] })
  }
  return { status: 'attachable', authority, evidence, capture, trace }
}
