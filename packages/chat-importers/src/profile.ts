/**
 * The two headings of the reply. They stay in English in every language, because {@link parseProfileReply}
 * finds the two parts by them.
 */
const aboutUserHeading = 'About me'
const aboutAssistantHeading = 'About you'

/**
 * The prompt that the user pastes into another AI app. The reply holds what that app knows about the user,
 * and how it talks to the user. {@link parseProfileReply} reads the reply.
 */
export const profilePrompt = `I am moving to another AI app. Write down what you know about me, so that I can take it with me.

Reply with exactly two sections and nothing else. Keep the two headings in English, exactly as written. Write the content in the language that I use with you.

## ${aboutUserHeading}
One fact on each line, and each line starts with "- ". Write each fact as a full sentence about "the user", so that it is clear without the other lines. Include my name, my work, my projects, my preferences, my habits, the people and things that I talk about, and how I want you to answer. Use your memory, my custom instructions, and our past chats. Do not invent facts.

## ${aboutAssistantHeading}
One short paragraph, addressed to an assistant as "you". Describe the tone, the style, and the role that you take when you talk with me.`

/** What {@link parseProfileReply} reads from a reply to {@link profilePrompt}. */
export interface ProfileReply {
  /** One fact about the user for each entry. */
  facts: string[]
  /** How the other assistant talks to the user. Empty when the reply has no such part. */
  persona: string
}

/**
 * The section that a line starts, when the line is one of the two headings. A model writes a heading as
 * `## About me`, `**About me**`, or `About me:`.
 */
function headingOf(line: string): 'user' | 'assistant' | undefined {
  const title = line.trim().replace(/^[#*]+/, '').replace(/[*:]+$/, '').trim().toLowerCase()
  if (title === aboutUserHeading.toLowerCase())
    return 'user'
  if (title === aboutAssistantHeading.toLowerCase())
    return 'assistant'
  return undefined
}
const listMarker = /^\s*(?:[-*•]|\d+[.)])\s+/

/**
 * Splits a reply to {@link profilePrompt} into facts about the user and a description of the assistant.
 * A reply without the headings reads as facts only: each list line is one fact, or each line when there is no list.
 *
 * @example
 * parseProfileReply('## About me\n- The user writes Rust.\n\n## About you\nYou answer in short sentences.')
 * // => { facts: ['The user writes Rust.'], persona: 'You answer in short sentences.' }
 */
export function parseProfileReply(reply: string): ProfileReply {
  const sections = { user: [] as string[], assistant: [] as string[], none: [] as string[] }
  let current: keyof typeof sections = 'none'

  for (const line of reply.split(/\r?\n/)) {
    // A model often puts its reply in a code block.
    if (/^\s*```/.test(line))
      continue
    const heading = headingOf(line)
    if (heading) {
      current = heading
      continue
    }
    if (line.trim())
      sections[current].push(line)
  }

  const hasHeadings = sections.user.length > 0 || sections.assistant.length > 0
  const factLines = hasHeadings ? sections.user : sections.none
  const listLines = factLines.filter(line => listMarker.test(line))
  const facts = (listLines.length ? listLines : factLines)
    .map(line => line.replace(listMarker, '').trim())
    .filter(Boolean)

  return {
    facts: [...new Set(facts)],
    persona: sections.assistant.map(line => line.trim()).join('\n'),
  }
}
