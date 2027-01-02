import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Default cap on inspected version tags so version bumps stay fast while covering active release branches. */
const DEFAULT_MAX_TAGS = 20

export type GitRunner = (args: string[]) => Promise<string>

export interface FindTagBuildNumbersOptions {
  /** Repository-relative path to the file that holds the mobile build number. */
  filePath: string
  /** Pattern whose first capture group extracts the integer build number. */
  pattern: RegExp
  /** Maximum number of newest `v*` tags to inspect. @default 20 */
  maxTags?: number
  /** Custom git command runner, mainly for tests. */
  runGit?: GitRunner
}

async function defaultRunGit(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { encoding: 'utf8' })
  return stdout
}

/**
 * Parses a positive integer mobile build number from a matched string.
 *
 * Throws when the value is not a positive safe integer so malformed version
 * files stop a release instead of writing an invalid store build number.
 */
export function parsePositiveBuildNumber(raw: string, label: string): number {
  if (!/^\d+$/.test(raw))
    throw new TypeError(`${label} is invalid: ${raw}`)

  const parsed = Number.parseInt(raw, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 1)
    throw new TypeError(`${label} is invalid: ${raw}`)

  return parsed
}

/**
 * Returns the next store build number above both the current checkout and any
 * existing release tags.
 *
 * A patch released from a separate maintenance branch (for example `release/v0.15`)
 * can advance the store build number ahead of `main`. Taking the maximum across
 * tags prevents duplicate build numbers on Google Play and App Store Connect.
 */
export function resolveNextBuildNumber(currentBuildNumber: number, tagBuildNumbers: readonly number[]): number {
  if (!Number.isSafeInteger(currentBuildNumber) || currentBuildNumber < 1)
    throw new TypeError(`Current build number is invalid: ${currentBuildNumber}`)

  let highest = currentBuildNumber
  for (const candidate of tagBuildNumbers) {
    if (Number.isSafeInteger(candidate) && candidate > highest)
      highest = candidate
  }

  return highest + 1
}

/**
 * Reads mobile build numbers from recent `v*` git tags so version bumps stay
 * ahead of releases cut from other branches.
 */
export async function findTagBuildNumbers(options: FindTagBuildNumbersOptions): Promise<number[]> {
  const runGit = options.runGit ?? defaultRunGit
  const maxTags = options.maxTags ?? DEFAULT_MAX_TAGS

  let rawTags: string
  try {
    rawTags = await runGit(['tag', '-l', 'v*', '--sort=-v:refname'])
  }
  catch {
    // Safe fallback: when git metadata is unavailable (for example an archive export),
    // the caller still bumps from the current working tree value.
    return []
  }

  const tags = rawTags
    .split(/\r?\n/)
    .map(tag => tag.trim())
    .filter(Boolean)
    .slice(0, maxTags)

  const found: number[] = []
  for (const tag of tags) {
    let content: string
    try {
      content = await runGit(['show', `${tag}:${options.filePath}`])
    }
    catch {
      // Safe skip: older tags predate the mobile app files.
      continue
    }

    const match = content.match(options.pattern)
    if (!match?.[1])
      continue

    const parsed = Number.parseInt(match[1], 10)
    if (Number.isSafeInteger(parsed) && parsed >= 1)
      found.push(parsed)
  }

  return found
}
