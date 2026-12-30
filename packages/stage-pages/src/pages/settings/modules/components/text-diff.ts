import { diffArrays, diffWords } from 'diff'

/** A run of text inside a line. */
interface DiffMark { kind: 'same' | 'added' | 'removed', text: string }

export type DiffRow
  /** A line that only one side has, or that both have. `marks` are the words that changed, for a line with a counterpart. */
  = | { kind: 'same' | 'added' | 'removed', text: string, marks?: DiffMark[] }
  /** A line of prose with its old and new words in one sentence. */
    | { kind: 'changed', marks: DiffMark[] }

/** Rows that show, or a run of unchanged rows that waits behind a button. */
export interface DiffBlock { hidden: boolean, rows: DiffRow[] }

/** The unchanged lines that stay on each side of a change, so a reader knows where it is. */
const CONTEXT = 2
const words = new Intl.Segmenter(undefined, { granularity: 'word' })

const SINGLE_HAN = /^\p{Script=Han}$/u

function marksOf(before: string, after: string): DiffMark[] {
  const marks: DiffMark[] = diffWords(before, after, { intlSegmenter: words }).map(part => ({ kind: part.added ? 'added' : part.removed ? 'removed' : 'same', text: part.value }))
  // A single character says little on its own, and a struck 一 reads as a line. The next word goes with it: 一小时 becomes 半小时.
  marks.forEach((mark, index) => {
    const [added, rest] = [marks[index + 1], marks[index + 2]]
    if (mark.kind !== 'removed' || added?.kind !== 'added' || rest?.kind !== 'same' || !SINGLE_HAN.test(mark.text))
      return
    const next = [...words.segment(rest.text)][0]
    if (!next?.isWordLike)
      return
    mark.text += next.segment
    added.text += next.segment
    rest.text = rest.text.slice(next.segment.length)
  })
  return marks.filter(mark => mark.text)
}

/** Whether two lines are one line that changed: more than half of the shorter one stays. */
function isRewrite(before: string, after: string, marks: DiffMark[]) {
  const same = marks.filter(mark => mark.kind === 'same').reduce((sum, mark) => sum + mark.text.length, 0)
  return same * 2 > Math.min(before.length, after.length)
}

/**
 * How far below the last match the old line of a changed line can be. A search through all of them compares each pair of
 * lines, which takes seconds when a change rewrites a long text.
 */
const MATCH_REACH = 4

/** The rows of one run of changed lines. Prose puts a changed line in one row, and code keeps the old and the new line apart. */
function rowsOfRun(removed: string[], added: string[], code: boolean): DiffRow[] {
  const pairs = new Map<number, { index: number, marks: DiffMark[] }>()
  let next = 0
  added.forEach((line, addedIndex) => {
    for (let index = next; index < Math.min(removed.length, next + MATCH_REACH); index++) {
      const marks = marksOf(removed[index]!, line)
      if (!isRewrite(removed[index]!, line, marks))
        continue
      pairs.set(addedIndex, { index, marks })
      next = index + 1
      return
    }
  })
  if (code) {
    const byRemoved = new Map([...pairs.values()].map(pair => [pair.index, pair.marks]))
    return [
      ...removed.map((text, index): DiffRow => ({ kind: 'removed', text, marks: byRemoved.get(index)?.filter(mark => mark.kind !== 'added') })),
      ...added.map((text, index): DiffRow => ({ kind: 'added', text, marks: pairs.get(index)?.marks.filter(mark => mark.kind !== 'removed') })),
    ]
  }
  const rows: DiffRow[] = []
  let shown = 0
  added.forEach((text, index) => {
    const pair = pairs.get(index)
    // The old lines before the next rewritten line come first, so the old text reads before the new one.
    const until = pair?.index ?? [...pairs].find(([other]) => other > index)?.[1].index ?? removed.length
    removed.slice(shown, until).forEach(line => rows.push({ kind: 'removed', text: line }))
    rows.push(pair ? { kind: 'changed', marks: pair.marks } : { kind: 'added', text })
    shown = pair ? pair.index + 1 : until
  })
  removed.slice(shown).forEach(line => rows.push({ kind: 'removed', text: line }))
  return rows
}

/**
 * The lines of two texts, with the changes marked. Without `before`, the text shows as it is.
 *
 * Prose shows a changed line once, with its old and new words. With `code`, the old line and the new line show apart.
 */
export function diffBlocksOf(before: string | undefined, after: string, code = false): DiffBlock[] {
  const rows: DiffRow[] = []
  const linesOf = (text: string) => text ? text.split('\n') : []
  const parts = diffArrays(linesOf(before ?? after), linesOf(after))
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!
    if (!part.added && !part.removed) {
      rows.push(...part.value.map((text): DiffRow => ({ kind: 'same', text })))
      continue
    }
    const run = [part, parts[index + 1]].filter(item => item && (item.added || item.removed))
    rows.push(...rowsOfRun(run.flatMap(item => item!.removed ? item!.value : []), run.flatMap(item => item!.added ? item!.value : []), code))
    index += run.length - 1
  }

  const near = (index: number) => rows.slice(Math.max(0, index - CONTEXT), index + CONTEXT + 1).some(row => row.kind !== 'same')
  // A blank line beside the hidden lines gives no context, so it hides with them.
  const isBlank = (row: DiffRow) => row.kind === 'same' && !row.text.trim()
  const hides = (index: number) => index < 0 || index >= rows.length || (rows[index]!.kind === 'same' && !near(index))
  const hiddenAt = rows.map((row, index) => hides(index) || (isBlank(row) && (hides(index - 1) || hides(index + 1))))
  const blocks: DiffBlock[] = []
  rows.forEach((row, index) => {
    const hidden = before !== undefined && hiddenAt[index]!
    const last = blocks.at(-1)
    if (last?.hidden === hidden)
      last.rows.push(row)
    else
      blocks.push({ hidden, rows: [row] })
  })
  // The button that shows one line takes the room of that line.
  return blocks.map(block => block.rows.length > 1 ? block : { ...block, hidden: false })
}
