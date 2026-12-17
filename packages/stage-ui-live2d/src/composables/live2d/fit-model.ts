import type { MaybeRefOrGetter } from 'vue'

import { isStageCapacitor, isStageWeb } from '@proj-airi/stage-shared'
import { breakpointsTailwind, useBreakpoints } from '@vueuse/core'
import { computed, toValue } from 'vue'

const breakpoints = useBreakpoints(breakpointsTailwind)
// Match Stage Pocket and Stage Web's strict `< md` (`< 768px`) mobile overlay breakpoint.
const isNarrowViewport = breakpoints.smaller('md')

function resolveStartingOffsetY(narrowViewport: boolean) {
  // Stage Web and Stage Pocket overlay the mobile chat over the lower stage on narrow viewports.
  // Anchor at 3/4 of the canvas height there so the head stays above the chat messages.
  if (isStageWeb() || isStageCapacitor())
    return narrowViewport ? 0.75 : 1
  return 1 // upper half
}

/**
 * Normalizes the model so that user `scale == 1` means twice the viewport height,
 * the model is centered horizontally when `position.x == 0`,
 * and `position.y == 0` shows the upper half of the body
 * (or 3/4 of the body on narrow Stage Web and Stage Pocket viewports).
 */
export function useFitModel(
  canvasDim: MaybeRefOrGetter<{ width: number, height: number }>,
  modelDim: MaybeRefOrGetter<{ width: number, height: number }>,
) {
  const normalizedParam = computed(() => {
    const canvas = toValue(canvasDim)
    const model = toValue(modelDim)

    const heightScale = (canvas.height / model.height * 2)
    const widthScale = (canvas.width / model.width * 2)
    let minScale = Math.min(heightScale, widthScale)

    if (Number.isNaN(minScale) || minScale <= 0) {
      minScale = 1e-6
    }
    return {
      scale: minScale,
      x: canvas.width / 2,
      y: canvas.height * resolveStartingOffsetY(isNarrowViewport.value),
    }
  })

  return normalizedParam
}
