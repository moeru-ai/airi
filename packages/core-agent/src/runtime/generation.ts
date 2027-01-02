import type { GenerationRequest } from '@proj-airi/provider-inference'
import type { Message, StepResult, ToolResultPartContent } from '@xsai/text'
import type { MessagesCitation } from '@xsai/text-messages'
import type { ResponsesAnnotation } from '@xsai/text-responses'

import type { ProjectionEntry } from '../messages/turns'
import type { AssistantTurn, Citation, GenerationRound, InputSegment, ProviderContinuation } from '../messages/types'

import { errorMessageFrom } from '@moeru/std'
import { nanoid } from 'nanoid'

import { readRound } from '../messages/turns'

// Native items that stay only in the continuation of their protocol: Responses items, and the Messages blocks of server tools.
const NON_PORTABLE_PROVIDER_TYPES = new Set(['reasoning', 'compaction', 'web_search_call', 'server_tool_use', 'web_search_tool_result'])

function readCitations(annotations?: ResponsesAnnotation[]): Citation[] | undefined {
  if (!annotations?.length)
    return undefined
  const citations = annotations.flatMap((entry): Citation[] => {
    if (entry.type !== 'url_citation')
      return []
    return [{
      url: entry.url,
      title: entry.title,
      startIndex: entry.start_index,
      endIndex: entry.end_index,
    }]
  })
  return citations.length > 0 ? citations : undefined
}

/**
 * Messages cites a search result for a whole text block, not for a range of it.
 * https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool#citations
 */
function readMessagesCitations(citations: MessagesCitation[] | undefined, text: string): Citation[] | undefined {
  const sources = (citations ?? []).flatMap((entry): Citation[] => {
    if (entry.type !== 'web_search_result_location' || typeof entry.url !== 'string')
      return []
    return [{ url: entry.url, title: typeof entry.title === 'string' ? entry.title : entry.url, startIndex: 0, endIndex: text.length }]
  })
  return sources.length > 0 ? sources : undefined
}

function readToolResultContent(output: string | ToolResultPartContent[]): InputSegment[] {
  if (typeof output === 'string')
    return [{ type: 'text', text: output }]
  return output.map((part): InputSegment => {
    if (part.type === 'image')
      return { type: 'image', url: String(part.data), ...(part.detail ? { detail: part.detail } : {}) }
    return { type: 'text', text: part.text }
  })
}

/** Projects one v1 Message into portable ProjectionEntries, isolating unknown provider parts as issues. */
export function v1MessageToProjectionEntries(message: Message, idPrefix: string): { entries: ProjectionEntry[], issues: string[] } {
  const entries: ProjectionEntry[] = []
  const issues: string[] = []

  if (message.role === 'assistant') {
    if (typeof message.content === 'string') {
      entries.push({ id: idPrefix, role: 'assistant', segments: [{ type: 'text', text: message.content }] })
      return { entries, issues }
    }

    const segments: Extract<ProjectionEntry, { role: 'assistant' }>['segments'] = []
    for (const part of message.content) {
      try {
        switch (part.type) {
          case 'text':
            segments.push({
              type: 'text',
              text: part.text,
              citations: readCitations(part.providerMetadata?.responses?.citations) ?? readMessagesCitations(part.providerMetadata?.messages?.citations, part.text),
            })
            break
          case 'refusal':
            segments.push({ type: 'refusal', text: part.refusal })
            break
          case 'tool-call':
            segments.push({ type: 'tool-call', callId: part.callId, name: part.name, arguments: part.arguments })
            break
          case 'reasoning':
            // Opaque native reasoning stays in continuation; no portable segment.
            break
          case 'provider': {
            const value = part.value as { type?: unknown } | null | undefined
            if (value && typeof value === 'object' && typeof value.type === 'string' && NON_PORTABLE_PROVIDER_TYPES.has(value.type))
              break
            throw new Error(`Unsupported provider output item: ${typeof value?.type === 'string' ? value.type : 'unknown'}`)
          }
        }
      }
      catch (error) {
        issues.push(errorMessageFrom(error) ?? 'Unknown native content')
      }
    }

    if (segments.length > 0)
      entries.push({ id: idPrefix, role: 'assistant', segments })
    return { entries, issues }
  }

  if (message.role === 'user' && Array.isArray(message.content)) {
    for (const [partIndex, part] of message.content.entries()) {
      if (part.type === 'tool-result') {
        entries.push({
          id: `${idPrefix}-tool-${partIndex}`,
          role: 'tool',
          segments: [{ type: 'tool-result', callId: part.callId, content: readToolResultContent(part.output) }],
        })
      }
    }
  }

  return { entries, issues }
}

/** A generation is owned by its caller's turn; anonymous callers receive an independent identity. */
function createAssistantTurn(turnId?: string, runId?: string): AssistantTurn {
  return { type: 'assistant', id: turnId ?? nanoid(), runId, status: 'completed', rounds: [] }
}

function stepMessages(step: StepResult): Message[] {
  return step.toolResults.length > 0
    ? [step.message, { role: 'user', content: step.toolResults }]
    : [step.message]
}

/** The part of a model call that is known before the provider answers. */
type ModelRequest = Pick<NonNullable<GenerationRound['modelCall']>, 'model' | 'providerId' | 'contextWindowTokens'>

/**
 * Saves the native step even when its portable content is unknown. A later protocol change reports
 * projectionIssues instead of silently omitting data. SDK tool failures stay attached to their call.
 */
function recordRound(
  turn: AssistantTurn,
  continuation: Extract<ProviderContinuation, { version: 2 }>,
  step: StepResult,
  request: ModelRequest,
  roundOffset: number,
): GenerationRound {
  const id = `${turn.id}/${roundOffset + turn.rounds.length}`
  const entries: ProjectionEntry[] = []
  const issues: string[] = []
  for (const [index, message] of continuation.data.entries()) {
    const projected = v1MessageToProjectionEntries(message, `${id}-msg-${index}`)
    entries.push(...projected.entries)
    issues.push(...projected.issues)
  }
  const round = readRound(id, entries)
  round.projectionIssues.push(...issues)
  round.modelCall = { ...request, finishReason: step.reason, usage: step.usage }
  round.continuation = continuation
  for (const result of step.toolResults) {
    const invocation = round.toolInvocations.find(call => call.callId === result.callId)
    if (invocation && result.isError && invocation.execution.status === 'succeeded')
      invocation.execution = { ...invocation.execution, status: 'failed' }
  }
  turn.rounds.push(round)
  return round
}

/**
 * Owns step boundaries and produces a turn only after all model and tool steps settle.
 */
export function createGeneration(input: {
  protocol: GenerationRequest['protocol']
  turnId?: string
  runId?: string
  model: string
  scope: string
  roundOffset?: number
}) {
  const turn = createAssistantTurn(input.turnId, input.runId)
  const stepRequests: ModelRequest[] = []
  const stepScopes: string[] = []

  function snapshot(steps: readonly StepResult[]) {
    while (turn.rounds.length < steps.length) {
      const index = turn.rounds.length
      const step = steps[index]
      const data = stepMessages(step)
      const continuation: Extract<ProviderContinuation, { version: 2 }> = {
        protocol: input.protocol,
        version: 2,
        scope: stepScopes[index] ?? input.scope,
        data,
      }
      recordRound(turn, continuation, step, stepRequests[index] ?? { model: step.model ?? input.model }, input.roundOffset ?? 0)
    }
    return structuredClone(turn)
  }

  function prepareStep(request: ModelRequest, scope: string) {
    stepRequests.push(request)
    stepScopes.push(scope)
  }

  return { prepareStep, snapshot }
}
