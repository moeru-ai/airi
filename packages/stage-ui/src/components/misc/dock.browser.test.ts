import { Dock, DockButton, DropdownMenu, MenuItem } from '@proj-airi/ui'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from 'vitest-browser-vue'
import { page, userEvent } from 'vitest/browser'
import { defineComponent, ref } from 'vue'

import '@unocss/reset/tailwind.css'
import 'virtual:uno.css'

function tooltipWrapper() {
  return document.querySelector<HTMLElement>('[data-reka-popper-content-wrapper]')
}

/** The text of the open tooltip. Reka UI names the tooltip in a visually hidden `role="tooltip"` element. */
function tooltipText() {
  return document.querySelector('[role="tooltip"]')?.textContent ?? null
}

describe('dock', () => {
  afterEach(() => cleanup())

  it('shows the label of a button as a tooltip below a horizontal dock', async () => {
    const screen = render(defineComponent({
      components: { Dock, DockButton },
      template: `<div style="padding: 80px"><Dock><DockButton icon="i-lucide:minimize-2" label="Hide chat" /></Dock></div>`,
    }))
    const button = screen.getByRole('button', { name: 'Hide chat' })

    await userEvent.hover(button)

    await expect.poll(tooltipText).toBe('Hide chat')
    expect(tooltipWrapper()!.getBoundingClientRect().top).toBeGreaterThanOrEqual(button.element().getBoundingClientRect().bottom)
  })

  it('marks a toggle and swaps its icon, and leaves a plain action unmarked', async () => {
    const pinned = ref(false)
    const screen = render(defineComponent({
      components: { Dock, DockButton },
      setup: () => ({ pinned }),
      template: `
        <Dock>
          <DockButton icon="i-solar:pin-linear" pressed-icon="i-solar:pin-bold-duotone" label="Keep on top" :pressed="pinned" @click="pinned = !pinned" />
          <DockButton icon="i-lucide:minimize-2" label="Hide chat" />
        </Dock>
      `,
    }))
    const toggle = screen.getByRole('button', { name: 'Keep on top' })

    await expect.element(toggle).toHaveAttribute('aria-pressed', 'false')
    expect(toggle.element().querySelector('.i-solar\\:pin-linear')).not.toBeNull()

    await toggle.click()

    await expect.element(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(toggle.element().querySelector('.i-solar\\:pin-bold-duotone')).not.toBeNull()
    await expect.element(screen.getByRole('button', { name: 'Hide chat' })).not.toHaveAttribute('aria-pressed')
  })

  it('anchors the tooltip of a menu trigger to the button, and still opens the menu', async () => {
    // ROOT CAUSE:
    //
    // If a tooltip wraps a menu, the tooltip stays off screen.
    // This happens because Reka UI gives each popup the nearest popper root, the root of the menu.
    //
    // <Tooltip><DropdownMenu>…</DropdownMenu></Tooltip>
    //
    // We fixed this by putting the tooltip inside the menu trigger.
    // <DropdownMenu><template #trigger><DockButton /></template></DropdownMenu>
    const screen = render(defineComponent({
      components: { DockButton, DropdownMenu, MenuItem },
      template: `
        <div style="padding: 80px">
          <DropdownMenu>
            <template #trigger>
              <DockButton icon="i-solar:layers-minimalistic-bold-duotone" label="Chat window style" />
            </template>
            <MenuItem>Floating</MenuItem>
          </DropdownMenu>
        </div>
      `,
    }))
    const button = screen.getByRole('button', { name: 'Chat window style' })
    const element = button.element()

    await userEvent.hover(button)

    await expect.poll(tooltipText).toBe('Chat window style')
    expect(tooltipWrapper()!.getBoundingClientRect().top).toBeGreaterThanOrEqual(element.getBoundingClientRect().bottom)

    await button.click()

    await expect.element(page.getByRole('menuitem', { name: 'Floating' })).toBeVisible()
    expect(element.getAttribute('aria-expanded')).toBe('true')
  })

  it('closes an open tooltip when the button turns it off', async () => {
    const tooltip = ref(true)
    const screen = render(defineComponent({
      components: { DockButton },
      setup: () => ({ tooltip }),
      template: `<div style="padding: 80px"><DockButton icon="i-solar:hourglass-line-bold-duotone" label="Hide read messages" :tooltip="tooltip" /></div>`,
    }))
    await userEvent.hover(screen.getByRole('button', { name: 'Hide read messages' }))
    await expect.poll(tooltipText).toBe('Hide read messages')

    tooltip.value = false

    await expect.poll(tooltipText).toBeNull()
  })

  // https://github.com/moeru-ai/airi/pull/3295#discussion_r4435068574
  it('stays inside a narrow parent, so a long name truncates', async () => {
    // ROOT CAUSE:
    //
    // If the name is long, the dock overflows its parent and pushes its buttons out of the window.
    // This happens because `w-fit` never goes below the min-content width of the dock.
    //
    // We fixed this by adding `max-w-full` to the dock.
    const screen = render(defineComponent({
      components: { Dock, DockButton },
      template: `
        <div data-testid="row" style="width: 200px; display: flex">
          <div style="min-width: 0">
            <Dock data-testid="dock">
              <DockButton icon="i-lucide:minimize-2" label="Hide chat" />
              <button style="min-width: 0; display: flex">
                <span data-testid="name" class="truncate">A very long character name that does not fit</span>
              </button>
            </Dock>
          </div>
        </div>
      `,
    }))
    const row = screen.getByTestId('row').element().getBoundingClientRect()
    const name = screen.getByTestId('name').element()

    expect(screen.getByTestId('dock').element().getBoundingClientRect().right).toBeLessThanOrEqual(row.right)
    expect(name.clientWidth).toBeLessThan(name.scrollWidth)
  })

  it('lets the background through a blurry dock with the given opacity and blur', async () => {
    const screen = render(defineComponent({
      components: { Dock, DockButton },
      template: `<Dock data-testid="dock" variant="blurry" :opacity="0.5" :blur="20"><DockButton icon="i-lucide:minimize-2" label="Hide chat" /></Dock>`,
    }))
    const style = getComputedStyle(screen.getByTestId('dock').element())

    expect(style.backdropFilter).toContain('blur(20px)')
    expect(style.backgroundColor).toMatch(/0\.5\)$/)
  })

  it('declares an open button tooltip as a surface, and releases it when the tooltip closes', async () => {
    const registered = new Set<HTMLElement>()
    function registerSurface(element: HTMLElement) {
      registered.add(element)
      return () => registered.delete(element)
    }
    const tooltip = ref(true)
    const screen = render(defineComponent({
      components: { Dock, DockButton },
      setup: () => ({ registerSurface, tooltip }),
      template: `<div style="padding: 80px"><Dock :register-surface="registerSurface"><DockButton icon="i-lucide:minimize-2" label="Hide chat" :tooltip="tooltip" /></Dock></div>`,
    }))
    await userEvent.hover(screen.getByRole('button', { name: 'Hide chat' }))
    await expect.poll(() => registered.size).toBe(1)

    // A host draws the material from the fill and the corners, so the surface is the content, not the positioning wrapper.
    const [surface] = registered
    expect(surface).not.toBe(tooltipWrapper())
    expect(surface.parentElement).toBe(tooltipWrapper())
    expect(getComputedStyle(surface).borderRadius).not.toBe('0px')

    tooltip.value = false

    await expect.poll(() => registered.size).toBe(0)
  })

  it('overlaps round items side by side, on the side that faces the earlier item', async () => {
    const reverse = ref(false)
    const screen = render(defineComponent({
      components: { Dock, DockButton },
      setup: () => ({ reverse }),
      template: `
        <Dock orientation="vertical" size="md" :reverse="reverse">
          <div data-testid="grip" data-dock-item="icon" style="width: 36px; height: 24px" />
          <DockButton icon="i-lucide:mic" label="Microphone" />
          <DockButton icon="i-lucide:message-circle" label="Chat" />
        </Dock>
      `,
    }))
    const grip = screen.getByTestId('grip').element()
    const microphone = screen.getByRole('button', { name: 'Microphone' }).element()
    const chat = screen.getByRole('button', { name: 'Chat' }).element()

    // The overlap of each pair: how far the later item reaches over the earlier one.
    const overlaps = () => [
      grip.getBoundingClientRect().bottom - microphone.getBoundingClientRect().top,
      microphone.getBoundingClientRect().bottom - chat.getBoundingClientRect().top,
    ]
    const reversedOverlaps = () => [
      microphone.getBoundingClientRect().bottom - grip.getBoundingClientRect().top,
      chat.getBoundingClientRect().bottom - microphone.getBoundingClientRect().top,
    ]

    await expect.poll(overlaps).toEqual([6, 6])

    reverse.value = true

    await expect.poll(reversedOverlaps).toEqual([6, 6])
  })

  it('moves one hover background to the hovered item, holds it on an open menu, and fades it when the pointer leaves', async () => {
    const screen = render(defineComponent({
      components: { Dock, DockButton, DropdownMenu, MenuItem },
      template: `
        <div style="padding: 80px">
          <Dock data-testid="dock" size="md">
            <DockButton icon="i-lucide:mic" label="Microphone" />
            <button data-dock-item="wide" style="height: 36px; width: 96px">Title</button>
            <DropdownMenu>
              <template #trigger>
                <DockButton icon="i-lucide:layout" label="Style" />
              </template>
              <MenuItem>Floating</MenuItem>
            </DropdownMenu>
          </Dock>
        </div>
      `,
    }))
    const dock = screen.getByTestId('dock').element()
    const track = dock.querySelector<HTMLElement>(':scope > [aria-hidden="true"]')!
    const highlight = track.querySelector<HTMLElement>('span')!
    // The background slides, so read the place that it moves to, not a frame of the slide.
    const placed = () => [highlight.style.transform, highlight.style.width, highlight.style.height, highlight.style.opacity]
    const placeOf = (item: Element) => {
      const { offsetLeft, offsetTop, offsetWidth, offsetHeight } = item as HTMLElement
      return [`translate(${offsetLeft - track.offsetLeft}px, ${offsetTop - track.offsetTop}px)`, `${offsetWidth}px`, `${offsetHeight}px`, '1']
    }
    const microphone = screen.getByRole('button', { name: 'Microphone' })
    const title = screen.getByRole('button', { name: 'Title' })
    const style = screen.getByRole('button', { name: 'Style' })

    // The buttons have no fill of their own, so the one background never stacks on a second fill.
    await userEvent.hover(microphone)
    await expect.poll(placed).toEqual(placeOf(microphone.element()))
    expect(getComputedStyle(microphone.element()).backgroundColor).toBe('rgba(0, 0, 0, 0)')

    await userEvent.hover(title)
    await expect.poll(placed).toEqual(placeOf(title.element()))

    // An open modal menu hides the rest of the page from role queries, so keep the element. The pointer leaves the dock
    // for the menu, which renders outside the dock.
    const styleButton = style.element()
    await style.click()
    await expect.poll(() => styleButton.getAttribute('aria-expanded')).toBe('true')
    await userEvent.hover(page.getByRole('menuitem', { name: 'Floating' }))
    await expect.poll(placed).toEqual(placeOf(styleButton))

    await userEvent.keyboard('{Escape}')
    await expect.poll(() => highlight.style.opacity).toBe('0')
  })
})
