import type { AutoUpdaterProgress } from '@proj-airi/electron-eventa/electron-updater'

import { formatBytes } from '@proj-airi/stage-ui/libs/inference/format-bytes'

function sanitizeByteCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0)
    return 0

  return Math.round(value)
}

/**
 * Formats the transferred and total byte counts of an active download, for example `15.2 MB / 512.0 MB`.
 * Returns an empty string when total size is unavailable, such as during a post-download prepare phase.
 */
export function formatDownloadSizeProgress(progress: AutoUpdaterProgress | undefined): string {
  if (!progress)
    return ''

  const total = sanitizeByteCount(progress.total)
  if (total <= 0)
    return ''

  const transferred = Math.min(total, sanitizeByteCount(progress.transferred))
  return `${formatBytes(transferred)} / ${formatBytes(total)}`
}

/** Formats the download percentage alongside transferred and total size when total size is known. */
export function formatDownloadPercentAndSize(progress: AutoUpdaterProgress | undefined): string {
  const percent = `${(progress?.percent ?? 0).toFixed(1)}%`
  const size = formatDownloadSizeProgress(progress)
  return size ? `${percent} · ${size}` : percent
}
