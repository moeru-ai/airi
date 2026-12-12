/** Items placed into columns, as {@link arrangeColumns} returns them. */
export interface ColumnArrangement<T> {
  /** The number of columns. */
  count: number
  /** The items of each column. The column with the first item comes first, and each column keeps the order of the items. */
  columns: T[][]
}

/**
 * Places whole items into columns, so that the tallest column is as low as it can be.
 *
 * Use when:
 * - A page shows groups of different heights side by side, for example the settings search results or the tool cards.
 *
 * Expects:
 * - `items` in their order. The first item is the best one.
 * - `fits` is the most columns that the width holds. Each count from one to `fits` is tried, with at most one column per item.
 * - `heightOf` gives the height of an item in a column of `count` columns, together with the gap below it. An item whose
 *   height does not change with the column width can leave out the count.
 *
 * Returns:
 * - For each count, the items go tallest first, each into the shortest column. The lowest tallest column wins, then the
 *   smaller height difference between the columns, then the fewer columns.
 */
export function arrangeColumns<T>(items: readonly T[], fits: number, heightOf: (item: T, count: number) => number): ColumnArrangement<T> {
  const arrange = (count: number) => {
    const entries = items.map((item, index) => ({ item, index, height: heightOf(item, count) }))
    const tallestFirst = entries.toSorted((left, right) => right.height - left.height || left.index - right.index)
    const columns = Array.from({ length: count }, () => ({ height: 0, entries: [] as typeof entries }))
    for (const entry of tallestFirst) {
      const shortest = columns.reduce((lowest, column) => column.height < lowest.height ? column : lowest)
      shortest.entries.push(entry)
      shortest.height += entry.height
    }
    const heights = columns.map(column => column.height)
    return { count, columns, tallest: Math.max(...heights), spread: Math.max(...heights) - Math.min(...heights) }
  }
  const counts = Array.from({ length: Math.max(1, Math.min(fits, items.length)) }, (_, index) => index + 1)
  const best = counts.map(arrange).reduce((best, next) =>
    next.tallest < best.tallest || (next.tallest === best.tallest && next.spread < best.spread) ? next : best)
  const firstIndex = (column: { entries: Array<{ index: number }> }) => Math.min(...column.entries.map(entry => entry.index))
  return {
    count: best.count,
    columns: best.columns
      .toSorted((left, right) => firstIndex(left) - firstIndex(right))
      .map(column => column.entries.toSorted((left, right) => left.index - right.index).map(entry => entry.item)),
  }
}
