import { describe, expect, it } from 'vitest'

import { exportFileSizeLimitBytes, ExportFileTooLargeError, openExportFile } from './chat-migration-file'

describe('openExportFile', () => {
  it('keeps the original file name for single JSON and JSONL files', async () => {
    const jsonl = new File(['{"is_user":true,"mes":"hi"}\n'], 'aria.jsonl', { type: 'application/json' })
    const opened = await openExportFile(jsonl)

    expect(opened.paths).toEqual(['aria.jsonl'])
    expect(await opened.readText('aria.jsonl')).toBe('{"is_user":true,"mes":"hi"}\n')
  })

  it('rejects files larger than the size limit', async () => {
    const oversized = { name: 'huge.zip', size: exportFileSizeLimitBytes + 1 } as File

    await expect(openExportFile(oversized)).rejects.toBeInstanceOf(ExportFileTooLargeError)
  })
})
