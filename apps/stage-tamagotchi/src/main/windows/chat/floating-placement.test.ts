import { describe, expect, it } from 'vitest'

import { keepChatOnDisplay, wholePixels } from './floating-placement'

const workArea = { x: 0, y: 25, width: 1920, height: 1055 }

describe('keepChatOnDisplay', () => {
  // A 1920x1080 primary display with a menu bar, and a 1280x800 display on its left.
  const primary = { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea }
  const leftDisplay = { bounds: { x: -1280, y: 0, width: 1280, height: 800 }, workArea: { x: -1280, y: 0, width: 1280, height: 800 } }
  const displays = [primary, leftDisplay]

  it('keeps the top edge, where the drag handle sits, below the menu bar', () => {
    const bounds = keepChatOnDisplay({ x: 600, y: -200, width: 380, height: 560 }, displays)

    expect(bounds).toEqual({ x: 600, y: 25, width: 380, height: 560 })
  })

  it('stops a chat dragged past the right edge of the last display', () => {
    const bounds = keepChatOnDisplay({ x: 1800, y: 300, width: 380, height: 560 }, displays)

    expect(bounds).toEqual({ x: 1540, y: 300, width: 380, height: 560 })
  })

  it('moves a chat onto the display that would hold most of it', () => {
    const bounds = keepChatOnDisplay({ x: -300, y: 600, width: 380, height: 560 }, displays)

    // Most of the chat is on the left display, at negative coordinates, and
    // it fits inside that display's shorter work area.
    expect(bounds).toEqual({ x: -380, y: 240, width: 380, height: 560 })
  })

  it('shrinks a chat saved on a larger display instead of pushing its top-left corner off screen', () => {
    // ROOT CAUSE:
    //
    // The clamp kept the size, so a chat taller than the work area got a top
    // edge above it, with the top edge and the drag handle out of reach.
    //
    // The clamp now fits the size to the work area first.
    const bounds = keepChatOnDisplay({ x: -1280, y: 0, width: 1400, height: 1000 }, displays)

    expect(bounds).toEqual({ x: -1280, y: 0, width: 1280, height: 800 })
  })
})

describe('wholePixels', () => {
  it('gives setPosition and setBounds whole pixels without negative zero', () => {
    // ROOT CAUSE:
    //
    // The attached chat slid to a new anchor with
    // `setPosition(Math.round(x), Math.round(y))`. Near a display edge,
    // `Math.round(-0.3)` is -0, and Electron rejects it as a conversion
    // failure, which crashed the main process on Windows.
    //
    // Window coordinates now go through wholePixels.
    expect(Object.is(wholePixels(-0.3), 0)).toBe(true)
    expect(wholePixels(12.5)).toBe(13)
  })

  it('keeps a dragged chat in whole pixels on a display left of the first', () => {
    const leftDisplay = { bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 0, width: 1920, height: 1080 } }

    const kept = keepChatOnDisplay({ x: -380.3, y: 100.6, width: 380, height: 560 }, [leftDisplay])

    expect(kept).toEqual({ x: -380, y: 101, width: 380, height: 560 })

    // A work area that starts left of 0 lets -0 through the clamp.
    const wideDisplay = { bounds: { x: -1920, y: 0, width: 3840, height: 1080 }, workArea: { x: -1920, y: 0, width: 3840, height: 1080 } }
    expect(Object.is(keepChatOnDisplay({ x: -0, y: 100, width: 380, height: 560 }, [wideDisplay]).x, 0)).toBe(true)
  })
})
