import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { useTheme } from '@proj-airi/ui'
import { converter } from 'culori'
import { defineStore } from 'pinia'
import { watch } from 'vue'

// The settings that this module reads and writes.
defineProfileSetting('theme', 'color-scheme', { syncGroup: 'preferences', mirror: 'vueuse-color-scheme' })
defineProfileSetting('theme', 'hue', { syncGroup: 'preferences', mirror: 'settings/theme/colors/hue' })
defineProfileSetting('theme', 'hue-dynamic', { syncGroup: 'preferences' })

export const DEFAULT_THEME_COLORS_HUE = 220.44

const convert = converter('oklch')
const getHueFrom = (color?: string) => color ? convert(color)?.h : DEFAULT_THEME_COLORS_HUE

export const useSettingsTheme = defineStore('settings-theme', () => {
  const themeColorsHue = useProfileSetting<number>('theme.hue', DEFAULT_THEME_COLORS_HUE)
  const themeColorsHueDynamic = useProfileSetting<boolean>('theme.hue-dynamic', false)
  const themeColorScheme = useProfileSetting<'auto' | 'light' | 'dark'>('theme.color-scheme', 'auto')

  const { themeMode } = useTheme()
  if (themeMode.value !== themeColorScheme.value)
    themeMode.value = themeColorScheme.value
  watch(themeColorScheme, (next) => {
    if (themeMode.value !== next)
      themeMode.value = next
  })
  watch(themeMode, (next) => {
    if (themeColorScheme.value !== next)
      themeColorScheme.value = next
  })

  function setThemeColorsHue(hue = DEFAULT_THEME_COLORS_HUE) {
    themeColorsHue.value = hue
    themeColorsHueDynamic.value = false
  }

  function applyPrimaryColorFrom(color?: string) {
    setThemeColorsHue(getHueFrom(color))
  }

  /**
   * Check if a color is currently selected based on its hue value
   * @param hexColor Hex color code to check
   * @returns True if the color's hue matches the current theme hue
   */
  function isColorSelectedForPrimary(hexColor?: string) {
    // If dynamic coloring is enabled, no preset color is manually selected
    if (themeColorsHueDynamic.value)
      return false

    // Convert hex color to OKLCH
    const h = getHueFrom(hexColor)
    if (!h)
      return false

    // Compare hue values with a small tolerance for floating point comparison
    const hueDifference = Math.abs(h - themeColorsHue.value)
    return hueDifference < 0.01 || hueDifference > 359.99
  }

  function resetState() {
    themeColorsHue.reset()
    themeColorsHueDynamic.reset()
    themeColorScheme.reset()
  }

  return {
    themeColorsHue,
    themeColorsHueDynamic,
    themeColorScheme,
    setThemeColorsHue,
    applyPrimaryColorFrom,
    isColorSelectedForPrimary,
    resetState,
  }
})
