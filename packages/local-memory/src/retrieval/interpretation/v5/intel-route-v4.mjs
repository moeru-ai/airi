import process from 'node:process'

import { admitSource, scopeKey } from '../../classification-r1/admission'
import { temporalEligibility } from '../../classification/evidence'
import { channels, highestTime, inScope, inView, lowestTime, recordKey, replyMatches, runtimeContract, wireQuery } from '../../evidence/contract'
import { selectPacket } from '../../evidence/packing'
import { bounds, interpretQuery } from '../v2/interpret-lifecycle'
import { planRecall } from '../v2/interpretation-plan'
import { formEvidence as frozenFormation, validateEvidence } from './evidence-fast-v4'
import { formEvidence as historicalFormation } from './evidence-historical-v4'
import { formEvidence as politeFormation } from './evidence-polite-v4'
import { planInlineEpisode, validateInlineEpisode } from './inline-episode-v5'
import { leaseSnapshot, sameLease } from './trusted-route-v4'

const stages = ['admission', 'queryInterpretation', 'candidateGeneration', 'evidenceHydration', 'sourceInterpretation', 'validation', 'packing', 'authorization']
const fail = reason => Object.assign(new Error(reason), { reason })
const lifecycleFields = ['workerEpoch', 'ownerGeneration', 'catalogEpoch', 'viewGeneration']

function getRoute(host) {
  try {
    return leaseSnapshot(host.getRoute())
  }
  catch { return null }
}

export function readAdmitted(catalog, pointer, historical) {
  const { scope, id, revision } = pointer
  const root = catalog.readExact({ scope, id, revision })
  const current = source => source && catalog.isCurrentSource({ scope, id: source.id, revision: source.revision }) === true
  if (!current(root))
    return null
  return admitSource(pointer, { scope, allowedHistorical: historical, read: (key) => {
    const source = key === id ? root : catalog.readCurrent({ scope, id: key })
    return current(source) ? source : undefined
  } }).source ?? null
}

function observe(host, event) {
  try {
    host.onEvent?.(event)
  }
  catch { /* Observers cannot affect authority. */ }
}

async function withBoundary(action, signal, remaining, late) {
  const controller = new AbortController()
  let terminal
  let resolveBoundary
  const boundary = new Promise((resolve) => {
    resolveBoundary = resolve
  })
  const end = (reason) => {
    terminal = reason
    controller.abort()
    resolveBoundary({ terminal })
  }
  const cancel = () => end('cancelled')
  if (signal?.aborted || remaining <= 0)
    return { terminal: signal?.aborted ? 'cancelled' : 'deadline' }
  const timer = setTimeout(end, remaining, 'deadline')
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    if (signal?.aborted)
      cancel()
    const pending = Promise.resolve().then(() => terminal ? undefined : action(controller.signal))
    // A completion after the caller's boundary can update lifecycle telemetry only.
    const observed = pending.then((reply) => {
      if (terminal && reply)
        late()
      return reply
    }, (error) => {
      if (terminal)
        return undefined
      throw error
    })
    return await Promise.race([boundary, observed])
  }
  finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
}

export function createIntelAdapter(host, {
  clock = () => performance.now(),
  historicalStates = ['closed', 'contested', 'superseded'],
  topK = 16,
  reserveMs = 20,
  exposed = false,
  interpretation = '',
} = {}) {
  if (!Number.isInteger(topK) || topK < 1 || topK > 32 || !Number.isFinite(reserveMs)
    || reserveMs < 0 || reserveMs >= 150) {
    throw new RangeError('adapter_configuration')
  }

  const formEvidence = host.politeSourceGrammar ? politeFormation : host.historicalSourceGrammar ? historicalFormation : frozenFormation
  return async function run(input, { signal, deadlineAtMs = Infinity } = {}) {
    const startedAtMs = clock()
    const deadline = Math.min(startedAtMs + 150, deadlineAtMs)
    const timingsMs = Object.fromEntries(stages.map(stage => [stage, null]))
    const trace = { candidates: [], hydration: [], formation: [], validation: [], ranked: [], utility: [], lifecycle: [] }
    let stage = 'admission'
    let route
    let requestId
    let interruptedDuringSerialization
    const emit = (name, fields = {}) => {
      const event = { event: name, qpcNs: process.hrtime.bigint().toString(), requestId, ...fields }
      if (exposed)
        trace.lifecycle.push(event)
      observe(host, event)
    }
    const finish = (reason, attached = [], tokens = 0) => {
      const completedAtMs = clock()
      const qualified = completedAtMs < deadline && reason !== 'deadline' && reason !== 'cancelled'
      emit('intel_return', { stage, status: reason })
      return {
        status: reason,
        stage,
        attached,
        tokens,
        deadline: { qualified, startedAtMs, deadlineAtMs: deadline, completedAtMs },
        timingsMs: { ...timingsMs, total: completedAtMs - startedAtMs },
        ...(exposed ? { trace } : {}),
      }
    }
    const measured = (name, action) => {
      stage = name
      const start = clock()
      try {
        host.phase?.(name)
        check()
        return action()
      }
      finally { timingsMs[name] = (timingsMs[name] ?? 0) + clock() - start }
    }
    function check() {
      host.checkpoint?.()
      if (signal?.aborted)
        throw fail('cancelled')
      if (clock() >= deadline)
        throw fail('deadline')
      if (!sameLease(route, getRoute(host)))
        throw fail('route_changed')
    }

    try {
      route = getRoute(host)
      if (!route)
        return finish('unauthorized')
      if (!Number.isFinite(deadline) || !Number.isSafeInteger(input?.now) || Math.abs(input.now) > highestTime
        || !input.query || !Array.isArray(input.context) || input.context.length > bounds.contextTurns) {
        return finish('invalid_input')
      }
      check()
      const dependencies = new Map()
      const hydrate = (pointer, historical) => {
        const source = readAdmitted(host.catalog, pointer, historical)
        if (source)
          dependencies.set(recordKey(source), { pointer: source, historical })
        return source
      }
      const { query, context, aliases, verifyAliases } = measured('admission', () => {
        const turns = new Map([input.query, ...input.context].map(item => [item?.id, item]))
        if (turns.size !== input.context.length + 1)
          return {}
        const admitTurn = item => admitSource(item, { scope: route, read: id => turns.get(id) }).source
        const query = admitTurn(input.query)
        if (!query)
          return {}
        const context = input.context.map(item => admitTurn(item) ?? { text: '' })
        const scopeMode = input.scopeMode ?? (route.characterId === null ? 'global' : 'exact')
        if (!['exact', 'both', 'global'].includes(scopeMode)
          || (scopeMode !== 'exact' && !route.allowUserGlobal)
          || (scopeMode !== 'global' && route.characterId === null)) {
          throw fail('unauthorized_view')
        }
        const directory = interpretation === 'b4' ? [] : host.aliases(route, query, context) ?? []
        if (!Array.isArray(directory) || directory.length > bounds.aliases)
          throw fail('alias_limit')
        const verifyAliases = directory => directory.flatMap((alias) => {
          const pointer = alias?.source
          if (alias?.verified !== true || !pointer?.scope || !inScope(pointer.scope, { ...route, scopeMode }))
            return []
          const source = hydrate(pointer, input.history !== undefined)
          const { start, end, form, id } = alias
          return source && typeof form === 'string' && form.trim() && form.length <= 80 && typeof id === 'string'
            && Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start < end && end <= source.text.length
            && source.text.slice(start, end) === form
            ? [{ form, id }]
            : []
        })
        return { query, context, aliases: verifyAliases(directory), verifyAliases }
      })
      if (!query)
        return finish('query_ineligible')
      check()

      const env = { context, aliases, now: input.now }
      const typed = measured('queryInterpretation', () => {
        if (interpretation !== 'b4') {
          const registered = host.planEpisode?.(query, env)
          if (registered)
            return registered
          const parsed = interpretQuery(query, env, interpretation.startsWith('context') ? interpretation : interpretation === 'mixed')
          if (parsed.intent === 'ambiguous')
            return parsed
          const inline = planInlineEpisode(query, env)
          if (!inline)
            return parsed
          if (parsed.intent === 'episode' && inline.intent === 'episode')
            return { ...parsed, inlineActivity: inline.inlineActivity }
          return parsed.intent === 'claim' || parsed.intent === 'association' ? parsed : inline
        }
        const requested = input.history
        if (requested === undefined)
          return { intent: 'raw', time: { mode: 'current', asOf: input.now }, frames: [] }
        if (Number.isSafeInteger(requested.asOf))
          return { intent: 'raw', time: { mode: 'window', start: lowestTime, end: highestTime }, frames: [] }
        return { intent: 'raw', time: { mode: 'unknown' }, reason: 'unresolved_time', frames: [] }
      })
      const plan = planRecall(typed, interpretation)
      host.phase?.('query-planned')
      if (exposed) {
        trace.interpretation = typed
        trace.recallPlan = plan
      }
      check()
      if (plan !== 'complete' && plan !== 'search-only' && interpretation !== 'b4')
        return finish(typed.reason)
      if (interpretation === 'b4' && !typed.time && !input.history)
        typed.time = { mode: 'current', asOf: input.now }
      if (!typed.time)
        return finish(typed.reason)
      if (typed.time.mode === 'unknown')
        return finish('unresolved_time')
      if (typed.time.mode === 'historical')
        typed.time = { mode: 'window', start: lowestTime, end: typed.time.end }
      typed.scope = scopeKey(route)

      stage = 'candidateGeneration'
      const { runtime } = host
      let queryWire
      try {
        queryWire = wireQuery(input, query, typed, route, historicalStates, topK)
      }
      catch { return finish('unauthorized_view') }
      if (!queryWire)
        return finish('unauthorized_view')
      if (queryWire.lane === 'historical' && queryWire.asOf !== undefined)
        typed.time = { mode: 'as-of', asOf: queryWire.asOf }

      const life = runtime.getLifecycle()
      if (!life?.ready)
        return finish('unavailable')
      if (typeof life.ownerGeneration !== 'string' || !life.ownerGeneration
        || lifecycleFields.filter(key => key !== 'ownerGeneration')
          .some(key => !Number.isSafeInteger(life[key]) || life[key] < 0)) {
        return finish('invalid_request_identity')
      }
      requestId = host.nextRequestId()
      if (!Number.isSafeInteger(requestId) || requestId <= 0)
        return finish('invalid_request_identity')
      const expected = { contract: runtimeContract, requestId, ...Object.fromEntries(lifecycleFields.map(key => [key, life[key]])), queryId: query.id, policyEpoch: route.policyEpoch, deletionEpoch: route.deletionEpoch }
      const candidateDeadline = deadline - reserveMs
      let contextAlias
      if (interpretation.startsWith('context') && plan === 'complete') {
        const antecedent = typed.frames?.flatMap(frame => frame.antecedents ?? [])
          .find(item => item.id === typed.anchor?.id && item.grounded && item.span?.text)
        if (antecedent && aliases.some(alias => alias.id === antecedent.id && alias.form.normalize('NFC') === antecedent.span.text.normalize('NFC')))
          contextAlias = antecedent.span.text
        if (exposed && contextAlias)
          trace.contextAssistedAlias = true
      }
      const retrieveStart = clock()
      host.phase?.('retrieval-dispatch')
      const cooperativeBudgetMs = Math.min(startedAtMs + 120, candidateDeadline) - retrieveStart
      if (cooperativeBudgetMs <= 0)
        return finish('deadline')
      let reply
      // Active request syntax omits states. Normalized active replies echo ['active'].
      const { states, ...selector } = queryWire
      const requestQuery = queryWire.lane === 'active' ? selector : { ...selector, states }
      try {
        reply = await withBoundary(inner => runtime.retrieve(requestQuery, {
          expected: { contract: runtimeContract, requestId, ownerGeneration: life.ownerGeneration, workerEpoch: life.workerEpoch },
          routeLease: route,
          startedAtMs,
          deadlineAtMs: candidateDeadline,
          cooperativeBudgetMs,
          signal: inner,
          contextAlias,
        }), signal, candidateDeadline - retrieveStart, () => emit('intel_late_result', { status: 'discarded' }))
      }
      finally { timingsMs[stage] = clock() - retrieveStart }
      if (reply?.terminal) {
        trace.cancellation = { requested: true, acknowledged: null }
        return finish(reply.terminal)
      }
      check()
      if (!replyMatches(reply, expected, queryWire, route))
        return finish('invalid_runtime_reply')
      if (exposed) {
        trace.candidateDiagnostics = reply.diagnostics
        trace.workerTimingsMs = reply.timingsMs
        trace.cancellation = reply.cancellation
        trace.runtimeDeadline = reply.deadline
      }
      if (reply.status !== 'ok')
        return finish(reply.status)
      if (reply.deadline?.qualified !== true || clock() >= candidateDeadline) {
        emit('intel_late_result', { status: 'discarded' })
        return finish('deadline')
      }
      if (runtime.isCurrent(reply) !== true)
        return finish('stale')
      const stillCurrent = () => {
        check()
        if (runtime.isCurrent(reply) !== true)
          throw fail('stale')
      }
      if (exposed) {
        trace.candidates = reply.candidates.map(candidate => ({
          id: candidate.id,
          scope: candidate.scope,
          revision: candidate.revision,
          ranks: candidate.ranks,
          scores: Object.fromEntries(channels.filter(lane => Number.isFinite(candidate[lane])).map(lane => [lane, candidate[lane]])),
          truncation: candidate.truncation,
        }))
      }
      if (interpretation === 'b4')
        return finish('b4_observed')
      if (plan === 'search-only')
        return finish('partial_evidence_unresolved')
      if (!reply.candidates.length)
        return finish('no_candidates')
      const historical = queryWire.lane === 'historical'
      let authorizedRows
      if (host.hydrateCandidates) {
        stage = 'evidenceHydration'
        const hydrateStart = clock()
        let receipt
        try {
          receipt = await withBoundary(inner => host.hydrateCandidates(reply, {
            expected,
            startedAtMs,
            deadlineAtMs: deadline,
            signal: inner,
          }), signal, deadline - hydrateStart, () => emit('intel_late_hydration', { status: 'discarded' }))
        }
        finally { timingsMs[stage] = clock() - hydrateStart }
        if (receipt?.terminal)
          return finish(receipt.terminal)
        stillCurrent()
        if (receipt?.status !== 'ok')
          return finish(['cancelled', 'deadline', 'stale', 'unavailable'].includes(receipt?.status) ? receipt.status : 'hydration_unavailable')
        if (!Array.isArray(receipt.evidence) || receipt.evidence.length > reply.candidates.length)
          return finish('hydration_unavailable')
        authorizedRows = new Map(receipt.evidence.map(row => [recordKey(row.key), row.sourceText]))
      }
      const rows = measured('evidenceHydration', () => reply.candidates.flatMap((candidate) => {
        stillCurrent()
        const identity = recordKey(candidate)
        if (authorizedRows && !authorizedRows.has(identity)) {
          if (exposed)
            trace.hydration.push({ key: identity, status: 'authority_rejected' })
          return []
        }
        // Never retrieve the latest root by ID. The runtime supplied the exact revision.
        const source = hydrate({ scope: candidate.scope, id: candidate.id, revision: candidate.revision }, historical)
        const matches = source && source.state === candidate.state && (source.validFrom ?? lowestTime) === candidate.validFrom
          && (source.validTo ?? highestTime) === candidate.validTo
          && (!authorizedRows || authorizedRows.get(identity) === source.text)
        if (exposed)
          trace.hydration.push({ key: identity, status: matches ? 'hydrated' : source ? 'metadata_mismatch' : 'missing_revoked_or_ineligible' })
        return matches ? [source] : []
      }))
      stillCurrent()
      if (!rows.length)
        return finish('hydration_unavailable')
      const hydrationIncomplete = rows.length !== reply.candidates.length
      const { records, edges } = typed.episodeRequest
        ? { records: [], edges: [] }
        : measured('sourceInterpretation', () => {
            const form = (source) => {
              stillCurrent()
              const extra = host.evidenceAliases?.(route, source) ?? []
              if (extra.length > bounds.aliases)
                throw fail('alias_limit')
              const evidenceAliases = extra.length ? verifyAliases(extra) : env.aliases
              const evidenceEnv = { ...env, aliases: evidenceAliases }
              const result = host.cachedFormation?.(source, evidenceEnv, typed.scope)
                ?? formEvidence(source, evidenceEnv, typed.scope)
              if (exposed)
                trace.formation.push({ key: recordKey(source), status: result.formation.status, frames: result.formation.frames })
              return result.records
            }
            host.prepareEvidenceAliases?.(rows, stillCurrent)
            const records = rows.flatMap(form)
            if (typed.intent !== 'association')
              return { records, edges: [] }
            const pointers = host.edgePointers?.(typed.anchor.id, queryWire) ?? []
            if (!Array.isArray(pointers) || pointers.length > 64)
              throw fail('edge_limit')
            const edges = pointers.flatMap((pointer) => {
              stillCurrent()
              if (!inScope(pointer.scope, queryWire))
                return []
              if (host.isAuthoritativeRevision?.(pointer) === false)
                return []
              const source = hydrate(pointer, historical)
              if (!source || !inView({ ...source, lane: queryWire.lane, validFrom: source.validFrom ?? lowestTime, validTo: source.validTo ?? highestTime }, queryWire)) {
                return []
              }
              return form(source)
            })
            if (!host.bridgeTerminals)
              return { records, edges }
            for (const record of records) {
              if (record.claim?.relation === typed.edgeRelation
                && !edges.some(edge => edge.id === record.id && edge.evidenceKey === record.evidenceKey)) {
                edges.push(record)
              }
            }
            const contradictorySubjects = new Set(edges.filter(({ claim, frame, state, validFrom, validTo }) =>
              claim?.relation === typed.edgeRelation && claim.polarity === 'negative'
              && frame.participantRoles.object === typed.anchor.id && temporalEligibility({ state, validFrom, validTo }, typed.time))
              .map(edge => edge.claim.subject))
            if (contradictorySubjects.size) {
              for (let index = edges.length - 1; index >= 0; index--) {
                if (contradictorySubjects.has(edges[index].claim?.subject))
                  edges.splice(index, 1)
              }
            }
            const visited = new Set(rows.map(recordKey))
            const grounded = edges.filter(({ claim, frame, state, validFrom, validTo }) => claim?.relation === typed.edgeRelation
              && claim.polarity === 'positive' && claim.modality === 'asserted' && !frame.qualifiers.length
              && frame.participantRoles.object === typed.anchor.id && temporalEligibility({ state, validFrom, validTo }, typed.time))
            // Multiple verified intermediary subjects leave the relationship unresolved.
            const subjects = [...new Set(grounded.map(edge => edge.claim.subject))]
            if (subjects.length !== 1)
              return { records, edges }
            stillCurrent()
            const expanded = host.bridgeTerminals(subjects[0], queryWire)
            if (expanded.length > 8)
              throw fail('association_fanout')
            for (const pointer of expanded) {
              stillCurrent()
              const key = recordKey(pointer)
              if (visited.has(key) || !inScope(pointer.scope, queryWire) || host.isAuthoritativeRevision?.(pointer) !== true)
                continue
              visited.add(key)
              const source = hydrate(pointer, historical)
              if (!source || !inView({ ...source, lane: queryWire.lane, validFrom: source.validFrom ?? lowestTime, validTo: source.validTo ?? highestTime }, queryWire)) {
                continue
              }
              const terminal = form(source)
              if (exposed)
                (trace.bridgeExpansion ??= []).push({ key, formed: terminal.length })
              records.push(...terminal)
            }
            return { records, edges }
          })
      if (!typed.episodeRequest && !typed.inlineActivity && !records.length)
        return finish(hydrationIncomplete ? 'hydration_incomplete' : 'unformed_evidence')
      const validated = measured('validation', () => {
        if (typed.inlineActivity && !hydrationIncomplete) {
          const supported = validateInlineEpisode(typed, rows, queryWire, (source) => {
            const extra = host.evidenceAliases?.(route, source) ?? []
            if (extra.length > bounds.aliases)
              throw fail('alias_limit')
            return [...aliases, ...verifyAliases(extra)]
          }, stillCurrent)
          if (supported.reason !== 'no_evidence')
            return supported
        }
        return typed.episodeRequest
          ? host.composeEpisode({ typed, selector: queryWire, aliases, candidateKeys: new Set(rows.map(recordKey)), check: stillCurrent, load(pointer) {
              stillCurrent()
              if (!inScope(pointer.scope, queryWire) || host.isAuthoritativeRevision?.(pointer) !== true)
                return null
              const source = hydrate(pointer, historical)
              if (exposed && source && !trace.hydration.some(row => row.key === recordKey(pointer)))
                trace.hydration.push({ key: recordKey(pointer), status: 'hydrated' })
              return source
            } })
          : validateEvidence(typed, records, edges)
      })
      if (exposed) {
        trace.validation = validated.decisions
        trace.ranked = validated.ranked.map(item => item.evidence)
      }
      stillCurrent()
      if (!validated.ranked.length) {
        if (!typed.episodeRequest && !records.length)
          return finish(hydrationIncomplete ? 'hydration_incomplete' : 'unformed_evidence')
        return finish(hydrationIncomplete ? 'hydration_incomplete' : validated.reason)
      }
      const prompt = host.createPrompt?.({ query, context }, route, stillCurrent) ?? host.prompt
      const workingKeys = interpretation.startsWith('context')
        ? context.filter(source => source.id).flatMap((source) => {
            stillCurrent()
            return formEvidence(source, env, typed.scope).records.map(item => item.evidenceKey)
          })
        : []
      const tokenizer = prompt.tokenizer(route)
      const packed = measured('packing', () => selectPacket(validated.ranked, evidence => prompt.format(route, evidence), tokenizer, { ...prompt.policy(route), workingKeys }, () => {
        stillCurrent()
        return false
      }))
      if (exposed) {
        trace.utility = packed.trials
        trace.packing = { tokens: packed.tokens, budget: packed.budget, tokenizer: packed.tokenizerId }
      }
      if (validated.required?.some(key => !packed.chosen.some(row => row.proof.evidenceKey === key)))
        return finish('utility_abstention')
      if (!packed.packet)
        return finish(hydrationIncomplete ? 'hydration_incomplete' : 'utility_abstention')

      const accepted = measured('authorization', () => {
        let open = true
        let authorized = false
        try {
          const result = prompt.commit({ packet: packed.packet, route, requestId, deadlineAtMs: deadline }, () => {
            if (!open || authorized)
              return false
            try {
              stillCurrent()
              if (prompt.tokenizer(route)?.id !== packed.tokenizerId)
                throw fail('tokenizer_changed')
              for (const { evidence } of packed.chosen) {
                if (host.isAuthoritativeRevision?.(evidence) === false)
                  throw fail('source_invalidated')
              }
              for (const { pointer, historical } of dependencies.values()) {
                stillCurrent()
                const current = readAdmitted(host.catalog, pointer, historical)
                if (!current || JSON.stringify(current) !== JSON.stringify(pointer))
                  throw fail('source_invalidated')
              }
              stillCurrent()
              authorized = true
              return true
            }
            catch (error) {
              interruptedDuringSerialization = error.reason ?? 'serialization_denied'
              return false
            }
          })
          return result === true && authorized
        }
        finally { open = false }
      })
      if (!accepted)
        return finish(interruptedDuringSerialization ?? 'serialization_denied')
      const attached = packed.chosen.map(({ evidence: { text: _text, ...citation } }) => citation)
      return finish('attached', attached, packed.tokens)
    }
    catch (error) {
      if (signal?.aborted)
        return finish('cancelled')
      if (clock() >= deadline)
        return finish('deadline')
      return finish(error.reason ?? 'error')
    }
  }
}
