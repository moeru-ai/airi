import process from 'node:process'

import { readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { parse as parseYaml } from 'yaml'

const REPOSITORY = 'moeru-ai/airi'
const SCRIPT_DIRECTORY = dirname(fileURLToPath(import.meta.url))
const MANIFEST_PATH = resolve(SCRIPT_DIRECTORY, '../../bucket/airi.json')
const LATEST_YML_NAME = 'latest-x64.yml'
const WINDOWS_INSTALLER_SUFFIX = 'windows-x64-setup.exe'
const AUTOUPDATE_HASH_REGEX = 'sha512:\\s$base64'

export interface GitHubAsset {
  name: string
  browser_download_url: string
  url: string
  digest?: string
}

export interface GitHubRelease {
  tag_name: string
  draft: boolean
  prerelease: boolean
  html_url: string
  assets: GitHubAsset[]
}

export interface LatestYml {
  sha2?: string
  sha512?: string
}

export interface ScoopManifest {
  version: string
  architecture: Record<string, Record<string, unknown>>
  autoupdate?: Record<string, unknown>
  [key: string]: unknown
}

export interface ManifestUpdate {
  manifest: ScoopManifest
  changed: boolean
  version: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0)
    throw new Error(`${label} is missing.`)
  return value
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
  const value: unknown = parseYaml(text)
  if (!isRecord(value))
    throw new Error(`${LATEST_YML_NAME} is not an object.`)
  return {
    sha2: typeof value.sha2 === 'string' ? value.sha2 : undefined,
    sha512: typeof value.sha512 === 'string' ? value.sha512 : undefined,
  }
}

function parseAsset(value: unknown): GitHubAsset {
  if (!isRecord(value))
    throw new Error('A release asset is not an object.')
  return {
    name: requireString(value.name, 'Release asset name'),
    browser_download_url: requireString(value.browser_download_url, 'Release asset download URL'),
    url: requireString(value.url, 'Release asset API URL'),
    digest: typeof value.digest === 'string' ? value.digest : undefined,
  }
}

export function parseRelease(value: unknown): GitHubRelease {
  if (!isRecord(value))
    throw new Error('The GitHub release is not an object.')
  if (!Array.isArray(value.assets))
    throw new Error('The GitHub release has no assets.')
  return {
    tag_name: requireString(value.tag_name, 'Release tag'),
    draft: value.draft === true,
    prerelease: value.prerelease === true,
    html_url: typeof value.html_url === 'string' ? value.html_url : '',
    assets: value.assets.map(parseAsset),
  }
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
  const currentX64 = manifest.architecture['64bit']
  if (!isRecord(currentX64))
    throw new Error('The manifest has no architecture.64bit object.')

  const autoupdate = isRecord(manifest.autoupdate) ? manifest.autoupdate : {}
  const autoupdateArchitecture = isRecord(autoupdate.architecture) ? autoupdate.architecture : {}
  const autoupdateX64 = isRecord(autoupdateArchitecture['64bit']) ? autoupdateArchitecture['64bit'] : {}
  const autoupdateHash = isRecord(autoupdate.hash) ? autoupdate.hash : {}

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
  const value: unknown = JSON.parse(await readFile(MANIFEST_PATH, 'utf8'))
  if (!isRecord(value) || typeof value.version !== 'string' || !isRecord(value.architecture))
    throw new Error('bucket/airi.json is not a Scoop manifest.')
  return {
    ...value,
    version: value.version,
    architecture: value.architecture as Record<string, Record<string, unknown>>,
    autoupdate: isRecord(value.autoupdate) ? value.autoupdate : undefined,
  }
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
    console.error(`update-scoop-manifest: ${errorMessage(error)}`)
    process.exitCode = 1
  })
}