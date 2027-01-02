import type { InferOutput } from 'valibot'

import { description, minLength, pipe, strictObject, string } from 'valibot'

/** One change of code that a model reads and repairs, for example the module of a recipe. */
export const codeEditSchema = strictObject({
  find: pipe(string(), minLength(1), description('Text that occurs exactly once in the code now, with its spaces and line breaks.')),
  replace: pipe(string(), description('The text that takes its place.')),
})

export type CodeEdit = InferOutput<typeof codeEditSchema>

/**
 * Applies edits to code in order. `field` is the name of the parameter that holds them, for the problem that the model
 * reads when an edit does not apply.
 *
 * @example
 * editCode('play(file, 50)', [{ find: '50', replace: 'volume' }], 'edits')
 * // => { code: 'play(file, volume)' }
 */
export function editCode(code: string, edits: readonly CodeEdit[], field: string): { code: string } | { problem: string } {
  let next = code
  for (const [index, { find, replace }] of edits.entries()) {
    const count = next.split(find).length - 1
    if (count !== 1)
      return { problem: `edit ${index + 1} of ${field} does not apply: its find occurs ${count} times in the code. Give text that occurs once, as the code has it now.` }
    next = next.replace(find, () => replace)
  }
  return { code: next }
}
