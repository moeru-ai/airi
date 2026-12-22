import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { cdp } from 'vitest/browser'
import { defineComponent, h, useTemplateRef } from 'vue'

import { useChatFloatingDragRegions } from './use-chat-floating-drag-regions'

function dispatchTouchEvent(
  type: 'touchStart' | 'touchMove' | 'touchEnd',
  touchPoints: Array<{ x: number, y: number, id: number }>,
) {
  const session: unknown = cdp()
  if (typeof session !== 'object' || session === null || !('send' in session) || typeof session.send !== 'function')
    throw new TypeError('Chromium CDP session must expose send()')
  return Promise.resolve(Reflect.apply(session.send, session, ['Input.dispatchTouchEvent', { type, touchPoints }]))
}

async function mountIslandDragFixture() {
  const start = vi.fn((press: PointerEvent, element: HTMLElement) => {
    try {
      element.setPointerCapture(press.pointerId)
    }
    catch {
      // Synthetic pointer events have no active pointer ID for browser capture.
    }
  })
  const move = vi.fn()
  const end = vi.fn()
  const lostTargets: string[] = []

  const screen = await render(defineComponent({
    setup() {
      const root = useTemplateRef<HTMLElement>('root')
      useChatFloatingDragRegions({
        root,
        held: () => false,
        start,
        move,
        end,
      })
      return () => h('div', {
        'ref': 'root',
        'data-testid': 'root',
        'style': { position: 'fixed', left: '0px', top: '0px', width: '300px', height: '240px' },
        'onLostpointercapture': (event: PointerEvent) => {
          const targetId = (event.target as HTMLElement | null)?.getAttribute?.('data-testid')
          if (targetId)
            lostTargets.push(targetId)
        },
      }, [
        h('div', {
          'data-window-drag': '',
          'data-testid': 'region',
          'style': { width: '260px', height: '180px', touchAction: 'none' },
        }, [
          h('div', {
            'data-testid': 'island',
            'style': { width: '180px', height: '100px', backgroundColor: 'rgb(255, 255, 255)', touchAction: 'none' },
          }, [
            h('span', {
              'data-testid': 'child',
              'style': { display: 'inline-block', width: '120px', height: '60px' },
            }, 'label'),
          ]),
        ]),
      ])
    },
  }))

  const region = screen.getByTestId('region').element() as HTMLElement
  const island = screen.getByTestId('island').element() as HTMLElement
  const child = screen.getByTestId('child').element() as HTMLElement
  return { region, island, child, start, move, end, lostTargets }
}

describe('useChatFloatingDragRegions', () => {
  it('keeps a touch island drag active when taking capture fires a bubbled child lostpointercapture', async () => {
    const { island, child, start, move, end, lostTargets } = await mountIslandDragFixture()
    const rect = child.getBoundingClientRect()
    const x = Math.round(rect.left + rect.width / 2)
    const y = Math.round(rect.top + rect.height / 2)

    await dispatchTouchEvent('touchStart', [{ x, y, id: 1 }])
    await new Promise(resolve => setTimeout(resolve, 20))

    // Move within handJitter so Chromium activates implicit touch capture on child.
    await dispatchTouchEvent('touchMove', [{ x: x + 2, y: y + 1, id: 1 }])
    await new Promise(resolve => setTimeout(resolve, 20))

    // Move past handJitter so island takes capture and child fires bubbling lostpointercapture.
    await dispatchTouchEvent('touchMove', [{ x: x + 30, y: y + 30, id: 1 }])
    await new Promise(resolve => setTimeout(resolve, 20))

    await dispatchTouchEvent('touchMove', [{ x: x + 60, y: y + 60, id: 1 }])
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(start).toHaveBeenCalledTimes(1)
    expect(start.mock.calls[0]?.[1]).toBe(island)
    expect(lostTargets).toContain('child')
    expect(end).not.toHaveBeenCalled()
    expect(move.mock.calls.length).toBeGreaterThanOrEqual(2)

    await dispatchTouchEvent('touchEnd', [])
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(end).toHaveBeenCalledTimes(1)
  })

  it('ends the drag when the captured element itself loses capture for the active pointer', async () => {
    const { region, start, end } = await mountIslandDragFixture()

    region.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true,
      isPrimary: true,
      button: 0,
      buttons: 1,
      pointerId: 7,
      pointerType: 'touch',
    }))

    expect(start).toHaveBeenCalledTimes(1)

    // Unrelated pointer ID must not end the drag.
    region.dispatchEvent(new PointerEvent('lostpointercapture', {
      bubbles: true,
      pointerId: 99,
      pointerType: 'touch',
    }))
    expect(end).not.toHaveBeenCalled()

    // Active pointer loss on the captured element must end the drag.
    region.dispatchEvent(new PointerEvent('lostpointercapture', {
      bubbles: true,
      pointerId: 7,
      pointerType: 'touch',
    }))
    expect(end).toHaveBeenCalledTimes(1)
  })
})
