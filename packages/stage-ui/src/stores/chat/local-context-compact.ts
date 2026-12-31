import type { AssistantTurn, ContextTokenUsage, Conversation, GenerationRound, Turn } from '@proj-airi/core-agent'

export interface LocalContextCompactOptions {
  contextWindowTokens?: number
  inputBudgetTokens?: number
  retainRecentToolRounds?: number
  maxOldToolChars?: number
  estimateTokens: (conversation: Conversation) => ContextTokenUsage
}

export interface LocalCompactedSlice {
  role: 'user' | 'assistant' | 'tool'
  text: string
  toolName?: string
  evidenceId?: string
}

export interface LocalContextCompactResult {
  conversation: Conversation
  foldedToolOutputs: number
  droppedTurns: number
  droppedRounds: number
  evictedSlices: LocalCompactedSlice[]
}

const DEFAULT_RETAIN_RECENT_TOOL_ROUNDS = 4
const DEFAULT_MAX_OLD_TOOL_CHARS = 220
const MAX_EVICTED_SLICE_CHARS = 1200
const LOCAL_ESTIMATE_SAFETY_RATIO = 0.82

function extractEvidenceRef(rawText: string): string | undefined {
  const evidenceMatch = rawText.match(/"evidenceId"\s*:\s*"(ev-\d+)"/) ?? rawText.match(/\bevidenceId=(ev-\d+)\b/)
  return evidenceMatch?.[1]
}

function capSliceText(text: string): string {
  const cleaned = text.trim()
  if (cleaned.length <= MAX_EVICTED_SLICE_CHARS)
    return cleaned
  return `${cleaned.slice(0, MAX_EVICTED_SLICE_CHARS)}…`
}

function extractTurnText(turn: Turn): string {
  if (turn.type === 'user') {
    return turn.content
      .map(part => part.type === 'text' ? part.text : '')
      .filter(Boolean)
      .join('\n')
      .trim()
  }
  if (turn.type === 'assistant') {
    const parts: string[] = []
    for (const round of turn.rounds) {
      for (const part of round.content) {
        if (part.type === 'text' && part.text.trim())
          parts.push(part.text.trim())
      }
      for (const call of round.toolInvocations) {
        const raw = extractToolOutputText(call)
        if (raw)
          parts.push(`[${call.name}] ${raw.slice(0, 300)}`)
      }
    }
    return parts.join('\n').trim()
  }
  return ''
}

function extractRoundText(round: GenerationRound): string {
  const parts: string[] = []
  for (const part of round.content) {
    if (part.type === 'text' && part.text.trim())
      parts.push(part.text.trim())
  }
  for (const call of round.toolInvocations) {
    const raw = extractToolOutputText(call)
    if (raw)
      parts.push(`[${call.name}] ${raw.slice(0, 300)}`)
  }
  return parts.join('\n').trim()
}

function extractToolOutputText(call: GenerationRound['toolInvocations'][number]): string {
  if (call.execution.status !== 'succeeded')
    return ''
  return call.execution.output
    .map(part => part.type === 'text' ? part.text : (part.type === 'image' ? '[image]' : ''))
    .filter(Boolean)
    .join('\n')
}

function summarizeFoldedToolOutput(toolName: string, rawText: string, maxSnippetChars = 140): string {
  const evidenceMatch = rawText.match(/"evidenceId"\s*:\s*"(ev-\d+)"/) ?? rawText.match(/\bevidenceId=(ev-\d+)\b/)
  const evidenceRef = evidenceMatch?.[1]
  const exitMatch = rawText.match(/"exitCode"\s*:\s*(-?\d+)/) ?? rawText.match(/exit code\s+(-?\d+)/i)
  const statusMatch = rawText.match(/"status"\s*:\s*"([^"]{1,32})"/)

  // Pick the first informative non-empty line, skipping raw JSON wrappers when possible.
  let snippet = ''
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed === '{' || trimmed === '}' || trimmed === '[' || trimmed === ']')
      continue
    if (trimmed.startsWith('{"dispatchOutcome"') || trimmed.startsWith('{"actionId"'))
      continue
    snippet = trimmed
    break
  }
  if (!snippet)
    snippet = rawText.replace(/\s+/g, ' ').trim()
  if (snippet.length > maxSnippetChars)
    snippet = `${snippet.slice(0, maxSnippetChars)}…`

  const metaParts: string[] = [`${rawText.length} chars`]
  if (statusMatch?.[1])
    metaParts.push(`status=${statusMatch[1]}`)
  if (exitMatch?.[1])
    metaParts.push(`exit=${exitMatch[1]}`)
  if (evidenceRef)
    metaParts.push(`full in ${evidenceRef}`)

  return `[Earlier ${toolName} output folded (${metaParts.join(', ')})] ${snippet}`.trim()
}

function foldToolRoundsInPlace(
  turns: Turn[],
  retainRecentToolRounds: number,
  maxOldToolChars: number,
  evictedSlices: LocalCompactedSlice[],
): number {
  const toolRoundRefs: Array<{ turn: AssistantTurn, roundIndex: number }> = []
  for (const turn of turns) {
    if (turn.type !== 'assistant')
      continue
    for (let i = 0; i < turn.rounds.length; i += 1) {
      if (turn.rounds[i].toolInvocations.length > 0)
        toolRoundRefs.push({ turn, roundIndex: i })
    }
  }

  const cutoff = Math.max(0, toolRoundRefs.length - Math.max(0, retainRecentToolRounds))
  let folded = 0
  for (let idx = 0; idx < cutoff; idx += 1) {
    const { turn, roundIndex } = toolRoundRefs[idx]
    const round = turn.rounds[roundIndex]
    let roundChanged = false
    const nextInvocations = round.toolInvocations.map((call) => {
      if (call.execution.status !== 'succeeded')
        return call
      const hasImage = call.execution.output.some(part => part.type === 'image')
      const rawText = extractToolOutputText(call)
      if (!hasImage && rawText.length <= maxOldToolChars)
        return call
      const evidenceRef = extractEvidenceRef(rawText)
      if (rawText.trim()) {
        evictedSlices.push({
          role: 'tool',
          toolName: call.name,
          text: capSliceText(rawText),
          ...(evidenceRef ? { evidenceId: evidenceRef } : {}),
        })
      }
      roundChanged = true
      folded += 1
      return {
        ...call,
        execution: {
          ...call.execution,
          output: [{ type: 'text' as const, text: summarizeFoldedToolOutput(call.name, rawText) }],
        },
      }
    })
    if (roundChanged) {
      // Clear raw SDK continuation so conversationToChatMessages projects the folded tool outputs instead of replaying bloated JSON.
      turn.rounds[roundIndex] = {
        ...round,
        continuation: undefined,
        toolInvocations: nextInvocations,
      }
    }
  }
  return folded
}

function appendSystemTrimNotice(turns: Turn[], notice: string): Turn[] {
  const next = [...turns]
  const sysIdx = next.findIndex(turn => turn.type === 'system' && turn.authority === 'system')
  if (sysIdx >= 0) {
    const sysTurn = next[sysIdx]
    if (sysTurn.type === 'system') {
      next[sysIdx] = {
        ...sysTurn,
        content: [...sysTurn.content, { type: 'text', text: `\n\n${notice}` }],
      }
      return next
    }
  }
  return [
    {
      type: 'system',
      id: 'local-context-trim-notice',
      authority: 'system',
      content: [{ type: 'text', text: notice }],
    },
    ...next,
  ]
}

function trimOldProseInPlace(turns: Turn[], retainLastTurns: number, maxProseChars: number): void {
  const nonSystemIndices = turns
    .map((turn, idx) => (turn.type !== 'system' ? idx : -1))
    .filter(idx => idx >= 0)
  const cutoff = Math.max(0, nonSystemIndices.length - retainLastTurns)
  for (let i = 0; i < cutoff; i += 1) {
    const turn = turns[nonSystemIndices[i]]
    if (turn.type === 'assistant') {
      for (let r = 0; r < turn.rounds.length; r += 1) {
        const round = turn.rounds[r]
        let changed = false
        const nextContent = round.content.map((part) => {
          if (part.type === 'text' && part.text.length > maxProseChars) {
            changed = true
            return { ...part, text: `${part.text.slice(0, maxProseChars)}…` }
          }
          return part
        })
        if (changed) {
          turn.rounds[r] = {
            ...round,
            continuation: undefined,
            content: nextContent,
          }
        }
      }
    }
  }
}

/**
 * Deterministic, zero-LLM-cost context compactor for local models (llama.cpp / GGUF).
 *
 * 1. Folds old tool outputs (beyond the latest N tool rounds) into 1-line stubs pointing to
 *    their Evidence Vault `evidenceId`, clearing raw SDK `continuation` so the folded text is
 *    what actually goes over the wire.
 * 2. If estimated tokens still exceed the safe local budget, progressively folds remaining old
 *    tool outputs / prose and finally trims the oldest non-system turns (or oldest rounds inside
 *    a long single-turn tool loop) while preserving leading system prompts and the latest user goal.
 *
 * Never mutates stored conversation history — operates strictly on a cloned projection.
 */
export function compactLocalConversationForWindow(
  conversation: Conversation,
  options: LocalContextCompactOptions,
): LocalContextCompactResult {
  const cloned = structuredClone(conversation)
  const retainRecentToolRounds = options.retainRecentToolRounds ?? DEFAULT_RETAIN_RECENT_TOOL_ROUNDS
  const maxOldToolChars = options.maxOldToolChars ?? DEFAULT_MAX_OLD_TOOL_CHARS

  const evictedSlices: LocalCompactedSlice[] = []
  let foldedToolOutputs = foldToolRoundsInPlace(cloned.turns, retainRecentToolRounds, maxOldToolChars, evictedSlices)
  let droppedTurns = 0
  let droppedRounds = 0

  const rawBudget = options.inputBudgetTokens
    ?? (options.contextWindowTokens && options.contextWindowTokens > 0
      ? Math.max(1024, options.contextWindowTokens - Math.min(2048, Math.floor(options.contextWindowTokens / 4)))
      : undefined)

  if (!rawBudget || rawBudget <= 0) {
    return {
      conversation: cloned,
      foldedToolOutputs,
      droppedTurns,
      droppedRounds,
      evictedSlices,
    }
  }

  const maxEstimatedTokens = Math.max(1024, Math.floor(rawBudget * LOCAL_ESTIMATE_SAFETY_RATIO))
  const fits = (conv: Conversation) => {
    const usage = options.estimateTokens(conv)
    return usage.source === 'unavailable' || usage.inputTokens <= maxEstimatedTokens
  }

  if (fits(cloned)) {
    return {
      conversation: cloned,
      foldedToolOutputs,
      droppedTurns,
      droppedRounds,
      evictedSlices,
    }
  }

  // Pass 2: fold all but the single most recent tool round + cap old assistant prose.
  foldedToolOutputs += foldToolRoundsInPlace(cloned.turns, 1, 160, evictedSlices)
  trimOldProseInPlace(cloned.turns, 2, 360)
  if (fits(cloned)) {
    return {
      conversation: cloned,
      foldedToolOutputs,
      droppedTurns,
      droppedRounds,
      evictedSlices,
    }
  }

  // Pass 3: sliding-window turn drop (keep all system turns + newest non-system turns starting at a user turn).
  const systemTurns = cloned.turns.filter(turn => turn.type === 'system')
  const dialogTurns = cloned.turns.filter(turn => turn.type !== 'system')

  const recordDroppedTurn = (turn: Turn | undefined) => {
    if (!turn || turn.type === 'system')
      return
    const text = extractTurnText(turn)
    if (!text)
      return
    const evidenceRef = extractEvidenceRef(text)
    evictedSlices.push({
      role: turn.type,
      text: capSliceText(text),
      ...(evidenceRef ? { evidenceId: evidenceRef } : {}),
    })
  }

  while (dialogTurns.length > 2 && !fits({ turns: [...systemTurns, ...dialogTurns] })) {
    recordDroppedTurn(dialogTurns.shift())
    droppedTurns += 1
    // Keep conversation role order clean for strict templates (Qwen3.5): avoid starting dialog with an orphan assistant turn.
    while (dialogTurns.length > 2 && dialogTurns[0].type === 'assistant') {
      recordDroppedTurn(dialogTurns.shift())
      droppedTurns += 1
    }
  }

  // Pass 4: if a single active multi-step assistant turn still exceeds budget, drop its oldest rounds (keep latest 2).
  const lastTurn = dialogTurns.at(-1)
  if (lastTurn?.type === 'assistant') {
    while (lastTurn.rounds.length > 2 && !fits({ turns: [...systemTurns, ...dialogTurns] })) {
      const removedRound = lastTurn.rounds.shift()
      if (removedRound) {
        const text = extractRoundText(removedRound)
        if (text) {
          const evidenceRef = extractEvidenceRef(text)
          evictedSlices.push({
            role: 'assistant',
            text: capSliceText(text),
            ...(evidenceRef ? { evidenceId: evidenceRef } : {}),
          })
        }
      }
      droppedRounds += 1
    }
  }

  let finalTurns = [...systemTurns, ...dialogTurns]
  if (droppedTurns > 0 || droppedRounds > 0) {
    const windowLabel = options.contextWindowTokens ? `${options.contextWindowTokens}-token ` : ''
    const notice = `[Local context notice: ${droppedTurns} earlier turn(s) and ${droppedRounds} earlier tool round(s) were omitted to stay within the ${windowLabel}local context window. Active task state and recent receipts remain available.]`
    finalTurns = appendSystemTrimNotice(finalTurns, notice)
  }

  return {
    conversation: { turns: finalTurns },
    foldedToolOutputs,
    droppedTurns,
    droppedRounds,
    evictedSlices,
  }
}
