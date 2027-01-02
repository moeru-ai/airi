import { describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'

import { useVoicePreviewSelection } from './use-voice-preview-selection'

const catalog = [{ id: 'lady' }, { id: 'scholar' }, { id: 'anchor' }]

function setup(saved: string | undefined, listed = catalog) {
  const voices = ref(listed)
  const savedVoice = ref(saved)
  // The settings page saves each pick and passes the saved value back.
  const onPick = vi.fn((voice: string) => {
    savedVoice.value = voice
  })
  const scope = effectScope()
  const selection = scope.run(() => useVoicePreviewSelection({ voices, savedVoice, onPick }))!
  return { voices, savedVoice, onPick, selection, stop: () => scope.stop() }
}

describe('useVoicePreviewSelection', () => {
  it('keeps a saved voice that the catalog lists', () => {
    const { onPick, selection, stop } = setup('scholar')

    expect(selection.selectedVoice.value).toBe('scholar')
    expect(selection.fieldValue.value).toBe('scholar')
    expect(selection.isFallback.value).toBe(false)
    expect(onPick).not.toHaveBeenCalled()
    stop()
  })

  it('previews the first voice when the saved one is gone, and reports only a user pick', async () => {
    const { savedVoice, onPick, selection, stop } = setup('deleted')

    expect(selection.selectedVoice.value).toBe('lady')
    expect(selection.isFallback.value).toBe(true)
    await nextTick()
    expect(savedVoice.value).toBe('deleted')
    expect(onPick).not.toHaveBeenCalled()

    selection.pickVoice('scholar')
    await nextTick()

    expect(onPick).toHaveBeenCalledExactlyOnceWith('scholar')
    expect(selection.fieldValue.value).toBe('scholar')
    stop()
  })

  // ROOT CAUSE:
  //
  // The combobox reports no update when the picked entry equals its value. The
  // preview fallback was that value, so the voice on screen could not be saved.
  it.each(['', 'deleted'])('leaves the field empty for a fallback, so the same voice can be saved (saved: "%s")', async (saved) => {
    const { savedVoice, selection, stop } = setup(saved)

    expect(selection.selectedVoice.value).toBe('lady')
    expect(selection.fieldValue.value).toBe('')

    selection.pickVoice('lady')
    await nextTick()

    expect(savedVoice.value).toBe('lady')
    expect(selection.fieldValue.value).toBe('lady')
    expect(selection.isFallback.value).toBe(false)
    stop()
  })

  // ROOT CAUSE:
  //
  // A follower window can receive the catalog before the saved voice. The
  // fallback was reported as a pick, and the page saved it over the user's voice.
  it('restores a saved voice that arrives after the catalog', async () => {
    const { voices, savedVoice, onPick, selection, stop } = setup('', [])

    voices.value = catalog
    await nextTick()
    expect(selection.selectedVoice.value).toBe('lady')

    savedVoice.value = 'anchor'
    await nextTick()

    expect(selection.fieldValue.value).toBe('anchor')
    expect(onPick).not.toHaveBeenCalled()
    stop()
  })

  it('keeps the selection local when the caller binds no voice', async () => {
    const { onPick, selection, stop } = setup(undefined)

    expect(selection.fieldValue.value).toBe('lady')
    expect(selection.isFallback.value).toBe(false)

    selection.pickVoice('scholar')
    await nextTick()

    expect(selection.fieldValue.value).toBe('scholar')
    expect(onPick).not.toHaveBeenCalled()
    stop()
  })
})
