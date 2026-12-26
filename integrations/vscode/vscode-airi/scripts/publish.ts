import { execFileSync } from 'node:child_process'
import { copyFile, cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { argv, env } from 'node:process'

import { readPackageJSONForVSCode } from './shared'

/**
 * Both stores receive the same VSIX. Keep the workspace manifest intact during packaging.
 *
 * Call stack:
 *   publish -> readPackageJSONForVSCode -> vsce package -> vsce publish, ovsx publish
 */
async function publish() {
  const { json, isPreview } = await readPackageJSONForVSCode('airi-vscode')
  // tsdown bundles the dependencies. The stores cannot parse pnpm catalog ranges in devDependencies.
  delete json.devDependencies
  delete json.scripts
  if (isPreview)
    json.preview = true
  else
    delete json.preview

  const root = join(import.meta.dirname, '..')
  const directory = await mkdtemp(join(tmpdir(), 'airi-vsix-'))
  try {
    for (const file of ['dist', 'res', 'README.md', '.vscodeignore'])
      await cp(join(root, file), join(directory, file), { recursive: true, filter: file => !file.endsWith('.vsix') })
    await copyFile(join(root, '..', '..', '..', 'LICENSE'), join(directory, 'LICENSE'))
    await writeFile(join(directory, 'package.json'), JSON.stringify(json, null, 2))

    const { VSCE_TOKEN, OVSX_TOKEN, ...environment } = env
    const output = join(root, 'dist', 'airi.vsix')
    const args = ['@vscode/vsce', 'package', '--no-dependencies', '--out', output]
    if (isPreview)
      args.push('--pre-release')
    execFileSync('pnpx', args, { cwd: directory, stdio: 'inherit', env: environment })
    if (argv.includes('--package-only'))
      return

    if (!VSCE_TOKEN || !OVSX_TOKEN)
      throw new Error('Both marketplace tokens are required.')

    const publishArgs = ['publish', '--skip-duplicate', '--packagePath', output]
    execFileSync('pnpx', ['@vscode/vsce', ...publishArgs], {
      cwd: directory,
      stdio: 'inherit',
      env: { ...environment, VSCE_PAT: VSCE_TOKEN },
    })
    execFileSync('pnpx', ['ovsx', ...publishArgs], {
      cwd: directory,
      stdio: 'inherit',
      env: { ...environment, OVSX_PAT: OVSX_TOKEN },
    })
  }
  finally {
    await rm(directory, { recursive: true, force: true })
  }
}

await publish()
