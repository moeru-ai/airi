import type { MaybeRefOrGetter } from 'vue'

import { isStageCapacitor, isStageWeb } from '@proj-airi/stage-shared'
import { breakpointsTailwind, useBreakpoints } from '@vueuse/core'
import { computed, toValue } from 'vue'

const breakpoints = useBreakpoints(breakpointsTailwind)
const narrowWeb = breakpoints.smallerOrEqual('md')

/** Fit the model to twice the canvas size and center it horizontally. */
export function useFitModel(
  canvasDim: MaybeRefOrGetter<{ width: number, height: number }>,
  modelDim: MaybeRefOrGetter<{ width: number, height: number }>,
  usesPortraitAnchor: MaybeRefOrGetter<boolean>,
) {
  const normalizedParam = computed(() => {
    const canvas = toValue(canvasDim)
    const model = toValue(modelDim)

    const portraitPhone = canvas.width < breakpointsTailwind.md && canvas.height > canvas.width
    const raised = isStageWeb()
      ? narrowWeb.value
      : isStageCapacitor() && portraitPhone && toValue(usesPortraitAnchor)

    const heightScale = (canvas.height / model.height * 2)
    const widthScale = (canvas.width / model.width * 2)
    let minScale = Math.min(heightScale, widthScale)

    if (Number.isNaN(minScale) || minScale <= 0) {
      minScale = 1e-6
    }
    return {
      scale: minScale,
      x: canvas.width / 2,
      y: canvas.height * (raised ? 0.75 : 1),
    }
  })

  return normalizedParam
}
