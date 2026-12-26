import { isValid, parseISO } from 'date-fns'

/**
 * The kinds of facts that the prompt asks for, in the order of the reply.
 *
 * - `demographics`: the name, the work, the education, and the place of the user.
 * - `interests`: what the user cares about for a long time.
 * - `relationships`: the stable relations of the user.
 * - `events`: dated events, projects, and plans.
 * - `instructions`: rules that the user gave the assistant for all later chats.
 * - `other`: a fact under no known heading. The prompt does not ask for it.
 */
export type ProfileCategory = 'demographics' | 'interests' | 'relationships' | 'events' | 'instructions' | 'other'

/** The languages of the prompt. A reply can use the headings of each language. */
export type ProfileLanguage = 'en' | 'zh'

interface ProfileText {
  /** The headings of the five categories and of the part about the assistant. {@link parseProfileReply} finds the parts by them. */
  headings: Record<Exclude<ProfileCategory, 'other'> | 'assistant', string>
  /** The label of the line that gives the words of the user and their date. */
  evidence: string
  /** The label of the last line, which names the app that wrote the reply. */
  source: string
  prompt: (text: ProfileText) => string
}

const texts: Record<ProfileLanguage, ProfileText> = {
  en: {
    headings: {
      demographics: 'Demographics',
      interests: 'Interests and preferences',
      relationships: 'Relationships',
      events: 'Dated events, projects, and plans',
      instructions: 'Instructions',
      assistant: 'About you',
    },
    evidence: 'Evidence',
    source: 'Import source',
    prompt: text => `Help me move the context of one AI assistant to another AI assistant. Go through our past chats and your memory, and sum up what you know about me.

Do not use first-person or second-person pronouns in sections 1 to 5. Call the person "the user", or write in a neutral form.

Keep the words of the user where you can, most of all for instructions and preferences. Do not invent facts.

Sections, in this order, each with its heading exactly as written:

## 1. ${text.headings.demographics}
The preferred name, the work, the education, and the place where the user lives.

## 2. ${text.headings.interests}
What the user cares about for a long time. Leave out a single purchase or a thing that the user only owns.

## 3. ${text.headings.relationships}
Confirmed and stable relations of the user.

## 4. ${text.headings.events}
Recent events, projects, and plans that matter.

## 5. ${text.headings.instructions}
Rules that the user told you to obey in all later chats, for example "always do X" or "never do Y", and corrections of your behavior. Include only rules from your stored memory, not rules for one chat.

## 6. ${text.headings.assistant}
One short paragraph, addressed to an assistant as "you". Describe the tone, the style, and the role that you take with this user.

Write each entry in sections 1 to 5 as one complete sentence that a reader understands without the other entries. When an entry names many things, name them in that sentence. Do not put a list under an entry.

Format of each entry in sections 1 to 5. Quote the words of the user as evidence where you can:
* The name of the user is <name>.
    * ${text.evidence}: The user said "call me <name>". Date: [YYYY-MM-DD].

Output only this information. Add no opening and no closing sentence.

End the reply with the line "${text.source}: <name>", where <name> is your product name, for example ChatGPT, Claude, or Grok.`,
  },
  zh: {
    headings: {
      demographics: '人口统计信息',
      interests: '兴趣和偏好',
      relationships: '人际关系',
      events: '标注日期的事件、项目和计划',
      instructions: '指令',
      assistant: '关于你',
    },
    evidence: '依据',
    source: '导入来源',
    prompt: text => `你需要协助我把一个 AI 助理中的上下文导入到另一个 AI 助理中。请梳理我们的过往对话和你的记忆，汇总已获取到的关于我的信息。

在第 1 到第 5 部分中，请避免使用第一人称代词（我、我的）和第二人称代词（你、你的）。统一使用“用户”指代记录的对象，或采用中性表述。

尽可能保留用户的原话，尤其是指令和偏好方面的内容。不要编造信息。

按以下顺序输出各部分，标题必须与下面完全一致：

## 1. ${text.headings.demographics}
首选称呼、职业、教育程度和常住地。

## 2. ${text.headings.interests}
长期、持续关注的内容。不包含一次性购买或单纯持有的物品。

## 3. ${text.headings.relationships}
已确认、稳定存在的社会关系。

## 4. ${text.headings.events}
近期重要的事件、项目和计划。

## 5. ${text.headings.instructions}
用户明确要求今后遵循的规则，例如“始终执行 X”“严禁执行 Y”，以及对模型行为的修正。仅包含存储的记忆中的规则，不包含某次对话中的临时规则。

## 6. ${text.headings.assistant}
一小段话，以“你”称呼一个助理。描述面对这位用户时的语气、风格和扮演的角色。

第 1 到第 5 部分的每个条目写成一句完整的话，不看其他条目也能读懂。条目里有多项并列内容时，把它们写在这一句话里，用顿号分隔。不要在条目下面再分行列举。

第 1 到第 5 部分的每个条目采用如下结构，尽量引用用户的原话作为依据：
* 用户的名字是<name>。
    * ${text.evidence}：用户说“叫我<name>”。日期：[YYYY-MM-DD]。

仅输出要求提供的信息。不要添加任何过渡句、开场白或结束语。

最后以“${text.source}：<name>”这一行结尾，其中 <name> 替换为你的产品名称，例如 ChatGPT、Claude、Grok。`,
  },
}

/**
 * The prompt that the user pastes into another AI app, in the language of the user. The reply holds what that app
 * knows about the user, and how it talks to the user. {@link parseProfileReply} reads the reply.
 *
 * @param locale A locale of the interface, for example `zh-Hans`. A Chinese locale gives the Chinese prompt. Each
 * other locale gives the English prompt.
 */
export function profilePromptFor(locale: string): string {
  const text = texts[locale.toLowerCase().startsWith('zh') ? 'zh' : 'en']
  return text.prompt(text)
}

/** One fact about the user from a reply to the prompt. */
export interface ProfileFact {
  category: ProfileCategory
  /** The fact as one sentence. */
  text: string
  /** The words of the user that support the fact, and their date. Missing when the reply gives none. */
  evidence?: string
  /** The day of the evidence, as `YYYY-MM-DD`. Missing when the reply gives no full date. */
  date?: string
}

/** What {@link parseProfileReply} reads from a reply to the prompt. */
export interface ProfileReply {
  /** The facts about the user, in the order of the reply. */
  facts: ProfileFact[]
  /** How the other assistant talks to the user. Empty when the reply has no such part. */
  persona: string
  /** The product name that the reply gives in its last line, for example `ChatGPT`. */
  source?: string
}

type Section = ProfileCategory | 'assistant'

/** A day as the prompt asks for it. The check of the calendar day is in {@link dateOf}. */
const dayPattern = /\d{4}-\d{2}-\d{2}/g
/** The labels that a reply puts before the date of the evidence, in each language of the prompt, in lower case. */
const dateLabels = ['date:', 'date：', '日期:', '日期：']

/**
 * The day when the user said the evidence. The prompt asks for it after a label, as `Date: [YYYY-MM-DD]`.
 *
 * The quoted words of the user can hold other dates, so the day after the last label counts. A label with the
 * placeholder of the prompt gives no day. Evidence without a label gives its last day.
 *
 * @example
 * dateOf('The user said "my trip starts on 2027-06-01". Date: [2026-04-12].')
 * // => '2026-04-12'
 */
function dateOf(evidence: string | undefined): string | undefined {
  if (!evidence)
    return undefined
  const lower = evidence.toLowerCase()
  const labelAt = Math.max(...dateLabels.map(label => lower.lastIndexOf(label)))
  const days = (labelAt >= 0 ? evidence.slice(labelAt) : evidence).match(dayPattern)
  const day = labelAt >= 0 ? days?.[0] : days?.at(-1)
  return day && isValid(parseISO(day)) ? day : undefined
}

const listMarker = /^\s*(?:[-*•]|\d+[.)])\s+/
const leadingSpace = /^\s*/
/** The end of an entry that opens a list: a colon, with emphasis marks after it or not. */
const listOpening = /[:：][*_\s]*$/
/** The end of a whole sentence. A list item is a name or a phrase, so it has no such end. */
const sentenceEnd = /[.。!！?？]["”’」』)）*_]*$/

/**
 * Joins an entry that ends with a colon and the items that the reply lists under it into one sentence.
 * The colon tells the language of the entry, so a full-width colon gets the Chinese separator.
 *
 * @example
 * sentenceOfList('The user works with:', ['Rust', 'Go'])
 * // => 'The user works with: Rust, Go'
 * sentenceOfList('用户常用的语言包括：', ['Rust', 'Go'])
 * // => '用户常用的语言包括：Rust、Go'
 */
function sentenceOfList(opening: string, items: readonly string[]): string {
  const lead = opening.replace(/[*_\s]+$/, '')
  return lead.endsWith('：') ? `${lead}${items.join('、')}` : `${lead} ${items.join(', ')}`
}

/** The headings of each language, in lower case, with the section of each. */
const sectionsByHeading = new Map(Object.values(texts).flatMap(text =>
  Object.entries(text.headings).map(([section, heading]) => [heading.toLowerCase(), section as Section] as const),
))
const evidenceLabels = Object.values(texts).map(text => text.evidence.toLowerCase())
const sourceLabels = Object.values(texts).map(text => text.source.toLowerCase())

/**
 * The text after a label and its colon, when the line starts with one of the labels.
 *
 * @example
 * afterLabel('依据：用户说“叫我小林”。', ['evidence', '依据'])
 * // => '用户说“叫我小林”。'
 */
function afterLabel(line: string, labels: readonly string[]): string | undefined {
  const text = line.replace(/^[*_]+/, '')
  const label = labels.find(item => text.toLowerCase().startsWith(item))
  if (!label)
    return undefined
  // A model writes the label in bold as `**Evidence:**` or as `**Evidence**:`.
  const rest = text.slice(label.length).replace(/^[*_\s]+/, '')
  return rest.startsWith(':') || rest.startsWith('：') ? rest.slice(1).replace(/^[*_\s]+/, '').trim() : undefined
}

/**
 * The section that a line starts, when the line is one of the headings. A model writes a heading as
 * `## 1. Demographics`, `**Demographics**`, or `1) Demographics:`.
 */
function sectionOf(line: string): Section | undefined {
  // Emphasis can stand before the number or after it: `**1. Demographics**` or `1. **Demographics**`.
  const title = line.trim().replace(/^[#*\s]+/, '').replace(/^\d+[.)、]\s*/, '').replace(/^[*_\s]+/, '').replace(/[*_:：\s]+$/, '').toLowerCase()
  return sectionsByHeading.get(title)
}

/**
 * Splits a reply to the prompt into facts about the user, a description of the assistant, and the source.
 *
 * The reader accepts loose output. An entry without evidence keeps its text. A reply without headings reads as
 * facts of the category `other`: each list line is one fact, or each line when the reply has no list. An entry that ends
 * with a colon takes the lines under it as its list, and they become one sentence.
 *
 * @example
 * parseProfileReply('## 1. Demographics\n* The user is Lin.\n    * Evidence: The user said "call me Lin".\n\n## 6. About you\nYou answer briefly.\n\nImport source: ChatGPT')
 * // => { facts: [{ category: 'demographics', text: 'The user is Lin.', evidence: 'The user said "call me Lin".' }], persona: 'You answer briefly.', source: 'ChatGPT' }
 */
export function parseProfileReply(reply: string): ProfileReply {
  const facts: ProfileFact[] = []
  const persona: string[] = []
  const loose: Array<{ text: string, listed: boolean }> = []
  let source: string | undefined
  let section: Section | undefined
  // The indentation of the last entry. A deeper list line under it is its evidence.
  let entryIndent = 0
  // The last entry ends with a colon and still takes list items. Each item is one line of the reply, so without
  // this state each item becomes a fact of its own, and the evidence of the whole list goes to the last item.
  let openList: { opening: string, items: string[], itemIndent: number } | undefined

  for (const line of reply.split(/\r?\n/)) {
    // A model often puts its reply in a code block.
    if (!line.trim() || line.trim().startsWith('```'))
      continue

    const heading = sectionOf(line)
    if (heading) {
      section = heading
      openList = undefined
      continue
    }

    const listed = listMarker.test(line)
    const text = line.replace(listMarker, '').trim()
    const named = afterLabel(text, sourceLabels)
    if (named !== undefined) {
      source = named.replace(/^[<"“]+/, '').replace(/[>"”.。]+$/, '').trim() || undefined
      continue
    }
    if (section === 'assistant') {
      persona.push(text)
      continue
    }
    if (section === undefined) {
      loose.push({ text, listed })
      continue
    }

    const indent = leadingSpace.exec(line)?.[0].length ?? 0
    const last = facts.at(-1)
    const evidence = afterLabel(text, evidenceLabels)
    // A list item is a deeper line, or a line at the depth of the entry that is no whole sentence. A whole sentence
    // at the depth of the entry is the next entry. An item cannot open a second list.
    if (last && openList && evidence === undefined && text && (indent > entryIndent || (!sentenceEnd.test(text) && !listOpening.test(text)))) {
      // A long item can wrap onto a deeper line without a list marker. It continues the last item.
      if (!listed && openList.items.length > 0 && indent > openList.itemIndent) {
        openList.items[openList.items.length - 1] += ` ${text}`
      }
      else {
        openList.items.push(text)
        openList.itemIndent = indent
      }
      last.text = sentenceOfList(openList.opening, openList.items)
      continue
    }
    // The evidence of a list stands after its last item, so it ends the list.
    openList = undefined
    const belongsToLast = last?.category === section && (evidence !== undefined || (listed && indent > entryIndent))
    if (last && belongsToLast) {
      last.evidence = [last.evidence, evidence ?? text].filter(Boolean).join('\n')
      continue
    }
    // A long line of the reply can wrap onto a deeper line without a list marker. It continues the last line.
    if (last?.category === section && !listed && indent > entryIndent) {
      if (last.evidence)
        last.evidence = `${last.evidence} ${text}`
      else
        last.text = `${last.text} ${text}`
      continue
    }
    if (!text)
      continue
    facts.push({ category: section, text })
    entryIndent = indent
    if (listOpening.test(text))
      openList = { opening: text, items: [], itemIndent: indent }
  }

  // Lines before the first known heading. In a reply without a known heading, they are the facts. In a reply with one,
  // a plain line is an opening sentence, and a list line is a fact under a heading that the reader does not know.
  const hasList = loose.some(line => line.listed)
  const stray = loose.filter(line => line.text && (section === undefined ? line.listed || !hasList : line.listed && afterLabel(line.text, evidenceLabels) === undefined))
  facts.unshift(...stray.map((line): ProfileFact => ({ category: 'other', text: line.text })))

  for (const fact of facts) {
    const date = dateOf(fact.evidence)
    if (date)
      fact.date = date
  }

  const seen = new Set<string>()
  return {
    facts: facts.filter(fact => !seen.has(fact.text) && seen.add(fact.text)),
    persona: persona.join('\n'),
    ...(source ? { source } : {}),
  }
}
