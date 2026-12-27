/**
 * Formats a ratio as a whole percentage.
 *
 * @example
 * formatPercent(0.406)
 * // => '41%'
 */
export function formatPercent(ratio: number) {
  return `${Math.round(ratio * 100)}%`
}
