import type { Recipe } from '@proj-airi/core-agent'

import type { ApprovalDecision } from './approval'

import { describe, expect, it, vi } from 'vitest'

import { approvalStates, decideApproval } from './approval'
import { createProposeRecipeTool, PROPOSE_RECIPE_TOOL_NAME } from './propose-recipe'

let calls = 0

/**
 * Proposes a recipe. A proposal that fits waits on its card, and the owner decides with `decision`. With
 * `inSettings`, the owner decides in Settings instead: true approves the proposal there, false removes it.
 */
async function proposeWith(input: unknown, decision: ApprovalDecision = { approved: true }, inSettings?: boolean) {
  const proposals: Array<Omit<Recipe, 'id' | 'source' | 'approved' | 'enabled'>> = []
  const propose = vi.fn(async (recipe: Omit<Recipe, 'id' | 'source' | 'approved' | 'enabled'>): Promise<Recipe> => {
    proposals.push(recipe)
    return { ...recipe, id: 'model:1', source: 'model', approved: false, enabled: false }
  })
  const approve = vi.fn(async (_id: string, _shown: Omit<Recipe, 'id' | 'source' | 'approved' | 'enabled'>) => 'accepted' as const)
  const discard = vi.fn(async () => {})
  let settled: ((approved: boolean) => void) | undefined
  const stopWatching = vi.fn()
  const watchProposal = vi.fn((_id: string, listener: (approved: boolean) => void) => {
    settled = listener
    return stopWatching
  })
  const [tool] = await createProposeRecipeTool({ turnId: 'turn-1', recipes: () => [], propose, proposeChange: async () => undefined, approve, discard, watchProposal })
  const toolCallId = `call-${++calls}`
  let done = false
  // A new recipe changes no recipe, so the fields of a change are null.
  const running = Promise.resolve(tool!.execute({ recipe: null, moduleEdits: null, ...input as object }, { messages: [], toolCallId })).finally(() => done = true)
  const answered = () => done
  // A proposal that fits starts to wait on its card. One that does not returns at once.
  while (!answered() && approvalStates.get(toolCallId)?.status !== 'waiting')
    await new Promise(resolve => setTimeout(resolve, 0))
  if (!answered() && inSettings !== undefined)
    settled?.(inSettings)
  else if (!answered())
    decideApproval(toolCallId, decision)
  const result = await running
  return { result: String(result), proposals, tool: tool!, approve, discard, stopWatching }
}

/** The problems of a proposal that does not fit. The owner sees no card for it. */
function problemsOf(result: string) {
  return (JSON.parse(result) as { status: string, problems: string[] }).problems
}

describe('recipe proposal tool', () => {
  it('saves an instruction recipe with its keywords, and turns it on once the owner approves', async () => {
    const { result, proposals, tool, approve } = await proposeWith({
      name: 'Summarize context',
      description: 'When the owner asks for a recap.',
      style: 'instructions',
      instructions: 'Collect the relevant turns, drop small talk, and list goals, decisions, and open questions.',
      keywords: ['总结一下'],
      question: null,
      answerType: null,
      answers: null,
      background: false,
      module: null,
      cards: null,
      permissions: null,
    })

    expect(tool.function.name).toBe(PROPOSE_RECIPE_TOOL_NAME)
    expect(proposals).toEqual([{
      name: 'Summarize context',
      description: 'When the owner asks for a recap.',
      instructions: 'Collect the relevant turns, drop small talk, and list goals, decisions, and open questions.',
      keywords: ['总结一下'],
    }])
    expect(result).toContain('"status":"approved"')
    // The approval carries what the card showed, so a record that differs from it stays unsaved.
    expect(approve).toHaveBeenCalledWith('model:1', expect.objectContaining({ name: 'Summarize context', instructions: proposals[0]!.instructions }))
  })

  it('removes the proposal when the owner says no on the card', async () => {
    const input = { name: 'Recap', description: '', style: 'instructions', instructions: 'List the goals.', keywords: null, question: null, answerType: null, answers: null, background: false, module: null, cards: null, permissions: null }
    const { result, approve, discard } = await proposeWith(input, { approved: false })

    expect(result).toContain('"status":"rejected"')
    expect(approve).not.toHaveBeenCalled()
    expect(discard).toHaveBeenCalledWith('model:1')
  })

  it('ends the card with the decision that the owner made in Settings', async () => {
    const input = { name: 'Recap', description: '', style: 'instructions', instructions: 'List the goals.', keywords: null, question: null, answerType: null, answers: null, background: false, module: null, cards: null, permissions: null }

    // Approved in Settings: the card ends approved, and the tool leaves the recipe as Settings left it.
    const approved = await proposeWith(input, undefined, true)
    expect(approved.result).toContain('"status":"approved"')
    expect(approved.result).toContain('in Settings')
    expect(approved.approve).not.toHaveBeenCalled()
    expect(approved.discard).not.toHaveBeenCalled()
    expect(approved.stopWatching).toHaveBeenCalled()

    // Removed in Settings: the card ends rejected, and nothing is removed twice.
    const removed = await proposeWith(input, undefined, false)
    expect(removed.result).toContain('"status":"rejected"')
    expect(removed.approve).not.toHaveBeenCalled()
    expect(removed.discard).not.toHaveBeenCalled()
  })

  it('explains what is missing instead of saving an incomplete recipe', async () => {
    const nulls = { instructions: null, keywords: null, question: null, answerType: null, answers: null, background: false, module: null, cards: null, permissions: null }
    expect(problemsOf((await proposeWith({ ...nulls, name: 'Empty', description: '', style: 'instructions' })).result)).toEqual(['Recipe not saved: An instructions recipe needs instructions.'])
    expect(problemsOf((await proposeWith({ ...nulls, name: 'Odd', description: '', style: 'decision', keywords: ['ok'], question: 'Yes?', answerType: 'noul', answers: [{ meaning: 'a', action: 'reply', hint: null }, { meaning: 'b', action: 'reply', hint: null }, { meaning: 'c', action: 'reply', hint: null }] })).result))
      .toEqual(['Recipe not saved: A yes-or-no decision needs exactly two answers, yes first.'])
    // A model once sent the string "null" and left fields out. A bare schema error made it retry nine times.
    const broken = await proposeWith({ ...nulls, name: 'Broken', description: '', style: 'instructions', instructions: 'Say hi.', answerType: 'null', question: undefined })
    expect(broken.proposals).toEqual([])
    expect(broken.result).toContain('→ at answerType')
    expect(broken.result).toContain('→ at question')
  })

  // A decision runs only after a keyword matches, so one without keywords is refused.
  it('saves a choice decision behind its keywords, with one action per answer', async () => {
    const input = {
      name: 'Owner energy',
      description: 'Adjusts replies to how the owner seems.',
      style: 'decision',
      instructions: null,
      keywords: ['累'],
      question: 'How does the owner seem?',
      answerType: 'choice',
      answers: [
        { meaning: 'Tired', action: 'hint', hint: 'Keep it short.' },
        { meaning: 'Fine', action: 'reply', hint: null },
      ],
      background: false,
      module: null,
      cards: null,
      permissions: null,
    }
    const { proposals } = await proposeWith(input)

    expect(proposals[0]?.decision).toEqual({
      question: { type: 'choice', instructions: 'How does the owner seem?', criteria: { option_1: 'Tired', option_2: 'Fine' } },
      actions: { option_1: { kind: 'hint', text: 'Keep it short.' } },
    })
    expect(proposals[0]?.keywords).toEqual(['累'])
    expect(problemsOf((await proposeWith({ ...input, keywords: null })).result)).toEqual(['Recipe not saved: A decision runs only after a keyword matches, so it needs keywords.'])
  })

  // A task with a result runs in the background.
  it('marks a task as a background recipe', async () => {
    const base = { name: 'Research', description: 'Researches a purchase.', style: 'instructions', instructions: 'Compare three options.', keywords: null, question: null, answerType: null, answers: null, background: true, module: null, cards: null, permissions: null }
    expect((await proposeWith(base)).proposals[0]?.background).toBe(true)
  })

  // Strict function calling rejects a schema whose objects leave a property out of `required`.
  it('declares every property as required, with null for values that do not apply', async () => {
    const { tool } = await proposeWith({})
    const parameters = tool.function.parameters as { required: string[], properties: Record<string, unknown>, additionalProperties: boolean }

    expect(parameters.required.sort()).toEqual(Object.keys(parameters.properties).sort())
    expect(parameters.additionalProperties).toBe(false)
  })
})
