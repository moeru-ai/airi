import { useTextGeneration } from '../../composables/text-generation'
import { useCharacterRuntimeConfig } from '../character/runtime-config'

/** Whether a reader found nothing, or did not answer. A reply in any language that goes on after OK names a fault. */
function isFine(reply: string | undefined) {
  return !reply || /^[\p{P}\p{S}\s]*ok[\p{P}\p{S}\s]*$/iu.test(reply)
}

/** Reads the texts of a recipe in a request beside the chat that wrote them. */
export function useCardStepReader() {
  const runtimeConfig = useCharacterRuntimeConfig()
  const { generateText } = useTextGeneration()

  async function read(sessionId: string, system: string, text: string, signal?: AbortSignal): Promise<string | undefined> {
    const consciousness = runtimeConfig.resolveForSession(sessionId)?.consciousness ?? runtimeConfig.resolveAccountDefaults().consciousness
    if (!consciousness.provider || !consciousness.model)
      return undefined
    const reply = await generateText({ providerId: consciousness.provider, model: consciousness.model })({ turns: [
      { id: 'card-step-instructions', type: 'system', authority: 'system', content: [{ type: 'text', text: system }] },
      { id: 'card-step-request', type: 'user', content: [{ type: 'text', text }] },
    ] }, signal ?? new AbortController().signal)
    return reply.trim() || undefined
  }

  /**
   * What ties the texts of a recipe to one computer, with the words that replace it. Undefined when other people can use
   * them. `texts` holds what goes to them, by the name of each text: the manual, for example, and what each step does.
   */
  async function tiesOf(texts: Readonly<Record<string, string>>, sessionId: string, signal?: AbortSignal) {
    const reply = await read(sessionId, [
      'A recipe goes to other people. Each of them has another computer, with another operating system, other programs, other folders, and other accounts. Below are its name, its description, its manual, and a sentence for each step. A helper on that computer reads the sentence of a step and writes the code that does it there.',
      'Find the ties. A tie is the name of one particular thing that another computer can lack: an operating system, a part that only one system has, a command of a terminal, a program that another one can replace, a path of one computer, an account, or a person.',
      'A word for a kind of thing is no tie, because each computer has its own. So a kind of program, the owner, an account without a name, and a part that every desktop has are no ties. These are no ties either: a code word with a slash, which starts the recipe on every computer, the folders that every system gives each account, which are the desktop and the folders for downloads, documents, pictures, music, and videos, by name or as a path that starts with `~`, a name that the recipe gives to its own cards, files, folders, steps, and fields, a file format, a device that the work is about, and a service or an app that the work itself is about.',
      'Answer with one line for each text that has ties: which text, all of its ties, and how the part around them reads without any of them, so that it says what happens and leaves open with what. When no text has a tie, answer only with OK.',
    ].join('\n'), Object.entries(texts).map(([name, text]) => `${name}: ${text}`).join('\n'), signal)
    return isFine(reply) ? undefined : reply
  }

  return { tiesOf }
}
