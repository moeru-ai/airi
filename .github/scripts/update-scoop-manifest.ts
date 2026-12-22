import process from 'node:process'

import { readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { errorMessageFrom } from '@moeru/std'

import type { GitHubAsset, GitHubRelease, LatestYml, ScoopManifest } from './scoop-manifest'
import { buildManifestUpdate, formatManifest, parseLatestYml, parseManifest, parseRelease, selectReleaseAssets } from './scoop-manifest'

const REPOSITORY = 'moeru-ai/airi'
const SCRIPT_DIRECTORY = dirname(fileURLToPath(import.meta.url))
const MANIFEST_PATH = resolve(SCRIPT_DIRECTORY, '../../bucket/airi.json')

async function githubFetch(url: string, token: string | undefined, accept = 'application/vnd.github+json'): Promise<Response> {
  const headers: Record<string, string> = {
    Accept: accept,
    'User-Agent': 'airi-scoop-manifest',
  }
  if (token !== undefined)
    headers.Authorization = `Bearer ${token}`
  const response = await fetch(url, { headers })
  if (!response.ok)
    throw new Error(`GitHub request failed with ${response.status}: ${url}`)
  return response
}

async function fetchLatestRelease(token: string | undefined): Promise<GitHubRelease> {
  const response = await githubFetch(`https://api.github.com/repos/${REPOSITORY}/releases/latest`, token)
  return parseRelease(await response.json())
}

async function fetchLatestYml(asset: GitHubAsset, token: string | undefined): Promise<LatestYml> {
  const response = await githubFetch(asset.url, token, 'application/octet-stream')
  return parseLatestYml(await response.text())
}

async function readManifest(): Promise<ScoopManifest> {
  return parseManifest(JSON.parse(await readFile(MANIFEST_PATH, 'utf8')))
}

/**
 * Updates the Scoop manifest from the latest stable AIRI release.
 *
 * Call stack:
 *
 * main
 *   -> fetchLatestRelease
 *     -> githubFetch
 *     -> {@link parseRelease}
 *   -> {@link selectReleaseAssets}
 *   -> fetchLatestYml
 *     -> githubFetch
 *     -> {@link parseLatestYml}
 *   -> readManifest
 *     -> {@link parseManifest}
 *   -> {@link buildManifestUpdate}
 *     -> {@link selectReleaseAssets}
 *   -> {@link formatManifest}
 *
 * Usage: `pnpm exec tsx .github/scripts/update-scoop-manifest.ts [--dry-run]`
 */
async function main(): Promise<void> {
  const token = process.env.GITHUB_TOKEN?.trim() || undefined
  const dryRun = process.argv.includes('--dry-run')
  const release = await fetchLatestRelease(token)
  if (release.draft || release.prerelease)
    throw new Error(`The latest release ${release.tag_name} is not stable.`)

  const assets = selectReleaseAssets(release)
  const latestYml = await fetchLatestYml(assets.latestYml, token)
  const manifest = await readManifest()
  const update = buildManifestUpdate(manifest, release, latestYml)

  console.log(`Latest stable release: ${release.tag_name}${release.html_url ? ` (${release.html_url})` : ''}`)
  if (!update.changed) {
    console.log('Scoop manifest is up to date.')
    return
  }
  if (dryRun) {
    console.log(`Would update bucket/airi.json to ${update.manifest.version}.`)
    return
  }

  await writeFile(MANIFEST_PATH, formatManifest(update.manifest), 'utf8')
  console.log(`Updated bucket/airi.json to ${update.manifest.version}.`)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`update-scoop-manifest: ${errorMessageFrom(error) ?? 'Unknown error'}`)
    process.exitCode = 1
  })
}
