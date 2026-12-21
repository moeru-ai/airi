/**
 * Scrolls a sideways row just far enough to show one of its items in full. An item in view moves nothing.
 *
 * `scrollIntoView` also scrolls the page around the row, so a page that opens would jump to the row.
 */
export function scrollRowTo(row: HTMLElement, item: HTMLElement, behavior: ScrollBehavior) {
  // The place of the item in the scrolled content of the row.
  const start = item.getBoundingClientRect().left - row.getBoundingClientRect().left + row.scrollLeft
  const end = start + item.offsetWidth
  let left = row.scrollLeft
  if (start < row.scrollLeft)
    left = start
  else if (end > row.scrollLeft + row.clientWidth)
    left = end - row.clientWidth
  row.scrollTo({ left, behavior })
}
