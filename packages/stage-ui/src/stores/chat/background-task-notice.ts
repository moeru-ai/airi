/** The model reads the first line as the outcome. The report of the task follows it, and {@link readBackgroundTaskNotice} reads it back. */
export function backgroundTaskNoticeText(name: string, ok: boolean, report: string) {
  return `${ok ? `The background task "${name}" finished.` : `The background task "${name}" could not finish.`}\n${report.trim()}`
}

/** The outcome and the report of a background task notice, or `undefined` for a text that this module did not write. */
export function readBackgroundTaskNotice(name: string, text: string): { ok: boolean, report: string } | undefined {
  const [head = '', ...report] = text.split('\n')
  for (const ok of [true, false]) {
    if (`${head}\n` === backgroundTaskNoticeText(name, ok, ''))
      return { ok, report: report.join('\n') }
  }
  return undefined
}
