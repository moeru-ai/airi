import process from 'node:process'

import { readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { errorMessageFrom } from '@moeru/std'
import * as v from 'valibot'
import { parse as parseYaml } from 'yaml'

const REPOSITORY = 'moeru-ai/airi'
const SCRIPT_DIRECTORY = dirname(fileURLToPath(import.meta.url))
const MANIFEST_PATH = resolve(SCRIPT_DIRECTORY, '../../bucket/airi.json')
const LATEST_YML_NAME = 'latest-x64.yml'
const WINDOWS_INSTALLER_SUFFIX = 'windows-x64-setup.exe'
const AUTOUPDATE_HASH_REGEX = 'sha512:\\s$base64'

export const GitHubAssetSchema = v.object({
  name: v.string(),
  browser_download_url: v.string(),
  url: v.string(),
  digest: v.optional(v.string()),
})

export type GitHubAsset = v.InferOutput<typeof GitHubAssetSchema>

export const GitHubReleaseSchema = v.object({
  tag_name: v.string(),
  draft: v.boolean(),
  prerelease: v.boolean(),
  html_url: v.string(),
  assets: v.array(GitHubAssetSchema),
})

export type GitHubRelease = v.InferOutput<typeof GitHubReleaseSchema>

export const LatestYmlSchema = v.object({
  sha2: v.optional(v.string()),
  sha512: v.optional(v.string()),
})

export type LatestYml = v.InferOutput<typeof LatestYmlSchema>

export const ScoopAutoupdateSchema = v.looseObject({
  architecture: v.optional(v.record(v.string(), v.record(v.string(), v.unknown()))),
  hash: v.optional(v.looseObject({
    url: v.optional(v.string()),
    regex: v.optional(v.string()),
  })),
})

export const ScoopManifestSchema = v.looseObject({
  version: v.string(),
  architecture: v.record(v.string(), v.record(v.string(), v.unknown())),
  autoupdate: v.optional(ScoopAutoupdateSchema),
})

export type ScoopManifest = v.InferOutput<typeof ScoopManifestSchema>

export interface ManifestUpdate {
  manifest: ScoopManifest
  changed: boolean
  version: string
}

function sha256FromDigest(digest: string | undefined): string | undefined {
  if (digest === undefined)
    return undefined
  const match = digest.match(/^sha256:([a-f0-9]{64})$/i)
  return match?.[1].toLowerCase()
}

function normalizeSha256(value: string | undefined, label: string): string | undefined {
  if (value === undefined)
    return undefined
  const hash = value.toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(hash))
    throw new Error(`${label} is not a SHA256 hash.`)
  return hash
}

export function parseLatestYml(text: string): LatestYml {
  return v.parse(LatestYmlSchema, parseYaml(text))
}

export function parseRelease(value: unknown): GitHubRelease {
  return v.parse(GitHubReleaseSchema, value)
}

export function parseManifest(value: unknown): ScoopManifest {
  const manifest = v.parse(ScoopManifestSchema, value)
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return manifest

  const entries = new Map(Object.entries(manifest))
  const ordered: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    if (!entries.has(key))
      continue
    ordered[key] = entries.get(key)
    entries.delete(key)
  }
  for (const [key, entry] of entries)
    ordered[key] = entry

  return ordered as ScoopManifest
}

export function selectReleaseAssets(release: GitHubRelease): { version: string, installer: GitHubAsset, latestYml: GitHubAsset } {
  const version = release.tag_name.replace(/^v/, '')
  if (version.length === 0)
    throw new Error('The release tag has no version.')
  const installerName = `AIRI-${version}-${WINDOWS_INSTALLER_SUFFIX}`
  const installer = release.assets.find(asset => asset.name === installerName)
  const latestYml = release.assets.find(asset => asset.name === LATEST_YML_NAME)
  if (!installer)
    throw new Error(`Release ${release.tag_name} does not contain ${installerName}.`)
  if (!latestYml)
    throw new Error(`Release ${release.tag_name} does not contain ${LATEST_YML_NAME}.`)
  return { version, installer, latestYml }
}

export function buildManifestUpdate(
  manifest: ScoopManifest,
  release: GitHubRelease,
  latestYml: LatestYml,
): ManifestUpdate {
  const { version, installer } = selectReleaseAssets(release)
  const digest = sha256FromDigest(installer.digest)
  const sha2 = normalizeSha256(latestYml.sha2, `${LATEST_YML_NAME} sha2`)
  if (digest !== undefined && sha2 !== undefined && digest !== sha2)
    throw new Error('The installer digest and latest-x64.yml sha2 differ.')
  const hash = digest ?? sha2
  if (hash === undefined)
    throw new Error('Neither the installer digest nor latest-x64.yml sha2 has a SHA256 hash.')
  if (latestYml.sha512 === undefined)
    throw new Error(`${LATEST_YML_NAME} has no sha512 for the autoupdate hash.`)

  const installerUrl = `${installer.browser_download_url}#/dl.7z`
  const autoupdateUrl = `${installer.browser_download_url.replaceAll(version, '$version')}#/dl.7z`
  if (!Object.hasOwn(manifest.architecture, '64bit'))
    throw new Error('The manifest has no architecture.64bit object.')
  const currentX64 = manifest.architecture['64bit']

  const autoupdate: NonNullable<ScoopManifest['autoupdate']> = manifest.autoupdate ?? {}
  const autoupdateArchitecture = autoupdate.architecture ?? {}
  const autoupdateX64 = autoupdateArchitecture['64bit'] ?? {}
  const autoupdateHash = autoupdate.hash ?? {}

  const updated: ScoopManifest = {
    ...manifest,
    version,
    architecture: {
      ...manifest.architecture,
      '64bit': {
        ...currentX64,
        url: installerUrl,
        hash,
      },
    },
    autoupdate: {
      ...autoupdate,
      architecture: {
        ...autoupdateArchitecture,
        '64bit': {
          ...autoupdateX64,
          url: autoupdateUrl,
        },
      },
      hash: {
        ...autoupdateHash,
        url: '$baseurl/latest-x64.yml',
        regex: typeof autoupdateHash.regex === 'string' ? autoupdateHash.regex : AUTOUPDATE_HASH_REGEX,
      },
    },
  }

  return {
    manifest: updated,
    changed: JSON.stringify(updated) !== JSON.stringify(manifest),
    version,
  }
}

export function formatManifest(manifest: ScoopManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`
}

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