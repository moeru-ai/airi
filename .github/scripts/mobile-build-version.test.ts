import { describe, expect, it, vi } from 'vitest'

import {
  findTagBuildNumbers,
  parsePositiveBuildNumber,
  resolveNextBuildNumber,
} from './mobile-build-version'

describe('parsePositiveBuildNumber', () => {
  it('parses valid positive integer strings', () => {
    expect(parsePositiveBuildNumber('34', 'Android AIRI_VERSION_CODE')).toBe(34)
  })

  it.each(['0', '-1', 'abc', '12.5', ''])('rejects invalid build number %s', (value) => {
    expect(() => parsePositiveBuildNumber(value, 'Android AIRI_VERSION_CODE')).toThrow(TypeError)
  })
})

describe('resolveNextBuildNumber', () => {
  it('increments the current checkout build number when no tag is higher', () => {
    expect(resolveNextBuildNumber(34, [31, 32, 33])).toBe(35)
  })

  it('skips build numbers already claimed on another release branch tag', () => {
    expect(resolveNextBuildNumber(32, [33, 32, 31])).toBe(34)
  })

  it('ignores non-positive tag values', () => {
    expect(resolveNextBuildNumber(10, [0, -5, Number.NaN])).toBe(11)
  })

  it('rejects a non-positive current build number', () => {
    expect(() => resolveNextBuildNumber(0, [10])).toThrow(TypeError)
  })
})

describe('findTagBuildNumbers', () => {
  it('reads build numbers from recent tags and skips older tags missing the file', async () => {
    const runGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'tag')
        return 'v0.16.0\nv0.15.5\nv0.15.4\nv0.1.0\n'

      if (args[1] === 'v0.16.0:apps/stage-pocket/android/app-version.properties')
        return 'AIRI_VERSION_NAME=0.16.0\nAIRI_VERSION_CODE=34\n'

      if (args[1] === 'v0.15.5:apps/stage-pocket/android/app-version.properties')
        return 'AIRI_VERSION_NAME=0.15.5\nAIRI_VERSION_CODE=33\n'

      if (args[1] === 'v0.15.4:apps/stage-pocket/android/app-version.properties')
        return 'AIRI_VERSION_NAME=0.15.4\nAIRI_VERSION_CODE=32\n'

      throw new Error('path not found in tree')
    })

    const numbers = await findTagBuildNumbers({
      filePath: 'apps/stage-pocket/android/app-version.properties',
      pattern: /^AIRI_VERSION_CODE=(\d+)$/m,
      runGit,
    })

    expect(numbers).toEqual([34, 33, 32])
  })

  it('caps the number of tags inspected', async () => {
    const runGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'tag')
        return 'v0.16.0\nv0.15.5\nv0.15.4\n'

      return 'CURRENT_PROJECT_VERSION = 38;\n'
    })

    const numbers = await findTagBuildNumbers({
      filePath: 'apps/stage-pocket/ios/App/App.xcodeproj/project.pbxproj',
      pattern: /CURRENT_PROJECT_VERSION = (\d+);/,
      maxTags: 2,
      runGit,
    })

    expect(numbers).toEqual([38, 38])
    expect(runGit).toHaveBeenCalledTimes(3)
  })

  it('returns an empty list when listing git tags fails', async () => {
    const runGit = vi.fn(async () => {
      throw new Error('not a git repository')
    })

    const numbers = await findTagBuildNumbers({
      filePath: 'apps/stage-pocket/android/app-version.properties',
      pattern: /^AIRI_VERSION_CODE=(\d+)$/m,
      runGit,
    })

    expect(numbers).toEqual([])
  })
})
