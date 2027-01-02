import type { ChatInvokedRecipe } from '../types/chat'

/** A yes-or-no question. */
interface NoulQuestion {
  type: 'noul'
  instructions: string
  /** What yes and no mean. */
  criteria: { true: string, false: string }
}

/** Picks one named option. */
interface ChoiceQuestion {
  type: 'choice'
  instructions: string
  /** Option name to its meaning. */
  criteria: Record<string, string>
}

/** The question of a decision: yes or no, or one of some options. */
export type DecisionQuestion = NoulQuestion | ChoiceQuestion

/**
 * What one answer of a decision does. An answer without an action replies as usual.
 * - `stay-quiet`: the character reads the message and does not reply.
 * - `hint`: the character replies and keeps a sentence in mind.
 * - `recipe`: the character uses another recipe.
 */
export type DecisionAction
  = | { kind: 'stay-quiet' }
    | { kind: 'hint', text: string }
    | { kind: 'recipe', recipeId: string }

/**
 * A decision: one question about the owner's message, and the action of each answer.
 * The character uses it when the description of its recipe fits, and the owner starts it with a code word. The character
 * picks one answer, and code picks what follows.
 */
export interface RecipeDecision {
  question: DecisionQuestion
  /** Answer key to action. The keys are `true` and `false`, or the option names. An answer without an action replies as usual. */
  actions: Record<string, DecisionAction>
}

/**
 * A card that a recipe brings. It draws the parts of the kind `recipe/<recipe id>/<name>` with the card script
 * `cards.<name>` of the recipe module. See `docs/ai/adr/2026-12-15-bubble-cards.md`.
 */
export interface RecipeCard {
  /** The name of the card in its recipe, and of its script in the module. */
  name: string
  /** A part that shows how the card draws, in the preview of a proposal and in Settings. */
  example: { data: unknown, text: string }
}

/**
 * The capabilities that the code of a recipe can declare. The schemas of proposals, imports, and backups read this one
 * list, so a new capability reaches all of them.
 */
export const RECIPE_PERMISSION_KINDS = ['model', 'network', 'files', 'timers', 'tools'] as const

/**
 * The capabilities that a list of permissions declares more than once. A recipe gives each capability one purpose, so
 * the owner allows the purpose that the questions and the settings show. Proposals, imports, and backups refuse a
 * list with any.
 *
 * @example
 * repeatedPermissionKinds([{ kind: 'timers', purpose: 'Water' }, { kind: 'timers', purpose: 'Review' }])
 * // => ['timers']
 */
export function repeatedPermissionKinds(permissions: readonly { kind: string }[]): string[] {
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const { kind } of permissions)
    (seen.has(kind) ? repeated : seen).add(kind)
  return [...repeated]
}

/**
 * A capability that the code of a recipe uses. The edit page of the recipe lists each one with its purpose. A use asks
 * the owner in the chat, unless the owner allowed it for good.
 */
export interface RecipePermission {
  /**
   * `network` fetches from the web. `files` reads and saves files that the owner picks, and lets a script use the folder
   * of the recipe. `model` asks the model.
   * `timers` sets a repeating timer, which runs while the owner is away. `tools` calls the tools of this computer from a
   * script: connected MCP servers, commands, and Computer Use.
   */
  kind: typeof RECIPE_PERMISSION_KINDS[number]
  /** What the recipe uses it for, in one sentence. The edit page and each request in the chat show it. */
  purpose: string
  /** The owner allowed it for good, so a use asks no more. */
  allowed?: boolean
}

/**
 * A signed statement of AIRI Cloud, as a recipe file carries it. `RecipeTokenSchema` in `@proj-airi/server-sdk-shared`
 * has the format.
 */
export interface RecipeToken {
  payload: string
  signatures: Array<{ protected: string, signature: string }>
}

/** One recipe. The user, a model proposal, or a recipe file supplies it. */
export interface Recipe {
  id: string
  name: string
  /** When the recipe fits. The conversation model reads it to choose. */
  description: string
  /** The steps that the conversation or a background run follows. A decision recipe has none. */
  instructions: string
  /** A decision recipe asks this before a reply, instead of giving steps. */
  decision?: RecipeDecision
  /**
   * The code words of the recipe: commands that the owner types at the start of a message, and the composer completes
   * them. Each one has the standard form of `commandWordOf`. A word of an older version reads in that form too. Without
   * code words, only the conversation run chooses the recipe.
   */
  keywords: string[]
  /** Who brought the recipe. An imported recipe came from a recipe file, and it waits for approval like a proposal. */
  source: 'user' | 'model' | 'imported'
  enabled: boolean
  /**
   * An id that changes each time the owner turns the recipe on. A timer that a card set under another id belongs to an
   * earlier turn of the recipe and leaves, also when a window read the turn off and on as one change. An id, not a
   * time, keeps the order when the clock of the device changes.
   */
  enabledId?: string
  /**
   * The user authorized this recipe once. Later uses need no prompt.
   * A model proposal waits unauthorized until the user approves it.
   */
  approved: boolean
  /**
   * The recipe runs as a task in its own session, and its result reaches the conversation later.
   * Without it, using the recipe gives its steps to the conversation, which follows them itself.
   */
  background?: boolean
  /**
   * A module for QuickJS. It exports `cards`, with `view(data, state)` and `on(event, data, state)` for each card script.
   * It runs without host functions.
   */
  module?: string
  /** The cards of the parts that the recipe makes. */
  cards?: RecipeCard[]
  /** The capabilities that the code uses. */
  permissions?: RecipePermission[]
  /**
   * The desktop lanes on which a turn that a card of this recipe started keeps the Auto or Full of its session. Without
   * a lane, the Host asks for each action of such a turn on it. The owner sets it on the edit page. An approved change
   * of the code drops it, because the owner trusted the code that was there.
   */
  keepsSessionMode?: RecipeHostLane[]
  /**
   * The id of the approved recipe that this record changes. The model proposes the change, and the record waits
   * unapproved beside the recipe, which runs as it was. An approval moves the fields of the record into the recipe, and
   * the record goes.
   */
  replaces?: string
  /**
   * The fields of the recipe that `replaces` names, when the change began. An approval moves only the fields that the
   * change changed since then, so an edit of the owner meanwhile stays.
   */
  base?: RecipeContent
  /** The token of the last signed version. Absent for a recipe that nobody signed. The recipe can differ from that version. */
  signed?: RecipeToken
  /**
   * The name of the recipe outside this device: in its file, in its signature, and for the list of harmful recipes. A
   * recipe has it only while it has a name that this device gave it, because another recipe had its name.
   */
  publishedName?: string
  /**
   * The `recipe` member of the file that brought the recipe. A recipe has it only when this version cannot write the member
   * again, for example with a key that it does not know, or cannot read the signature. While the recipe has the content
   * hash `stored`, nobody changed it since the import, and `member` is what it is outside this device.
   */
  file?: { member: { name: string }, stored: string }
}

/** A lane of the desktop Host: terminal commands, or Computer Use. `HOST_LANES` in `@proj-airi/stage-shared/terminal-approval` holds the same names. */
export type RecipeHostLane = 'terminal' | 'computer_use'

/** The fields that say what a recipe does, without its id, source, switch, and approval. */
export type RecipeContent = Pick<Recipe, 'name' | 'description' | 'instructions' | 'decision' | 'keywords' | 'background' | 'module' | 'cards' | 'permissions'>

/** Recipes that can run now: enabled and authorized. */
export function usableRecipes(recipes: readonly Recipe[]) {
  return recipes.filter(recipe => recipe.enabled && recipe.approved)
}

/**
 * Whether a conversation can start a recipe: it has a manual with steps, or a question. The composer menu, the code
 * words of a message, and the recipe tool read this one rule.
 */
export function isStartableRecipe(recipe: Pick<Recipe, 'instructions' | 'decision'>) {
  return recipe.instructions.trim().length > 0 || Boolean(recipe.decision)
}

/**
 * The recipe that a tool call names: the one with that id, or else the only one with that name. Names ignore letter case
 * and outer spaces. A name that two recipes share names none, so a call never reaches a recipe by list order.
 *
 * @example
 * calledRecipeOf([{ id: 'user:a', name: 'Check' }, { id: 'user:b', name: 'check' }], 'Check')
 * // => undefined
 */
export function calledRecipeOf<T extends Pick<Recipe, 'id' | 'name'>>(recipes: readonly T[], key: string): T | undefined {
  const wanted = key.trim()
  const byId = recipes.find(recipe => recipe.id === wanted)
  if (byId)
    return byId
  const named = recipes.filter(recipe => recipe.name.trim().toLowerCase() === wanted.toLowerCase())
  return named.length === 1 ? named[0] : undefined
}

/** Whether a recipe runs in its own session. */
export function isBackgroundRecipe(recipe: Recipe) {
  return recipe.background === true
}

const NO_INVOCATIONS: readonly ChatInvokedRecipe[] = Object.freeze([])

/**
 * The recipes that the owner invoked with a message. A message stored before `invoked` keeps them in `skills`.
 *
 * @example
 * invocationsOf({ skills: [{ kind: 'steps', name: 'Focus', instructions: 'Give one next step.' }] })
 * // => [{ kind: 'steps', name: 'Focus', instructions: 'Give one next step.' }]
 */
export function invocationsOf(message: { invoked?: readonly ChatInvokedRecipe[], skills?: readonly ChatInvokedRecipe[] }): readonly ChatInvokedRecipe[] {
  return message.invoked ?? message.skills ?? NO_INVOCATIONS
}

/** A character that a code word holds after its slash: a letter or a number of any script, its mark, `-`, or `_`. */
const CODE_WORD_CLASS = String.raw`[\p{L}\p{N}\p{M}_-]`
const CODE_WORD_CHAR = new RegExp(CODE_WORD_CLASS, 'u')
/** A `/` at the start of a text and the code word characters after it. The `u` flag reads each code point whole. */
const LEADING_COMMAND = new RegExp(String.raw`^\/(${CODE_WORD_CLASS}*)`, 'u')

/**
 * A code word in its standard form: `/` and letters, numbers, `-`, or `_`. A word without a slash gets one. Spaces
 * become `-`, and other characters drop, so a word of an older version still works. A word with nothing left gives an
 * empty text.
 *
 * @example
 * commandWordOf('五子棋')
 * // => '/五子棋'
 * commandWordOf('color palette')
 * // => '/color-palette'
 */
export function commandWordOf(word: string): string {
  const body = word.trim().replace(/^\/+/, '').replace(/\s+/g, '-')
  const kept = [...body].filter(char => CODE_WORD_CHAR.test(char)).join('').replace(/-{2,}/g, '-').replace(/^-|-$/g, '')
  return kept ? `/${kept}` : ''
}

/**
 * The code words of a recipe as the owner types them: each in its standard form (see `commandWordOf`), in the order of
 * `keywords`, without a word that keeps nothing, and once each. Letter case does not count, as for a match, so the first
 * form stays. A stored list keeps what an older version or a recipe file wrote, and every reader shows it through this.
 *
 * @example
 * commandWordsOf(['color palette', 'color-palette', '🎨', 'Swatch', 'swatch'])
 * // => ['/color-palette', '/Swatch']
 */
export function commandWordsOf(keywords: readonly string[]): string[] {
  const seen = new Set<string>()
  return keywords.map(commandWordOf).filter((word) => {
    const key = word.toLowerCase()
    if (!word || seen.has(key))
      return false
    seen.add(key)
    return true
  })
}

/**
 * A code word in its standard form without the slash, as the owner types it after `/`. The `/` menu, the edit page, and
 * a recipe that the model reads for a change show this form. A word with nothing left gives an empty text.
 *
 * @example
 * bareCommandWordOf('/五子棋')
 * // => '五子棋'
 * bareCommandWordOf('color palette')
 * // => 'color-palette'
 */
export function bareCommandWordOf(word: string): string {
  return commandWordOf(word).slice(1)
}

/**
 * The command at the start of a text: the code word characters that follow its `/`, as typed, and the text after them.
 * The code word ends at the first character that no code word holds, such as a space or a comma, so `/player` holds
 * `player` and never `play`. The composer menu and the host read this one boundary. A text without a leading `/` gives
 * `undefined`, and a lone `/` gives an empty word.
 *
 * @example
 * commandOf('/五子棋，来一局')
 * // => { word: '五子棋', rest: '，来一局' }
 */
export function commandOf(text: string): { word: string, rest: string } | undefined {
  const match = LEADING_COMMAND.exec(text)
  return match ? { word: match[1]!, rest: text.slice(match[0].length) } : undefined
}

/**
 * The recipes whose code word a message of the owner starts with. A code word later in the message, for example in a
 * pasted text, starts nothing. Matching ignores letter case. Recipes can share a code word, so the result can hold more
 * than one, and the caller picks: the composer menu binds one recipe, and the host never picks one by list order.
 *
 * @example
 * commandRecipesOf([{ keywords: ['五子棋'] }], '/五子棋，来一局')
 * // => [{ keywords: ['五子棋'] }]
 */
export function commandRecipesOf<T extends Pick<Recipe, 'keywords'>>(recipes: readonly T[], text: string): T[] {
  const typed = commandOf(text.trimStart())?.word.toLowerCase()
  if (!typed)
    return []
  return recipes.filter(recipe => recipe.keywords.some(word => commandWordOf(word).toLowerCase() === `/${typed}`))
}

/** Whether a text starts with a character that a code word holds, read by code point. */
const STARTS_WITH_CODE_WORD_CHAR = new RegExp(`^${CODE_WORD_CLASS}`, 'u')

/**
 * Where the start of a text ends that reads as `lower` in lower case, or `undefined` when the text starts otherwise.
 * Lower case can change the length of a letter, for example "İ" becomes "i̇", so the end is an index of the text itself.
 */
function lowerPrefixEnd(text: string, lower: string): number | undefined {
  if (!lower)
    return undefined
  let end = 0
  // Each step adds one code point. The lower case of the start only grows, so the first start that is as long as
  // `lower` decides.
  for (const char of text) {
    end += char.length
    const start = text.slice(0, end).toLowerCase()
    if (start.length >= lower.length)
      return start === lower ? end : undefined
  }
  return undefined
}

/**
 * The name that a text starts with, among some names, and the text after it: the longest name that ends where a code
 * word ends, at the end of the text or at a character that no code word holds, such as a space. Spaces before it and
 * letter case do not count. The host, the `/` menu, and the composer read a name after a code word with this one rule.
 * `rest` is the text of the owner after the name, so a writer that replaces the name keeps the rest as it was typed.
 *
 * @example
 * leadingNameOf(' Gomoku Pro, go', ['Gomoku', 'Gomoku Pro'])
 * // => { name: 'Gomoku Pro', rest: ', go' }
 * leadingNameOf('Researching', ['Research'])
 * // => undefined
 */
export function leadingNameOf(text: string, names: readonly string[]): { name: string, rest: string } | undefined {
  const trimmed = text.trimStart()
  let found: { name: string, rest: string } | undefined
  for (const name of names) {
    const end = lowerPrefixEnd(trimmed, name.trim().toLowerCase())
    if (end !== undefined && !STARTS_WITH_CODE_WORD_CHAR.test(trimmed.slice(end)) && (!found || name.trim().length > found.name.trim().length))
      found = { name, rest: trimmed.slice(end) }
  }
  return found
}

/**
 * The recipe that a message of the owner starts with its code word, from one pass over `recipes`:
 * - With `recipeId`, which a pick of the owner gives, the recipe with that id while the code word is one of its own.
 *   Otherwise none, so no other recipe takes its place.
 * - Without it, the only recipe with that code word, or, when recipes share it, the one whose name follows it (see
 *   `leadingNameOf`), for example `/gomoku Gomoku Pro, go`. Without a name that one recipe has, a shared code word
 *   starts none, so list order never picks for the owner.
 *
 * @example
 * commandRecipeOf([{ id: 'a', name: 'Gomoku', keywords: ['gomoku'] }, { id: 'b', name: 'Gomoku Pro', keywords: ['gomoku'] }], '/gomoku Gomoku Pro, go')
 * // => { id: 'b', name: 'Gomoku Pro', keywords: ['gomoku'] }
 */
export function commandRecipeOf<T extends Pick<Recipe, 'id' | 'name' | 'keywords'>>(recipes: readonly T[], text: string, recipeId?: string): T | undefined {
  return selectCommandRecipe(commandRecipesOf(recipes, text), text, recipeId)
}

/**
 * The recipe that a message of the owner starts, among `matched`, the recipes whose code word starts the message (see
 * `commandRecipesOf`). It follows the rule of `commandRecipeOf` without another pass over all recipes, so a caller that
 * has the matches already, such as the `/` menu, reads them once.
 *
 * @example
 * selectCommandRecipe([{ id: 'a', name: 'Gomoku' }, { id: 'b', name: 'Gomoku Pro' }], '/gomoku Gomoku Pro, go')
 * // => { id: 'b', name: 'Gomoku Pro' }
 */
export function selectCommandRecipe<T extends Pick<Recipe, 'id' | 'name'>>(matched: readonly T[], text: string, recipeId?: string): T | undefined {
  if (recipeId !== undefined)
    return matched.find(recipe => recipe.id === recipeId)
  if (matched.length <= 1)
    return matched[0]
  const name = leadingNameOf(commandOf(text.trimStart())?.rest ?? '', matched.map(recipe => recipe.name))?.name
  const named = name ? matched.filter(recipe => recipe.name.trim().toLowerCase() === name.trim().toLowerCase()) : []
  return named.length === 1 ? named[0] : undefined
}

/** One answer that the character can give: the id that it answers with, the action key, and what the answer means. */
export interface DecisionOption {
  id: string
  key: string
  meaning: string
}

/**
 * The answers of a decision in order: yes then no, or the options.
 * The character answers with the id: `yes` or `no`, or an option number from 1.
 */
export function decisionOptions(question: DecisionQuestion): DecisionOption[] {
  if (question.type === 'noul')
    return [{ id: 'yes', key: 'true', meaning: question.criteria.true }, { id: 'no', key: 'false', meaning: question.criteria.false }]
  return Object.entries(question.criteria).map(([key, meaning], index) => ({ id: String(index + 1), key, meaning }))
}

/**
 * Picks what follows the character's answer. The character commits to one answer, and code picks its action.
 * A decision has no unsure answer, so every judgment leads to the action of the answer that the character chose.
 *
 * Returns:
 * - The answered option and its action. Without an action, the character replies as usual.
 * - An error text for an answer that the decision does not have, so the character can fix its call.
 */
export function judgeDecision(decision: RecipeDecision, answerId: string): { option: DecisionOption, action?: DecisionAction } | string {
  const options = decisionOptions(decision.question)
  const option = options.find(entry => entry.id === answerId.trim())
  if (!option)
    return `The answer must be one of: ${options.map(entry => entry.id).join(', ')}.`
  const action = decision.actions[option.key]
  return { option, ...(action ? { action } : {}) }
}
