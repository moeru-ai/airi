export const all = {
  'en': 'English',
  'es': 'Español',
  'fr': 'Français',
  'ja': '日本語',
  'ko': '한국어',
  'ru': 'Русский',
  'th': 'ไทย',
  'vi': 'Tiếng Việt',
  'zh-Hans': '简体中文',
  'zh-Hant': '繁體中文',
}

export const localeRemap: Record<string, string> = {
  'zh-CN': 'zh-Hans',
  'zh-TW': 'zh-Hant',
  'zh-HK': 'zh-Hant',
  'zh-Hant': 'zh-Hant',
  'zh-Hans': 'zh-Hans',
  'en': 'en',
  'en-US': 'en',
  'en-GB': 'en',
  'en-AU': 'en',
  'es': 'es',
  'es-ES': 'es',
  'es-MX': 'es',
  'es-AR': 'es',
  'fr': 'fr',
  'fr-FR': 'fr',
  'ja': 'ja',
  'ja-JP': 'ja',
  'ko': 'ko',
  'ko-KR': 'ko',
  'ru': 'ru',
  'ru-RU': 'ru',
  'th': 'th',
  'th-TH': 'th',
  'vi': 'vi',
  'vi-VN': 'vi',
}

export function resolveSupportedLocale(
  locale: string | null | undefined,
  supportedLocales: readonly string[],
  fallbackLocale = 'en',
): string {
  const normalizedLocale = localeRemap[locale ?? fallbackLocale] ?? locale ?? fallbackLocale

  return supportedLocales.includes(normalizedLocale)
    ? normalizedLocale
    : fallbackLocale
}

export { createFallbackOptions } from './fallback'
export { serializeStartupFallbackLocales } from './startup-fallback'

/**
 * Routes, providers and tools supply message keys at runtime. Keep their keys in
 * fields such as titleKey so the locale scanner can read each declaration.
 * Providers without a translation use the same value for the key and the display text.
 * Skip that lookup so a provider name cannot match an unrelated message.
 */
export function translateMetadata<Args extends unknown[]>(
  translate: NoInfer<(key: string, ...args: Args) => string>,
  key: string,
  ...args: Args
): string {
  const [fallback] = args
  if (typeof fallback === 'string' && fallback === key)
    return fallback

  return translate(key, ...args)
}

/** A tool label can use the English text when the current locale has no translation. */
export function hasMetadataTranslation(exists: (key: string, locale?: string) => boolean, key: string): boolean {
  return exists(key) || exists(key, 'en')
}
