import { describe, expect, it } from 'vitest'

import { mergeLinuxFeeds } from './merge-linux-feeds'

const primary = {
  version: '1.0.0',
  path: 'app.AppImage',
  files: ['AppImage', 'deb', 'rpm'].map(format => ({ url: `app.${format}`, sha512: format })),
}
const archLinux = { version: primary.version, files: [{ url: 'app.pacman', sha512: 'package-hash' }] }

describe('merge Linux installer feeds', () => {
  it('keeps the AppImage default and the hashes from both builds', () => {
    expect(mergeLinuxFeeds(primary, archLinux)).toEqual({ ...primary, files: [...primary.files, ...archLinux.files] })
  })

  it('rejects different versions', () => {
    expect(() => mergeLinuxFeeds(primary, { ...archLinux, version: '2.0.0' })).toThrow('versions differ')
  })

  it('rejects incomplete and duplicate packages', () => {
    expect(() => mergeLinuxFeeds(primary, { ...archLinux, files: [] })).toThrow('.pacman')
    expect(() => mergeLinuxFeeds(primary, primary)).toThrow('.AppImage')
    expect(() => mergeLinuxFeeds(primary, { ...archLinux, files: [{ url: 'app.pacman', sha512: '' }] })).toThrow('.pacman')
  })
})
