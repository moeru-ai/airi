import { createHash } from 'node:crypto'

import { expect, it } from 'vitest'

import { resolveSaved } from './index'

function saved(path: string, text: string) {
  return { path, text, revision: createHash('sha256').update(text).digest('hex') }
}

// https://github.com/moeru-ai/airi/pull/3813#discussion_r4959499308
// ROOT CAUSE:
// TypeScript checks the first extension group for a path without a suffix. With allowJs, that group includes JS and JSX.
it.each([
  ['js', 'resolved'],
  ['jsx', 'resolved'],
  ['cjs', 'partial'],
  ['mjs', 'partial'],
])('checks an extensionless path against the listed .%s file', (extension, status) => {
  const source = saved('use.js', '/// <reference path="./extra" />\nconst known = 1\nknown')
  const extra = saved(`extra.${extension}`, 'const other = 2')
  const position = { line: 2, character: 0 }
  const missing = resolveSaved([source], source, position, {})
  const listed = resolveSaved([extra, source], source, position, {})
  expect(missing.status).toBe('partial')
  expect(listed.status).toBe(status)
  expect(listed.candidates).toMatchObject([{ filePath: 'use.js' }])
  expect(listed.indexRevision).not.toBe(missing.indexRevision)
})
