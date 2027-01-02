import type { MaybeRefOrGetter } from 'vue'

import { computed, ref, toValue, watch } from 'vue'

export interface VoicePreviewSelectionOptions {
  /** Voices the provider catalog lists now. */
  voices: MaybeRefOrGetter<ReadonlyArray<{ id: string }>>
  /** Selection the caller owns and saves. `undefined` keeps the selection local. */
  savedVoice: MaybeRefOrGetter<string | undefined>
  /** Receives a user pick when the caller owns the selection. */
  onPick: (voice: string) => void
}

/**
 * Holds the voice that a speech preview uses, apart from the voice the caller saved.
 *
 * Only `pickVoice` reports to the caller. A catalog fallback stays local.
 */
export function useVoicePreviewSelection(options: VoicePreviewSelectionOptions) {
  const selectedVoice = ref(toValue(options.savedVoice) ?? '')

  // The catalog decides which entries exist. A selection the catalog no longer
  // offers falls back to the first entry, so a deleted voice cannot leave the
  // preview on an ID the API rejects. A listed selection is kept, which is what
  // makes a saved voice survive a reopen.
  watch(
    () => toValue(options.voices),
    (voices) => {
      if (voices.length === 0)
        return
      if (selectedVoice.value && voices.some(voice => voice.id === selectedVoice.value))
        return
      selectedVoice.value = voices[0]?.id || ''
    },
    { immediate: true },
  )

  // A bound selection is the caller's state. The caller's value restores the
  // preview, and only a user pick goes back. The catalog fallback above stays
  // local: a follower window can receive the catalog before the saved voice, and
  // the page then saves the first entry over the saved voice.
  watch(() => toValue(options.savedVoice), (value) => {
    if (value !== undefined && value !== selectedVoice.value)
      selectedVoice.value = value
  })

  // The combobox does not report a pick that equals its own value. A bound
  // fallback is therefore shown as the placeholder and not as the selection, so
  // the user can pick that same entry and save it.
  const isFallback = computed(() => {
    const saved = toValue(options.savedVoice)
    return saved !== undefined && selectedVoice.value !== saved
  })

  /** Value for the voice field. Empty while the preview shows a fallback. */
  const fieldValue = computed(() => isFallback.value ? '' : selectedVoice.value)

  function pickVoice(voice = '') {
    selectedVoice.value = voice
    if (toValue(options.savedVoice) !== undefined)
      options.onPick(voice)
  }

  return { selectedVoice, isFallback, fieldValue, pickVoice }
}
