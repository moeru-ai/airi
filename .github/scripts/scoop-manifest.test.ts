import type { GitHubRelease, LatestYml, ScoopManifest } from './scoop-manifest'

import { describe, expect, it } from 'vitest'

import { buildManifestUpdate, parseLatestYml, parseManifest, parseRelease, selectReleaseAssets } from './scoop-manifest'

const SHA256 = 'b9a035db12d2469774cb0e8d4cad6f916cce47e0731981a260a84a0812750714'
const OLD_SHA256 = '42a3b620322bcc30d6a5af7920e9bec734d4835d7dc7183321dacc5948c8dde6'
const INSTALLER_URL = 'https://github.com/moeru-ai/airi/releases/download/v0.15.4/AIRI-0.15.4-windows-x64-setup.exe'
const LATEST_YML_URL = 'https://github.com/moeru-ai/airi/releases/download/v0.15.4/latest-x64.yml'
const LATEST_YML_API_URL = 'https://api.github.com/repos/moeru-ai/airi/releases/assets/2'

const manifest: ScoopManifest = {
  version: '0.9.0-alpha.18',
  description: 'A self-hosted AI companion desktop app with voice chat and game integrations',
  architecture: {
    '64bit': {
      url: 'https://github.com/moeru-ai/airi/releases/download/v0.9.0-alpha.18/AIRI-0.9.0-alpha.18-windows-x64-setup.exe#/dl.7z',
      hash: OLD_SHA256,
    },
  },
  pre_install: ['Expand-7zipArchive "$dir\\`$PLUGINSDIR\\app-64.7z" "$dir"'],
  autoupdate: {
    architecture: {
      '64bit': {
        url: 'https://github.com/moeru-ai/airi/releases/download/v$version/AIRI-$version-windows-x64-setup.exe#/dl.7z',
      },
    },
    hash: {
      url: '$baseurl/latest.yml',
      regex: 'sha512:\\s$base64',
    },
  },
}

const latestYml: LatestYml = {
  sha2: SHA256,
  sha512: 'aqgUMWZ4oIhWwWPSyrIv9DY32zGYiQFi1rihxi4nhvIA35mEXDF78mtYwylgaSGIEHY75j+o+MMKx1VMcqxMQg==',
}

function makeRelease(overrides: Partial<GitHubRelease> = {}): GitHubRelease {
  return {
    tag_name: 'v0.15.4',
    draft: false,
    prerelease: false,
    html_url: 'https://github.com/moeru-ai/airi/releases/tag/v0.15.4',
    assets: [
      {
        name: 'AIRI-0.15.4-windows-x64-setup.exe',
        browser_download_url: INSTALLER_URL,
        url: 'https://api.github.com/repos/moeru-ai/airi/releases/assets/1',
        digest: `sha256:${SHA256}`,
      },
      {
        name: 'latest-x64.yml',
        browser_download_url: LATEST_YML_URL,
        url: LATEST_YML_API_URL,
        digest: 'sha256:823e270b375c0aaf58c5ae03fc3d8cb71444b828a48c704426a3b95c545331f2',
      },
    ],
    ...overrides,
  }
}

describe('buildManifestUpdate', () => {
  it('updates the version, installer, hash, and autoupdate source', () => {
    const update = buildManifestUpdate(manifest, makeRelease(), latestYml)

    expect(update.changed).toBe(true)
    expect(update.version).toBe('0.15.4')
    expect(update.manifest.version).toBe('0.15.4')
    expect(update.manifest.architecture['64bit']?.url).toBe(`${INSTALLER_URL}#/dl.7z`)
    expect(update.manifest.architecture['64bit']?.hash).toBe(SHA256)
    expect(JSON.stringify(update.manifest)).toContain('v$version')
    expect(JSON.stringify(update.manifest)).toContain('$baseurl/latest-x64.yml')
    expect(update.manifest.pre_install).toEqual(manifest.pre_install)
  })

  it('does not report a change when the manifest is current', () => {
    const first = buildManifestUpdate(manifest, makeRelease(), latestYml)
    const second = buildManifestUpdate(first.manifest, makeRelease(), latestYml)

    expect(first.changed).toBe(true)
    expect(second.changed).toBe(false)
  })

  it('uses latest-x64.yml sha2 when the installer digest is absent', () => {
    const release = makeRelease({
      assets: [
        {
          name: 'AIRI-0.15.4-windows-x64-setup.exe',
          browser_download_url: INSTALLER_URL,
          url: 'https://api.github.com/repos/moeru-ai/airi/releases/assets/1',
        },
        {
          name: 'latest-x64.yml',
          browser_download_url: LATEST_YML_URL,
          url: LATEST_YML_API_URL,
        },
      ],
    })

    const update = buildManifestUpdate(manifest, release, latestYml)

    expect(update.manifest.architecture['64bit']?.hash).toBe(SHA256)
  })

  it('uses latest-x64.yml sha2 when the installer digest is null', () => {
    const release = parseRelease(makeRelease({
      assets: [
        {
          name: 'AIRI-0.15.4-windows-x64-setup.exe',
          browser_download_url: INSTALLER_URL,
          url: 'https://api.github.com/repos/moeru-ai/airi/releases/assets/1',
          digest: null,
        },
        {
          name: 'latest-x64.yml',
          browser_download_url: LATEST_YML_URL,
          url: LATEST_YML_API_URL,
          digest: null,
        },
      ],
    }))

    const update = buildManifestUpdate(manifest, release, latestYml)

    expect(update.manifest.architecture['64bit']?.hash).toBe(SHA256)
  })

  it('rejects a mismatch between the installer digest and latest-x64.yml sha2', () => {
    const release = makeRelease({
      assets: [
        {
          name: 'AIRI-0.15.4-windows-x64-setup.exe',
          browser_download_url: INSTALLER_URL,
          url: 'https://api.github.com/repos/moeru-ai/airi/releases/assets/1',
          digest: `sha256:${OLD_SHA256}`,
        },
        {
          name: 'latest-x64.yml',
          browser_download_url: LATEST_YML_URL,
          url: LATEST_YML_API_URL,
        },
      ],
    })

    expect(() => buildManifestUpdate(manifest, release, latestYml)).toThrow('differ')
  })
})

describe('selectReleaseAssets', () => {
  it('strips the v prefix from the release tag', () => {
    expect(selectReleaseAssets(makeRelease()).version).toBe('0.15.4')
  })

  it('lists the missing Windows installer', () => {
    const release = makeRelease({
      assets: [
        {
          name: 'latest-x64.yml',
          browser_download_url: LATEST_YML_URL,
          url: LATEST_YML_API_URL,
        },
      ],
    })

    expect(() => selectReleaseAssets(release)).toThrow('does not contain AIRI-0.15.4-windows-x64-setup.exe')
  })

  it('lists the missing latest-x64.yml', () => {
    const release = makeRelease({
      assets: [
        {
          name: 'AIRI-0.15.4-windows-x64-setup.exe',
          browser_download_url: INSTALLER_URL,
          url: 'https://api.github.com/repos/moeru-ai/airi/releases/assets/1',
        },
      ],
    })

    expect(() => selectReleaseAssets(release)).toThrow('does not contain latest-x64.yml')
  })
})

describe('parseLatestYml', () => {
  it('reads sha2 and sha512', () => {
    const parsed = parseLatestYml([
      'version: 0.15.4',
      `sha2: ${SHA256}`,
      'sha512: abc==',
      '',
    ].join('\n'))

    expect(parsed).toEqual({
      sha2: SHA256,
      sha512: 'abc==',
    })
  })
})

describe('parseManifest', () => {
  it('keeps the existing key order and unknown fields', () => {
    const input = {
      version: '0.15.4',
      description: 'A self-hosted AI companion desktop app with voice chat and game integrations',
      architecture: {
        '64bit': {
          url: `${INSTALLER_URL}#/dl.7z`,
          hash: OLD_SHA256,
        },
      },
      pre_install: ['Expand-7zipArchive "$dir\\`$PLUGINSDIR\\app-64.7z" "$dir"'],
      checkver: 'github',
      autoupdate: {
        architecture: {
          '64bit': {
            url: 'https://github.com/moeru-ai/airi/releases/download/v$version/AIRI-$version-windows-x64-setup.exe#/dl.7z',
          },
        },
        hash: {
          url: '$baseurl/latest-x64.yml',
          regex: 'sha512:\\s$base64',
        },
      },
    }

    const parsed = parseManifest(input)

    expect(Object.keys(parsed)).toEqual(['version', 'description', 'architecture', 'pre_install', 'checkver', 'autoupdate'])
    expect(parsed).toEqual(input)
  })

  it('rejects a manifest without architecture', () => {
    expect(() => parseManifest({ version: '0.15.4' })).toThrow()
  })
})

describe('parseRelease', () => {
  it('accepts a release with its assets', () => {
    const release = parseRelease(makeRelease())

    expect(release.tag_name).toBe('v0.15.4')
    expect(release.assets).toHaveLength(2)
  })

  it('rejects a release without assets', () => {
    expect(() => parseRelease({
      tag_name: 'v0.15.4',
      draft: false,
      prerelease: false,
      html_url: 'https://github.com/moeru-ai/airi/releases/tag/v0.15.4',
    })).toThrow()
  })
})