import { isStageCapacitor } from '@proj-airi/stage-shared'
import { useModelScopedSetting } from '@proj-airi/stage-shared/storage'
import { computed, ref } from 'vue'

export const supportedControl = ['x', 'y', 'scale'] as const
type SupportedControl = typeof supportedControl[number]
interface ControlConfig { min: number, max: number, step: number, default: number, buttonText: string }

interface ModelPosition {
  x: number
  y: number
  /** The offset starts at the raised anchor on portrait phones. */
  portraitAnchor?: boolean
}

/** show or hide the control element(slider) on stage */
const viewControlsEnabled = ref(false)
const viewControlMode = ref<SupportedControl>('scale')

const savedPosition = useModelScopedSetting<ModelPosition>('live2d', 'live2d.position', { x: 0, y: 0 })
const usesPortraitAnchor = computed(() => {
  const { x, y, portraitAnchor } = savedPosition.value
  return portraitAnchor === true || (x === 0 && y === 0)
})

// Keep the same anchor through a drag and after the model reloads.
const position = computed({
  get: () => savedPosition.value,
  set: ({ x, y }: ModelPosition) => {
    savedPosition.value = isStageCapacitor() && usesPortraitAnchor.value && (x !== 0 || y !== 0)
      ? { x, y, portraitAnchor: true }
      : { x, y }
  },
})

/** model scaling factor. `1` means no scaling. */
const scale = useModelScopedSetting('live2d', 'live2d.scale', 1)

const formatPercentD1 = (val: number) => `${val.toFixed(1)}%`
const formatToPercent = (val: number) => `${(val * 100).toFixed(0)}%`

export const defaultControlConfig: Record<SupportedControl, ControlConfig> = {
  // TODO: allow user to set preferred default
  x: {
    min: -500,
    max: 500,
    step: 0.1,
    default: 0,
    buttonText: 'X',
  },
  y: {
    min: -500,
    max: 500,
    step: 0.1,
    default: 0,
    buttonText: 'Y',
  },
  scale: {
    min: 0.01,
    max: 3,
    step: 0.01,
    default: 1,
    buttonText: 'Scale',
  },
}

export const formatter: Record<SupportedControl, (val: number) => string> = {
  x: formatPercentD1,
  y: formatPercentD1,
  scale: formatToPercent,
}
const clampMinMax = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max)
export function useL2dViewControl() {
  /**
   * reset the given control to its default value.
   *  @param key the control to reset
   *  @param value optional, will reset the value to its default if not provided
   */
  function set(key: SupportedControl, value?: number) {
    const clamped = value !== undefined ? clampMinMax(value, defaultControlConfig[key].min, defaultControlConfig[key].max) : undefined
    switch (key) {
      case 'x':
        position.value = { ...position.value, x: clamped ?? defaultControlConfig.x.default }
        break
      case 'y':
        position.value = { ...position.value, y: clamped ?? defaultControlConfig.y.default }
        break
      case 'scale':
        scale.value = clamped ?? defaultControlConfig.scale.default
        break
    }
  }

  return {
    usesPortraitAnchor,
    /** Offset from the model anchor, in percent of the canvas size. */
    position,
    /** model scaling in percentages. `1` means no scaling. */
    scale,
    /** reset the given control to its default value. */
    set,
    /** show or hide the control element(slider) on stage */
    viewControlsEnabled,
    viewControlMode,
  }
}
