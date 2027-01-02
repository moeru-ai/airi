import type { ImageContent, TextContent } from '@modelcontextprotocol/sdk/types.js'

import type { ScreenshotArtifact } from '../types'

export function textContent(text: string): TextContent {
  return {
    type: 'text',
    text,
  }
}

/** Keeps inline base64 images below the 10 MiB default MCP stdio buffer. */
export const MAX_INLINE_SCREENSHOT_BASE64_BYTES = 6 * 1024 * 1024

export function canInlineScreenshot(screenshot: ScreenshotArtifact): boolean {
  return Boolean(screenshot.dataBase64) && screenshot.dataBase64.length <= MAX_INLINE_SCREENSHOT_BASE64_BYTES
}

export function formatOversizedScreenshotNote(screenshot: ScreenshotArtifact): string {
  const location = screenshot.path ? ` Saved to: ${screenshot.path}.` : ''
  return `Inline screenshot omitted because it exceeds the MCP inline payload limit.${location}`
}

export function imageContent(screenshot: ScreenshotArtifact): ImageContent {
  return {
    type: 'image',
    data: screenshot.dataBase64,
    mimeType: screenshot.mimeType,
  }
}
