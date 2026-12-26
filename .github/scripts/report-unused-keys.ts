import process from 'node:process'

import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

import { isPair, LineCounter, parseDocument, visit } from 'yaml'

/** The place of a key in the English locale. */
interface KeyPlace {
  file: string
  line: number
}

/** A key that a change adds to English and that no code uses. */
interface UnusedKey extends KeyPlace {
  key: string
}

/** The fields of an x18n diagnostic that the report reads. */
interface Diagnostic {
  code: string
  key?: string
}

/** Reads each key of the English locale. The path of a YAML file gives the first segments of its keys. */
async function readKeys(root: string): Promise<Map<string, KeyPlace>> {
  const keys = new Map<string, KeyPlace>()
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.yaml'))
      continue
    const file = join(entry.parentPath, entry.name)
    const namespace = relative(root, file).slice(0, -'.yaml'.length).split(sep)
    const lineCounter = new LineCounter()
    visit(parseDocument(await readFile(file, 'utf8'), { lineCounter }), {
      Scalar(role, node, ancestors) {
        if (role === 'key')
          return
        const names = ancestors.filter(ancestor => isPair(ancestor)).map(pair => String(pair.key))
        keys.set([...namespace, ...names].join('.'), { file, line: lineCounter.linePos(node.range?.[0] ?? 0).line })
      },
    })
  }
  return keys
}

/**
 * Finds the keys that a change adds to English and that no code uses.
 *
 * `root` and `baseRoot` are the directories of the English locale after and before the change. `diagnostics` is the
 * x18n report of the code after the change.
 */
async function newUnusedKeys(options: { root: string, baseRoot: string, diagnostics: readonly Diagnostic[] }): Promise<UnusedKey[]> {
  const base = await readKeys(options.baseRoot)
  const keys = await readKeys(options.root)
  const unused = new Set(options.diagnostics.filter(diagnostic => diagnostic.code === 'unused-key').map(diagnostic => diagnostic.key))
  return [...keys].filter(([key]) => unused.has(key) && !base.has(key)).map(([key, place]) => ({ key, ...place }))
}

/**
 * Command line entry of the report. It prints each key as a GitHub Actions warning, so it never fails a check.
 *
 * Call stack:
 *
 * main
 *   -> {@link newUnusedKeys}
 *     -> readKeys (base and change)
 *
 * Usage: `node .github/scripts/report-unused-keys.ts --root <en> --base <en of the base> --diagnostics <x18n JSON report>`
 */
async function main(): Promise<void> {
  const argument = (name: string) => {
    const index = process.argv.indexOf(name)
    const value = index === -1 ? undefined : process.argv[index + 1]
    if (!value)
      throw new Error(`${name} is missing.`)
    return value
  }
  const { diagnostics } = JSON.parse(await readFile(argument('--diagnostics'), 'utf8')) as { diagnostics: Diagnostic[] }
  for (const { key, file, line } of await newUnusedKeys({ root: argument('--root'), baseRoot: argument('--base'), diagnostics })) {
    // GitHub Actions reads annotation commands from standard output.
    process.stdout.write(`::warning file=${file},line=${line},title=New unused i18n key::x18n finds no code that uses "${key}". Make sure that the code uses this key, not a similar key in another file.\n`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error)
    process.exitCode = 1
  })
}
