/** The nearest ancestor that scrolls its content down, or `undefined` when only the window does. */
export function scrollParentOf(element: HTMLElement | null) {
  for (let node = element?.parentElement; node; node = node.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(node).overflowY))
      return node
  }
  return undefined
}
