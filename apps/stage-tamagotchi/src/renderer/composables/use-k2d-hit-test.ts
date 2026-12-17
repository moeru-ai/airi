import type { WidgetStage } from '@proj-airi/stage-ui/components/scenes'

import { computed, onScopeDispose, shallowRef, watch } from 'vue'

type FrameProbe = NonNullable<InstanceType<typeof WidgetStage>['$props']['k2dFrameProbe']>
type Source = Parameters<FrameProbe>[0]

const maxSampleAgeMs = 100

interface Sample {
  x: number
  y: number
  exact: boolean
  nearby: boolean
  atMs: number
}

/** Keep native input until the current frame confirms a transparent pixel. */
export function useK2DHitTest(
  activeCanvas: () => Pick<HTMLCanvasElement, 'width' | 'height'> | undefined,
  cursor: () => { x: number, y: number },
  fade: () => boolean,
) {
  const result = shallowRef<Sample>()
  const canvas = computed(activeCanvas)
  let source: Source | undefined
  let pending: symbol | undefined
  let width = 0
  let height = 0
  let generation = 0
  let lastFrameMs = 0

  function invalidate() {
    generation++
    result.value = undefined
  }

  function reset() {
    invalidate()
    source = undefined
    pending = undefined
  }

  watch([canvas, fade], reset, { flush: 'sync' })
  onScopeDispose(reset)

  async function probe(player: Source, nowMs: number, pressed: boolean) {
    const element = canvas.value
    if (!element)
      return
    if (source !== player || element.width !== width || element.height !== height) {
      reset()
      source = player
      width = element.width
      height = element.height
    }
    lastFrameMs = nowMs
    if (pressed) {
      invalidate()
      return
    }

    const last = result.value
    if (last && nowMs - last.atMs > maxSampleAgeMs)
      result.value = undefined
    if (pending)
      return
    const { x, y } = cursor()
    // Refresh a stationary cursor as the character moves.
    if (last && last.x === x && last.y === y && nowMs - last.atMs < 1000 / 30 - 0.1)
      return

    const request = Symbol('alpha read')
    pending = request
    const version = generation
    try {
      const hit = await player.sampleAlpha({ x, y }, fade() ? 25 : 0)
      if (version !== generation)
        return
      const current = cursor()
      if (!hit || current.x !== x || current.y !== y || lastFrameMs - nowMs > maxSampleAgeMs
        || element.width !== width || element.height !== height) {
        result.value = undefined
        return
      }
      result.value = { ...hit, x, y, atMs: nowMs }
    }
    catch {
      if (version === generation)
        invalidate()
    }
    finally {
      if (pending === request)
        pending = undefined
    }
  }

  const current = computed(() => {
    const hit = result.value
    if (!hit)
      return
    const point = cursor()
    if (hit.x === point.x && hit.y === point.y)
      return hit
  })

  return {
    probe,
    transparentForPointer: computed(() => current.value?.exact === false),
    transparentForFade: computed(() => !current.value?.nearby),
  }
}
