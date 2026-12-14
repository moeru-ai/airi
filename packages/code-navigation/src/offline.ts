import type { Buffer } from 'node:buffer'

import process from 'node:process'

import { createHash } from 'node:crypto'
import { lstat, mkdtemp, open, realpath, rmdir, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

import { Witness } from './disk'

const ruleId = 'saved/final-newline'
const copyName = 'saved.txt'

export function notComputed(reason: string) {
  return { provider: 'alint-0.6.0', status: 'not_computed', reason }
}

function digest(bytes: Buffer | string) {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Runs one built-in rule against a private copy of the already approved bytes. */
export async function offlineEvidence(project: string, scratch: string, filePath: string, revision: string, bytes: Buffer, text: string) {
  if (process.platform === 'win32' || !isAbsolute(scratch) || digest(bytes) !== revision)
    return notComputed('private_copy_unavailable')
  const folder = resolve(scratch)
  const rel = relative(project, folder)
  if (!rel || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)))
    return notComputed('private_copy_unavailable')

  let copyDir: string | undefined
  let identity: Witness | undefined
  let createdFile = false
  let output: ReturnType<typeof notComputed> | {
    provider: string
    status: 'findings' | 'no_finding'
    filePath: string
    revision: string
    coverage: string
    tokens: number
    findings: { ruleId: string, severity: 'warn', range: { start: { line: number, character: number }, end: { line: number, character: number } } }[]
  } = notComputed('diagnostic_unavailable')
  try {
    const parent = await Witness.take(folder, true)
    const owner = BigInt(process.getuid?.() ?? -1)
    const parentAttributes = await lstat(folder, { bigint: true })
    await parent.check()
    if ((parentAttributes.mode & 0o077n) !== 0n || parentAttributes.uid !== owner)
      return notComputed('private_copy_unavailable')

    copyDir = await mkdtemp(join(folder, 'airi-code-'))
    identity = await Witness.take(copyDir, true)
    const attributes = await lstat(copyDir, { bigint: true })
    if (dirname(copyDir) !== folder || await realpath(copyDir) !== copyDir
      || (attributes.mode & 0o077n) !== 0n || attributes.uid !== owner) {
      throw new Error('The diagnostic copy is not private.')
    }

    const copy = join(copyDir, copyName)
    await parent.check()
    await identity.check()
    const handle = await open(copy, 'wx', 0o600)
    createdFile = true
    try {
      await handle.writeFile(bytes)
    }
    finally {
      await handle.close()
    }

    const info = await import('@alint-js/core/package.json', { with: { type: 'json' } })
    if (info.default.version !== '0.6.0')
      throw new Error('This rule needs the pinned alint release.')
    const { defineConfig, runAlint } = await import('@alint-js/core')
    let checked = 0
    const lines = text.split(/\r\n|[\r\n\u2028\u2029]/)
    const end = { line: lines.length - 1, character: lines.at(-1)?.length ?? 0 }
    const needsNewline = text.length > 0 && !text.endsWith('\n')
    const config = defineConfig([{
      files: [copyName],
      language: 'plaintext',
      plugins: {
        saved: {
          rules: {
            'final-newline': {
              cache: false,
              create(ctx) {
                return {
                  async onTargetFile(target) {
                    if (target.file.contentHash !== revision || digest((await ctx.src.readFile(target.file)).text) !== revision)
                      throw new Error('The diagnostic target differs from the approved bytes.')
                    checked++
                    if (needsNewline) {
                      const point = { line: end.line + 1, column: end.character }
                      ctx.report({ message: 'End the saved file with a newline.', loc: { start: point, end: point } })
                    }
                  },
                }
              },
            },
          },
        },
      },
      rules: { [ruleId]: 'warn' },
    }])
    const result = await runAlint({
      cwd: copyDir,
      files: [copyName],
      config,
      projectTargets: false,
      runner: { cache: false, stats: false, ruleConcurrency: 1 },
      setupConfig: { version: 1, providers: [] },
    })
    if (checked !== 1 || result.execution.planned !== 1 || result.execution.completed !== 1
      || result.execution.failed !== 0 || result.usage.totalTokens !== 0
      || result.diagnostics.length !== Number(needsNewline) || result.diagnostics.some(item => item.ruleId !== ruleId)) {
      throw new Error('The fixed rule did not complete as expected.')
    }
    const saved = await Witness.take(copy, false)
    if (digest(await saved.bytes(1_048_576)) !== revision)
      throw new Error('The diagnostic copy changed.')
    output = {
      provider: 'alint-0.6.0',
      status: needsNewline ? 'findings' : 'no_finding',
      filePath,
      revision,
      coverage: ruleId,
      tokens: 0,
      findings: needsNewline ? [{ ruleId, severity: 'warn', range: { start: end, end } }] : [],
    }
  }
  catch {
    output = notComputed('diagnostic_unavailable')
  }
  finally {
    if (copyDir && identity) {
      try {
        await identity.check()
        if (createdFile)
          await unlink(join(copyDir, copyName))
        await rmdir(copyDir)
      }
      catch {
        output = notComputed('private_copy_cleanup_failed')
      }
    }
  }
  return output
}
