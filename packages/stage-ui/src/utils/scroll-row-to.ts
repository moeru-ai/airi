/**
 * Scrolls a sideways row just far enough to show one of its items in full. An item in view moves nothing.
 *
 * `scrollIntoView` also scrolls the page around the row, so a page that opens would jump to the row.
 *
 * @param row The row that scrolls.
 * @param item The item to show.
 * @param behavior Whether the row jumps or slides.
 * @param inset The room in pixels between the item and the edges, for example the length of an edge fade. At the end of
 * the content, the room is smaller.
 */
export function scrollRowTo(row: HTMLElement, item: HTMLElement, behavior: ScrollBehavior, inset = 0) {
  // The place of the item in the scrolled content of the row.
  const itemStart = item.getBoundingClientRect().left - row.getBoundingClientRect().left + row.scrollLeft
  const start = itemStart - inset
  const end = itemStart + item.offsetWidth + inset
  let left = row.scrollLeft
  if (start < row.scrollLeft)
    left = start
  else if (end > row.scrollLeft + row.clientWidth)
    left = end - row.clientWidth
  row.scrollTo({ left, behavior })
}
