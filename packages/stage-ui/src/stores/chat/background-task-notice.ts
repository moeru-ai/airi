/** The model reads the first line as the outcome. The report of the task follows it, and {@link readBackgroundTaskNotice} reads it back. */
export function backgroundTaskNoticeText(name: string, ok: boolean, report: string) {
  return `${ok ? `The background task "${name}" finished.` : `The background task "${name}" could not finish.`}\n${report.trim()}`
}

/** Reads a text that {@link backgroundTaskNoticeText} wrote. Another text reads as `undefined`. */
export function readBackgroundTaskNotice(name: string, text: string): { ok: boolean, report: string } | undefined {
  const [head = '', ...report] = text.split('\n')
  for (const ok of [true, false]) {
    if (`${head}\n` === backgroundTaskNoticeText(name, ok, ''))
      return { ok, report: report.join('\n') }
  }
  return undefined
}
