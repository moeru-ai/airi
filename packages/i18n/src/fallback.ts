/** The locale that has every key. Every other locale falls back to it. */
const sourceLocale = 'en'

/**
 * Creates the vue-i18n options for the fallback to English.
 *
 * A locale leaves out a key when its translation equals the English text, so its fallback to English is the design
 * and stays quiet. Only a key that English lacks goes to `report`, because then no locale has it. vue-i18n gives no
 * warning of its own while `missing` is set.
 */
export function createFallbackOptions(report: (message: string) => void) {
  // vue-i18n calls `missing` on each render, so one missing key can otherwise fill the console.
  const reported = new Set<string>()

  return {
    fallbackLocale: sourceLocale,
    fallbackWarn: false,
    missing: (locale: string, key: string): void => {
      if (locale !== sourceLocale || reported.has(key))
        return
      reported.add(key)
      report(`[i18n] English has no message for '${key}'. Add it to the English locale files.`)
    },
  }
}
