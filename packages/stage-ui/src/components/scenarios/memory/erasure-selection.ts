import type { MemoryErasureItem, MemoryErasurePreview, MemoryRange } from '../../../types/memory'

import { isEqual } from 'es-toolkit'

interface Selection {
  selected: Set<string>
  ranges: Map<string, MemoryRange>
}

/** Keep choices only for identical passages while the owner adds or removes a memory in the same review. */
export function reviewSelection(preview?: MemoryErasurePreview, previous?: MemoryErasurePreview, choices?: Selection): Selection {
  const selected = new Set(preview?.selectedMemoryIds)
  const ranges = new Map<string, MemoryRange>()
  if (!preview || !previous || preview.id !== previous.id || !choices)
    return { selected, ranges }

  const before = new Map([...previous.targets, ...previous.candidates].map(item => [item.key, item]))
  for (const item of preview.candidates) {
    if (item.kind !== 'memory' && choices.selected.has(item.key) && isEqual(before.get(item.key), item))
      selected.add(item.key)
  }
  for (const item of [...preview.targets, ...preview.candidates]) {
    const range = choices.ranges.get(item.key)
    if (range && item.manual && isEqual(before.get(item.key), item))
      ranges.set(item.key, range)
  }
  return { selected, ranges }
}

/** Textareas expose LF only. The stored message and erasure offsets use the original line endings. */
export function selectedRange(item: MemoryErasureItem, startOffset: number, endOffset: number) {
  function originalOffset(offset: number) {
    let index = 0
    for (let i = 0; i < offset; i++)
      index += item.text.startsWith('\r\n', index) ? 2 : 1
    return index
  }

  const start = originalOffset(startOffset)
  const end = originalOffset(endOffset)
  const text = item.text.slice(start, end)
  if (!text.trim() || /[\uD800-\uDFFF]/u.test(text))
    return
  if (!item.allowWhole && text.trim() === item.text.trim())
    return
  return { start, end }
}
