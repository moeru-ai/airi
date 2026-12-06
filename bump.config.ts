import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cwd } from 'node:process'

import { defineConfig } from 'bumpp'
import { x } from 'tinyexec'

import {
  findTagBuildNumbers,
  parsePositiveBuildNumber,
  resolveNextBuildNumber,
} from './.github/scripts/mobile-build-version'

const androidVersionRepoPath = 'apps/stage-pocket/android/app-version.properties'
const androidVersionFile = join(cwd(), androidVersionRepoPath)

const androidVersionCodePattern = /^AIRI_VERSION_CODE=(\d+)$/m

async function syncAndroidVersion(version: string) {
  const androidVersionContent = await readFile(androidVersionFile, 'utf-8')
  const currentVersionCodeMatch = androidVersionContent.match(androidVersionCodePattern)

  if (!currentVersionCodeMatch) {
    throw new TypeError('Android version file does not contain a valid AIRI_VERSION_CODE')
  }

  const currentVersionCode = parsePositiveBuildNumber(currentVersionCodeMatch[1], 'Android AIRI_VERSION_CODE')
  const tagBuildNumbers = await findTagBuildNumbers({
    filePath: androidVersionRepoPath,
    pattern: androidVersionCodePattern,
  })
  const nextVersionCode = resolveNextBuildNumber(currentVersionCode, tagBuildNumbers)
  const nextAndroidVersionContent = `AIRI_VERSION_NAME=${version}\nAIRI_VERSION_CODE=${nextVersionCode}\n`

  await writeFile(androidVersionFile, nextAndroidVersionContent)
  console.info(`Bumping Android version to ${version} (${currentVersionCode} -> ${nextVersionCode})`)
}

const iOSProjectRepoPath = 'apps/stage-pocket/ios/App/App.xcodeproj/project.pbxproj'
const iOSProjectFile = join(cwd(), iOSProjectRepoPath)

const iOSMarketingVersionPattern = /MARKETING_VERSION = .*?;/g
const iOSMarketingVersionTrimPattern = /-.+$/g
const iOSProjectVersionPattern = /CURRENT_PROJECT_VERSION = (\d+);/
const iOSProjectVersionPatternGlobal = /CURRENT_PROJECT_VERSION = (\d+);/g

async function syncIOSVersion(version: string) {
  const pbxproj = await readFile(iOSProjectFile, 'utf-8')
  const currentVersionMatch = pbxproj.match(iOSProjectVersionPattern)
  if (!currentVersionMatch) {
    throw new TypeError('iOS project file does not contain a valid CURRENT_PROJECT_VERSION')
  }

  const currentBuildNumber = parsePositiveBuildNumber(currentVersionMatch[1], 'iOS CURRENT_PROJECT_VERSION')
  const tagBuildNumbers = await findTagBuildNumbers({
    filePath: iOSProjectRepoPath,
    pattern: iOSProjectVersionPattern,
  })
  const nextBuildNumber = resolveNextBuildNumber(currentBuildNumber, tagBuildNumbers)
  const strictVersion = version.replace(iOSMarketingVersionTrimPattern, '')
  const updatedPbxproj = pbxproj
    .replace(iOSMarketingVersionPattern, `MARKETING_VERSION = ${strictVersion};`)
    .replace(iOSProjectVersionPatternGlobal, `CURRENT_PROJECT_VERSION = ${nextBuildNumber};`)

  await writeFile(iOSProjectFile, updatedPbxproj)
  console.info(`Bumping iOS version to ${version} (${currentBuildNumber} -> ${nextBuildNumber})`)
}

export default defineConfig({
  recursive: true,
  commit: 'release: v%s',
  sign: false,
  push: false,
  all: true,
  execute: async (operation) => {
    await x('pnpm', ['publish', '-r', '--access', 'public', '--no-git-checks', '--dry-run'])
    const nextVersion = operation.state.newVersion
    await syncAndroidVersion(nextVersion)
    await syncIOSVersion(nextVersion)
  },
})
