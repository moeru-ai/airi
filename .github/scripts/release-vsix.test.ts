import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { env, execPath, platform } from 'node:process'
import { promisify } from 'node:util'

import { expect, it } from 'vitest'

const execute = promisify(execFile)

// https://github.com/moeru-ai/airi/actions/runs/51536127105
// ROOT CAUSE:
// The stores rejected a catalog range. The publisher read output but ignored the exit code.
// Stage only runtime metadata and propagate each failed command.
it.skipIf(platform === 'win32')('stops after a failed VSCE upload and keeps the workspace manifest intact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vsix-test-'))
  const project = join(root, 'integrations', 'vscode', 'extension')
  const source = new URL('../../integrations/vscode/vscode-airi/', import.meta.url)
  try {
    await mkdir(join(project, 'dist'), { recursive: true })
    await mkdir(join(project, 'res'))
    await writeFile(join(root, 'LICENSE'), 'Test license')
    await writeFile(join(project, 'dist', 'extension.cjs'), '')
    for (const file of ['.vscodeignore', 'README.md', 'package.json', 'scripts'])
      await cp(new URL(file, source), join(project, file), { recursive: true })

    const manifest = join(project, 'package.json')
    const original = await readFile(manifest, 'utf8')
    await writeFile(join(root, 'pnpx'), `#!/bin/sh
set -eu
echo "$1 $2" >> "$CALLS"
if [ "$2" = package ]; then
  cp package.json "$STAGED"
  exit 0
fi
exit 27
`, { mode: 0o755 })
    const calls = join(root, 'calls')
    const staged = join(root, 'staged.json')
    const result = execute(execPath, ['--import', 'tsx', join(project, 'scripts', 'publish.ts')], {
      env: {
        PATH: [root, env.PATH].join(delimiter),
        CALLS: calls,
        STAGED: staged,
        VSCE_TOKEN: 'fixture',
        OVSX_TOKEN: 'fixture',
      },
    })
    await expect(result).rejects.toThrow()
    expect(await readFile(calls, 'utf8')).toBe('@vscode/vsce package\n@vscode/vsce publish\n')
    const metadata = JSON.parse(await readFile(staged, 'utf8'))
    expect(metadata.name).toBe('airi-vscode')
    expect(metadata.devDependencies).toBeUndefined()
    expect(await readFile(manifest, 'utf8')).toBe(original)
  }
  finally {
    await rm(root, { recursive: true, force: true })
  }
})
