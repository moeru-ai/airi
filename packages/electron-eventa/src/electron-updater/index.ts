import type { UpdateInfo } from 'builder-util-runtime'

import { defineEventa, defineInvokeEventa } from '@moeru/eventa'

export type AutoUpdaterStatus
  = | 'idle'
    | 'disabled'
    | 'checking'
    | 'available'
    | 'not-available'
    /** The channel serves a newer version that this install cannot take. The user must download and install it by hand. */
    | 'manual-install-required'
    | 'downloading'
    | 'downloaded'
    | 'error'

export interface AutoUpdaterProgress {
  percent: number
  bytesPerSecond: number
  transferred: number
  total: number
}

export interface AutoUpdaterError {
  message: string
}

export interface AutoUpdaterDiagnostics {
  platform: string
  arch: string
  channel: string
  feedUrl?: string
  logFilePath: string
  executablePath: string
  installDirectory: string
  requiresAdminForInstallPath: boolean
  isOverrideActive: boolean
}

export interface AutoUpdaterState {
  status: AutoUpdaterStatus
  info?: Omit<UpdateInfo, 'path' | 'sha512'>
  /** The web page that lists the changes of the update in `info`, for example its release page. */
  changesUrl?: string
  progress?: AutoUpdaterProgress
  error?: AutoUpdaterError
  diagnostics?: AutoUpdaterDiagnostics
}

export const electronAutoUpdaterStateChanged = defineEventa<AutoUpdaterState>('eventa:event:electron:auto-updater:state-changed')

export const autoUpdater = {
  getState: defineInvokeEventa<AutoUpdaterState>('eventa:invoke:electron:auto-updater:get-state'),
  checkForUpdates: defineInvokeEventa<AutoUpdaterState>('eventa:invoke:electron:auto-updater:check-for-updates'),
  downloadUpdate: defineInvokeEventa<AutoUpdaterState>('eventa:invoke:electron:auto-updater:download-update'),
  cancelDownload: defineInvokeEventa<AutoUpdaterState>('eventa:invoke:electron:auto-updater:cancel-download'),
  quitAndInstall: defineInvokeEventa<void>('eventa:invoke:electron:auto-updater:quit-and-install'),
}
