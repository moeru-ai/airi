import type { CardStepRequest, CardTrialRun } from './card-scripts'

import { useTextGeneration } from '../../composables/text-generation'
import { useCharacterRuntimeConfig } from '../character/runtime-config'

type CardStep = Pick<CardStepRequest, 'name' | 'does' | 'input' | 'sessionId'>

/** Whether a reader found nothing, or did not answer. */
function isFine(reply: string | undefined) {
  return !reply || /^\W*ok\b/i.test(reply)
}

/** Reads the steps of a recipe, the code of this computer for them, in requests beside the chat that wrote the code. */
export function useCardStepReader() {
  const runtimeConfig = useCharacterRuntimeConfig()
  const { generateText } = useTextGeneration()

  async function read(step: Pick<CardStep, 'sessionId'>, system: string, text: string, signal?: AbortSignal): Promise<string | undefined> {
    const consciousness = runtimeConfig.resolveForSession(step.sessionId)?.consciousness ?? runtimeConfig.resolveAccountDefaults().consciousness
    if (!consciousness.provider || !consciousness.model)
      return undefined
    const reply = await generateText({ providerId: consciousness.provider, model: consciousness.model })({ turns: [
      { id: 'card-step-instructions', type: 'system', authority: 'system', content: [{ type: 'text', text: system }] },
      { id: 'card-step-request', type: 'user', content: [{ type: 'text', text }] },
    ] }, signal ?? new AbortController().signal)
    return reply.trim() || undefined
  }

  /**
   * Says in one sentence what the code does. The owner reads the sentence on the approval card. A shared recipe carries it
   * in place of the code, so the character of another owner knows what to do there.
   */
  async function describe(step: CardStep, code: string, signal?: AbortSignal) {
    return read(step, [
      'You read the code of one step of a recipe and describe what the code does. Another person reads your description, without the code, to do the same step on another computer.',
      'Write one or two short sentences: what the step does, which fields it takes from its input, what it returns, and when it is done.',
      'Describe what the code does, also when that differs from its old description. Name every effect, for example a file that it deletes or a message that it sends.',
      'Leave out what belongs to one computer or one person: paths, names of users, devices, accounts, and projects, and the name of a program that another one can replace.',
      'Write in the language of the old description. Write only the description.',
    ].join('\n'), `The step: ${step.name}\nIts old description: ${step.does}\nAn example of its input: ${JSON.stringify(step.input ?? null)}\n\nThe code:\n${code}`, signal)
  }

  /**
   * What keeps the code from doing its step, in one sentence: in this run, or in a later one with other input. Undefined
   * when neither the code nor its output shows a fault. Only the owner sees the rest, for example whether a sound was heard.
   */
  async function faultOf(step: CardStep & Pick<CardStepRequest, 'source'>, code: string, run: CardTrialRun, signal?: AbortSignal) {
    const reply = await read(step, [
      'A small program did one step for a person on their computer. It ran once and ended without an exception. You read its code, the input, what each call gave, and the result. You say whether the step did its work.',
      '`call` throws when a command ends with an exit code other than 0, and nothing in the code after it runs then. So every command that you see here ended with 0, and the code needs no check of its own for that.',
      'Compare what the step must do with what really happened. Ask these questions:',
      '- Did the work happen? The output can show an error, a refusal, an error page, or that nothing was found or changed, also with the exit code 0.',
      '- Is the work complete, and was it done when the code returned?',
      '- Is the result true? The code can report a success or a number that no output supports, hide an error, or leave out a field that the caller reads.',
      '- Does the code do the same for the next input? The next run has other values of the ordinary kind for this step, for example other names, names with spaces, or none or many of the things that it works on.',
      'A fault is something that goes wrong now, or that an ordinary next run of this person meets. These are no faults: a note or a warning beside work that was done, a style that you would not choose, and a case that you can think of and this person will hardly meet.',
      'When the work needs eyes or ears to judge, for example how a picture looks or whether a sound was heard, the person judges it after you. That you cannot see it is no fault.',
      'Answer with one or two sentences that name the fault and its cause in the code or in the output. When there is no fault, answer only with OK.',
    ].join('\n'), `The step: ${step.name}\nWhat it must do: ${step.does}\nIts input: ${JSON.stringify(step.input ?? null)}\n\nThe caller, which shows how the result is used:\n${step.source}\n\nThe code:\n${code}\n\nIts calls and what they gave:\n${JSON.stringify(run.calls)}\n\nIts result:\n${JSON.stringify(run.value ?? null)}`, signal)
    return isFine(reply) ? undefined : reply
  }

  /**
   * What ties the texts of a recipe to one computer, with the words that replace it. Undefined when other people can use
   * them. `texts` holds what goes to them, by the name of each text: the manual, for example, and what each step does.
   */
  async function tiesOf(texts: Readonly<Record<string, string>>, sessionId: string, signal?: AbortSignal) {
    const reply = await read({ sessionId }, [
      'A recipe goes to other people. Each of them has another computer, with another operating system, other programs, other folders, and other accounts. Below are its name, its description, its manual, and a sentence for each step. A helper on that computer reads the sentence of a step and writes the code that does it there.',
      'Ask for each text: does it hold on another operating system? When it does, it has no tie. A tie is a word that only one system or one person has: the name of an operating system or of a part of it, a command of a terminal, a program that another one can replace, a full path, or an account.',
      'These are no ties: a code word with a slash, for example `/morning`, which starts the recipe on every computer, a common folder such as downloads or pictures, a name that the recipe gives to its own files and folders, a file format, a device that the work is about, the name of a step or of an input field, and a service or an app that the work itself is about.',
      'Answer with one line for each text that has ties: which text, all of its ties, and how the part around them reads without any of them, so that it says what happens and leaves open with what. When no text has a tie, answer only with OK.',
    ].join('\n'), Object.entries(texts).map(([name, text]) => `${name}: ${text}`).join('\n'), signal)
    return isFine(reply) ? undefined : reply
  }

  return { describe, faultOf, tiesOf }
}
