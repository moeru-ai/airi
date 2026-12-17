interface StartupFallbackMessages {
  stage?: { startup?: { failed?: string, retry?: string, migrating?: string } }
  settings?: { dialogs?: { onboarding?: { retry?: string } } }
}

/** Serializes the labels of the inline splash that runs before Vue: the start error and the data update notice. */
export function serializeStartupFallbackLocales(locales: Record<string, StartupFallbackMessages>, localeRemap: Record<string, string>): string {
  const english = locales.en?.stage?.startup
  if (!english?.failed || !english.retry || !english.migrating)
    throw new Error('English startup labels are required')

  const labels = Object.fromEntries(Object.entries(locales).map(([locale, messages]) => [locale, {
    failed: messages.stage?.startup?.failed ?? english.failed,
    retry: messages.stage?.startup?.retry ?? messages.settings?.dialogs?.onboarding?.retry ?? english.retry,
    migrating: messages.stage?.startup?.migrating ?? english.migrating,
  }]))

  return JSON.stringify({ labels, localeRemap }).replaceAll('<', '\\u003c')
}
