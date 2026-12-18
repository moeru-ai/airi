import type { Ref } from 'vue'

import type { BackgroundProvider } from '../components/Backgrounds'
import type { BackgroundItem } from '../stores/background'

import { withRetry } from '@moeru/std'
import { colorFromElement, patchThemeSamplingHtml2CanvasClone } from '@proj-airi/stage-ui/libs'
import { useSettings } from '@proj-airi/stage-ui/stores/settings'
import { useTheme } from '@proj-airi/ui'
import { useDocumentVisibility, useIntervalFn } from '@vueuse/core'
import { formatHex, formatHex8, parse, toGamut } from 'culori'
import { storeToRefs } from 'pinia'
import { nextTick, watch } from 'vue'

import { BackgroundKind } from '../stores/background'

/** Maps a color into sRGB with the CSS Color 4 gamut mapping, so a wide-gamut color keeps its hue. */
const toSrgb = toGamut('rgb', 'oklch')

/**
 * Reads a CSS property of the first element that matches `colorFromClass`, waiting up to ten seconds for it to mount.
 * Returns `undefined` when the page never mounts the element, for example a layout without the top widgets.
 */
export function themeColorFromPropertyOf(colorFromClass: string, property: string): () => Promise<string | undefined> {
  return async () => {
    const fetchUntilWidgetMounted = withRetry(() => {
      const widgets = document.querySelector(colorFromClass) as HTMLDivElement | undefined
      if (!widgets)
        throw new Error('Widgets element not found')

      return widgets
    }, { retry: 10, retryDelay: 1000 })

    const widgets = await fetchUntilWidgetMounted().catch(() => undefined)
    return widgets ? window.getComputedStyle(widgets).getPropertyValue(property) : undefined
  }
}

export function themeColorFromValue(value: string | { light: string, dark: string }): () => Promise<string> {
  return async () => {
    if (typeof value === 'string') {
      return value
    }
    else {
      const { isDark: dark } = useTheme()
      return dark.value ? value.dark : value.light
    }
  }
}

export function useThemeColor(colorFrom: () => string | undefined | Promise<string | undefined>) {
  async function updateThemeColor() {
    if (!('document' in globalThis) || globalThis.document == null)
      return
    if (!('window' in globalThis) || globalThis.window == null)
      return

    const value = await colorFrom()
    const color = value ? parse(value) : undefined
    if (!color)
      return

    // The meta tag takes hex. Keep the alpha channel only for a translucent color.
    const srgb = toSrgb(color)
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', (srgb.alpha ?? 1) < 1 ? formatHex8(srgb) : formatHex(srgb))
  }

  return {
    updateThemeColor,
  }
}

export function useBackgroundThemeColor({
  backgroundSurface,
  selectedOption,
  sampledColor,
}: {
  backgroundSurface: Ref<InstanceType<typeof BackgroundProvider> | undefined | null>
  selectedOption: Ref<BackgroundItem | undefined>
  sampledColor: Ref<string>
}) {
  const visibility = useDocumentVisibility()
  const { themeColorsHueDynamic } = storeToRefs(useSettings())

  let samplingToken = 0

  const { isDark } = useTheme()
  const waveThemeColor = themeColorFromPropertyOf('.widgets.top-widgets .colored-area', 'background-color')

  const { updateThemeColor } = useThemeColor(() => {
    if (selectedOption.value?.kind === BackgroundKind.Wave) {
      return waveThemeColor()
    }

    if (selectedOption.value?.kind === BackgroundKind.Transparent) {
      return isDark.value ? 'rgb(18 18 18 / 0)' : 'rgb(255 255 255 / 0)'
    }

    return sampledColor.value
  })

  // Keep theme-color reasonably fresh for animated wave backgrounds without doing per-frame work.
  const { pause, resume } = useIntervalFn(() => {
    if (visibility.value !== 'visible')
      return
    if (selectedOption.value?.kind === BackgroundKind.Wave && themeColorsHueDynamic.value)
      void updateThemeColor()
  }, 250, { immediate: false })

  watch([() => selectedOption.value?.kind, () => themeColorsHueDynamic.value], ([kind, dynamic]) => {
    if (kind === BackgroundKind.Wave && dynamic) {
      void updateThemeColor()
      resume()
    }
    else {
      pause()
    }
  }, { immediate: true })

  async function waitForBackgroundReady() {
    await nextTick()
    const image = backgroundSurface.value?.surfaceEl?.querySelector('img')
    if (image && !image.complete) {
      await new Promise<void>((resolve, reject) => {
        image.addEventListener('load', () => resolve(), { once: true })
        image.addEventListener('error', () => reject(new Error('Background image failed to load')), { once: true })
      })
    }
  }

  // Exposed for optional manual triggers; also used within syncBackgroundTheme.
  async function sampleBackgroundColor() {
    const token = ++samplingToken
    const optionId = selectedOption.value?.id
    if (selectedOption.value?.kind === BackgroundKind.Wave) {
      await updateThemeColor()
      return
    }

    if (selectedOption.value?.kind === BackgroundKind.Transparent) {
      sampledColor.value = 'transparent'
      await updateThemeColor()
      return
    }

    const el = backgroundSurface.value?.surfaceEl
    if (!el)
      return

    await waitForBackgroundReady()

    const result = await colorFromElement(el, {
      mode: 'html2canvas',
      html2canvas: {
        region: {
          x: 0,
          y: 0,
          width: el.offsetWidth,
          height: Math.min(140, el.offsetHeight),
        },
        sampleHeight: 20,
        sampleStride: 10,
        scale: 0.5,
        backgroundColor: null,
        allowTaint: true,
        useCORS: true,
        onclone: patchThemeSamplingHtml2CanvasClone,
      },
    })

    const color = result.html2canvas?.average
    if (token !== samplingToken)
      return
    if (optionId && selectedOption.value?.id !== optionId)
      return

    if (color) {
      sampledColor.value = color
    }
  }

  async function syncBackgroundTheme() {
    if (selectedOption.value?.kind === BackgroundKind.Wave) {
      await updateThemeColor()
    }
    else if (sampledColor.value) {
      await updateThemeColor()
    }
    else {
      await sampleBackgroundColor()
    }
  }

  watch([selectedOption], () => {
    syncBackgroundTheme()
  }, { immediate: true })

  watch(sampledColor, () => {
    syncBackgroundTheme()
  })

  watch(() => backgroundSurface.value?.surfaceEl, (el) => {
    if (el)
      syncBackgroundTheme()
  })

  watch(isDark, () => {
    syncBackgroundTheme()
  })

  return {
    sampledColor,
    sampleBackgroundColor,
    syncBackgroundTheme,
  }
}
