import type { Ref } from 'vue'

import { useTimeout } from '@vueuse/core'
import { computed, watch } from 'vue'

export const defaultLive2DMaxFps = 60

/** Only the ticker limit changes. The user's stored ceiling stays the same. */
export function useLive2DFrameRate(limit: Readonly<Ref<number>>, active: Readonly<Ref<boolean>>) {
  const interaction = useTimeout(1500, { controls: true, immediate: false })
  const longIdle = useTimeout(60_000, { controls: true, immediate: false })

  function noteActivity() {
    if (limit.value === 0 || active.value)
      return

    interaction.start()
    longIdle.start()
  }

  watch([limit, active], noteActivity, { immediate: true })

  const maxFps = computed(() => {
    if (limit.value === 0 || active.value || interaction.isPending.value)
      return limit.value

    return Math.min(limit.value, longIdle.ready.value ? 15 : 30)
  })

  return { maxFps, noteActivity }
}
