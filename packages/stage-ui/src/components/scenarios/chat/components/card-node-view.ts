import type { PropType, VNode } from 'vue'

import type { CardElement, CardNode } from '../../../../libs/bubble-cards/card-node'
import type { CardEvent } from '../../../../libs/bubble-cards/script'

import { defineComponent, h } from 'vue'

import { drawCardFrame } from '../../../../libs/cards/catalog'
import { isCardTone } from '../../../../libs/cards/tones'
import { TablerIcon } from '../../../../libs/tabler-icons'

/**
 * How an event reaches the card. A press is one event. A drag and a pinch send a `move` for each frame that moved, and
 * one `end` when the hand lets go, so the card can keep the moves on screen and store only the end.
 */
export type CardEventPhase = 'press' | 'move' | 'end'

/** A pinch ends when no wheel event of it comes for this long. A trackpad sends no event at the end of a pinch. */
const PINCH_END_MS = 250

/**
 * Draws the elements of a card script as HTML and SVG. Every element comes from `readCardNode`, so it holds only the
 * tags, attributes, and styles of its allow-lists. The event props become listeners that report to the card.
 */
export default defineComponent({
  name: 'CardNodeView',
  props: {
    node: { type: Object as PropType<CardElement>, required: true },
    /** A locked card draws its elements and takes no events. */
    disabled: { type: Boolean, default: false },
  },
  emits: {
    event: (_event: CardEvent, _phase: CardEventPhase) => true,
  },
  setup(props, { emit }) {
    const report = (event: CardEvent, phase: CardEventPhase) => emit('event', event, phase)

    function pressListeners(element: CardElement, name: string) {
      const press = () => report({ name, value: element.value }, 'press')
      // A button takes the keyboard by itself. Another element gets the role and the keys of one.
      const keyboard = element.tag === 'button'
        ? {}
        : {
            role: 'button',
            tabindex: 0,
            onKeydown: (event: KeyboardEvent) => {
              if (event.key !== 'Enter' && event.key !== ' ')
                return
              event.preventDefault()
              press()
            },
          }
      return { ...keyboard, onClick: press }
    }

    /**
     * A drag follows the hand: the moves of one frame go out together, and the end goes out on every way that the hand
     * lets go, so the card never keeps a drag that ended.
     */
    function dragListeners(name: string) {
      return {
        onPointerdown: (event: PointerEvent) => {
          if (event.button !== 0)
            return
          const target = event.currentTarget as Element
          target.setPointerCapture(event.pointerId)
          event.preventDefault()
          let last = { x: event.clientX, y: event.clientY }
          let moved = { dx: 0, dy: 0 }
          let frame = 0
          let ended = false
          const flush = () => {
            frame = 0
            if (moved.dx === 0 && moved.dy === 0)
              return
            report({ name, value: { phase: 'move', ...moved } }, 'move')
            moved = { dx: 0, dy: 0 }
          }
          const move = (next: PointerEvent) => {
            moved = { dx: moved.dx + next.clientX - last.x, dy: moved.dy + next.clientY - last.y }
            last = { x: next.clientX, y: next.clientY }
            frame ||= requestAnimationFrame(flush)
          }
          const end = () => {
            if (ended)
              return
            ended = true
            cancelAnimationFrame(frame)
            flush()
            report({ name, value: { phase: 'end' } }, 'end')
            target.removeEventListener('pointermove', move as EventListener)
            for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'])
              target.removeEventListener(type, end)
            window.removeEventListener('blur', end)
          }
          target.addEventListener('pointermove', move as EventListener)
          for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'])
            target.addEventListener(type, end)
          window.addEventListener('blur', end)
        },
      }
    }

    // Each move draws the card again, and with it new listeners, so the timer of a pinch lives here, by event name.
    const pinchEnds = new Map<string, ReturnType<typeof setTimeout>>()

    /** A pinch on a trackpad comes as wheel events with ctrlKey. A plain wheel keeps scrolling the chat. */
    function zoomListeners(name: string) {
      return {
        onWheel: (event: WheelEvent) => {
          if (!event.ctrlKey)
            return
          event.preventDefault()
          report({ name, value: { phase: 'move', scale: Math.exp(-event.deltaY / 100) } }, 'move')
          clearTimeout(pinchEnds.get(name))
          pinchEnds.set(name, setTimeout(() => {
            pinchEnds.delete(name)
            report({ name, value: { phase: 'end' } }, 'end')
          }, PINCH_END_MS))
        },
      }
    }

    /**
     * A field sends its text as the owner types, which the card only draws, and sends it once more when the field
     * loses focus or the owner presses Enter, which the card stores.
     */
    function inputListeners(name: string) {
      const text = (event: Event) => (event.target as HTMLInputElement | HTMLTextAreaElement).value
      return {
        onInput: (event: Event) => report({ name, value: text(event) }, 'move'),
        onChange: (event: Event) => report({ name, value: text(event) }, 'end'),
      }
    }

    function render(node: CardNode): VNode | string {
      if (typeof node === 'string')
        return node
      // The tags of the app draw through its own components, so a card script looks like every other card.
      if (node.tag === 'card') {
        const tone = isCardTone(node.attrs.tone) ? node.attrs.tone : undefined
        return drawCardFrame({ title: node.attrs.title, icon: node.attrs.icon, subtitle: node.attrs.subtitle, tone }, { body: [h('div', { class: 'flex flex-col gap-2 px-1 pb-1' }, node.children.map(render))] }) as VNode
      }
      if (node.tag === 'icon')
        return h(TablerIcon, { name: node.attrs.name, style: node.style })
      const { press, drag, zoom, input } = node.events
      const listeners = props.disabled
        ? {}
        : {
            ...(press ? pressListeners(node, press) : {}),
            ...(drag ? dragListeners(drag) : {}),
            ...(zoom ? zoomListeners(zoom) : {}),
            ...(input ? inputListeners(input) : {}),
          }
      // A field of a locked card shows its text and takes none.
      const field = node.tag === 'input' || node.tag === 'textarea'
      if (field && props.disabled)
        Object.assign(listeners, { disabled: true })
      const style = { ...(press && !props.disabled ? { cursor: 'pointer' } : {}), ...(drag && !props.disabled ? { touchAction: 'none', cursor: 'grab' } : {}), ...node.style }
      return h(node.tag, { ...node.attrs, ...listeners, style }, node.children.map(render))
    }

    // A card without the frame of the app gets the plain frame, so every card of the chat has the same surface.
    return () => props.node.tag === 'card' ? render(props.node) : drawCardFrame({}, { body: [h('div', { class: 'px-1 py-1' }, [render(props.node)])] })
  },
})
