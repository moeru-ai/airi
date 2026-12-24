import { readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { argv } from 'node:process'
import { pathToFileURL } from 'node:url'

import { parse, stringify } from 'yaml'

interface Feed {
  version: string
  files: { url: string, sha512: string }[]
}

/** Keep AppImage as the default download and preserve each package hash for electron-updater. */
export function mergeLinuxFeeds(primary: Feed, archLinux: Feed) {
  if (!primary.version || primary.version !== archLinux.version)
    throw new Error('The Linux package versions differ.')

  const files = [...primary.files, ...archLinux.files]
  const formats = ['.AppImage', '.deb', '.rpm', '.pacman']
  for (const format of formats) {
    const matches = files.filter(file => file.url.endsWith(format))
    if (matches.length !== 1 || !matches[0].sha512)
      throw new Error(`Expected one Linux package with a hash for ${format}.`)
  }
  return { ...primary, files }
}

/**
 * Call stack:
 *   release-tamagotchi.yml -> main -> {@link mergeLinuxFeeds}
 */
async function main() {
  const [, , primary, archLinux] = argv
  if (argv.length !== 4 || basename(primary) !== basename(archLinux))
    throw new Error('Expected one feed per group for the same Linux architecture.')

  const merged = mergeLinuxFeeds(parse(await readFile(primary, 'utf8')), parse(await readFile(archLinux, 'utf8')))
  await writeFile(join('dist', basename(primary)), stringify(merged))
}

if (argv[1] && import.meta.url === pathToFileURL(argv[1]).href)
  await main()
