import process from 'node:process'

import { createHash } from 'node:crypto'
import { chmod, copyFile, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'

import { object, parse, string } from 'valibot'

/**
 * Assembles a standalone service and browser client. Only this package's generated output directory is replaced.
 *
 * Call stack:
 * packageRuntime -> bundled entry points and native executable -> versioned files and checksum manifest
 */
async function packageRuntime() {
  const root = resolve(import.meta.dirname, '../..')
  const output = join(root, 'out/runtime')
  const executable = process.platform === 'win32' ? 'airi-subnext.exe' : 'airi-subnext'
  const metadata = parse(object({ version: string() }), JSON.parse(await readFile(join(root, 'package.json'), 'utf8')))
  // Read every required input before replacing generated output, so an incomplete build retains the previous package.
  await Promise.all([
    readFile(join(root, 'bundle/server/service.mjs')),
    readFile(join(root, 'bundle/client/client.js')),
    readFile(join(root, 'native/target/release', executable)),
  ])
  await rm(output, { recursive: true, force: true })
  await mkdir(output, { recursive: true })
  await cp(join(root, 'bundle/server'), join(output, 'server'), { recursive: true })
  await cp(join(root, 'bundle/client'), join(output, 'client'), { recursive: true })
  await copyFile(join(root, 'native/target/release', executable), join(output, 'server', executable))
  await chmod(join(output, 'server', executable), 0o755)
  await copyFile(join(root, 'README.md'), join(output, 'README.md'))
  await copyFile(join(root, '../stage-ui/third-party/subnext-license.txt'), join(output, 'subnext-license.txt'))
  const files = []
  for (const entry of await readdir(output, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile())
      continue
    const path = join(entry.parentPath, entry.name)
    const bytes = await readFile(path)
    files.push({ file: relative(output, path).split(sep).join('/'), bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })
  }
  files.sort((a, b) => a.file.localeCompare(b.file))
  await writeFile(join(output, 'manifest.json'), `${JSON.stringify({
    version: metadata.version,
    platform: process.platform,
    arch: process.arch,
    subnextRevision: '89d4fc33ac0e25f04bfc054ae3fa06eaaf773ee0',
    files,
  }, null, 2)}\n`)
  console.info('Packaged the standalone Subnext runtime in out/runtime.')
}

void packageRuntime().catch(() => {
  console.error('Runtime packaging failed. Build the native executable and bundled entry points first.')
  process.exitCode = 1
})
