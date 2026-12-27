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
 * The clicks that a press already took. A click bubbles from the innermost element up, so the innermost element with a
 * press takes it, and each ancestor with a press of its own lets the same click pass.
 */
const pressed = new WeakSet<Event>()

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
    function pressListeners(element: CardElement, name: string) {
      const press = () => emit('event', { name, value: element.value }, 'press')
      // A button takes the keyboard by itself. Another element gets the role and the keys of one. A key belongs to the
      // element with the focus, so an ancestor with a press lets a key of an inner element pass.
      const keyboard = element.tag === 'button'
        ? {}
        : {
            role: 'button',
            tabindex: 0,
            onKeydown: (event: KeyboardEvent) => {
              if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' '))
                return
              event.preventDefault()
              press()
            },
          }
      return {
        ...keyboard,
        onClick: (event: MouseEvent) => {
          if (pressed.has(event))
            return
          pressed.add(event)
          press()
        },
      }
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
          // A view can scale the card, for example a card window. The script gets the drag in the pixels of its card.
          const card = target.closest<HTMLElement>('.script-card')
          const scale = card ? card.getBoundingClientRect().width / card.offsetWidth : 1
          let last = { x: event.clientX, y: event.clientY }
          let moved = { dx: 0, dy: 0 }
          let frame = 0
          let ended = false
          const flush = () => {
            frame = 0
            if (moved.dx === 0 && moved.dy === 0)
              return
            emit('event', { name, value: { phase: 'move', ...moved } }, 'move')
            moved = { dx: 0, dy: 0 }
          }
          const move = (next: PointerEvent) => {
            moved = { dx: moved.dx + (next.clientX - last.x) / scale, dy: moved.dy + (next.clientY - last.y) / scale }
            last = { x: next.clientX, y: next.clientY }
            frame ||= requestAnimationFrame(flush)
          }
          const end = () => {
            if (ended)
              return
            ended = true
            cancelAnimationFrame(frame)
            flush()
            emit('event', { name, value: { phase: 'end' } }, 'end')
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
          emit('event', { name, value: { phase: 'move', scale: Math.exp(-event.deltaY / 100) } }, 'move')
          clearTimeout(pinchEnds.get(name))
          pinchEnds.set(name, setTimeout(() => {
            pinchEnds.delete(name)
            emit('event', { name, value: { phase: 'end' } }, 'end')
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
        onInput: (event: Event) => emit('event', { name, value: text(event) }, 'move'),
        onChange: (event: Event) => emit('event', { name, value: text(event) }, 'end'),
      }
    }

    /** The listeners of the events of an element, and the cursor that shows them. A locked card has neither. */
    function interactionOf(node: CardElement) {
      const { press, drag, zoom, input } = node.events
      if (props.disabled)
        return { listeners: {}, cursor: {} }
      return {
        listeners: {
          ...(press ? pressListeners(node, press) : {}),
          ...(drag ? dragListeners(drag) : {}),
          ...(zoom ? zoomListeners(zoom) : {}),
          ...(input ? inputListeners(input) : {}),
        },
        cursor: { ...(press ? { cursor: 'pointer' } : {}), ...(drag ? { touchAction: 'none', cursor: 'grab' } : {}) },
      }
    }

    function render(node: CardNode): VNode | string {
      if (typeof node === 'string')
        return node
      const { listeners, cursor } = interactionOf(node)
      const interactive = Object.keys(listeners).length > 0
      // The tags of the app draw through its own components, so a card script looks like every other card. A wrapper
      // takes their events, as any other element does.
      if (node.tag === 'card') {
        const tone = isCardTone(node.attrs.tone) ? node.attrs.tone : undefined
        const frame = drawCardFrame({ title: node.attrs.title, icon: node.attrs.icon, subtitle: node.attrs.subtitle, tone }, { body: [h('div', { class: 'flex flex-col gap-2 px-1 pb-1' }, node.children.map(render))] }) as VNode
        return interactive ? h('div', { ...listeners, style: cursor }, [frame]) : frame
      }
      if (node.tag === 'icon') {
        const icon = h(TablerIcon, { name: node.attrs.name, style: node.style })
        return interactive ? h('span', { ...listeners, style: { display: 'inline-flex', ...cursor } }, [icon]) : icon
      }
      // A field of a locked card shows its text and takes none.
      const field = node.tag === 'input' || node.tag === 'textarea'
      const locked = field && props.disabled ? { disabled: true } : {}
      return h(node.tag, { ...node.attrs, ...listeners, ...locked, style: { ...cursor, ...node.style } }, node.children.map(render))
    }

    // A card without the frame of the app gets the plain frame, so every card of the chat has the same surface.
    return () => props.node.tag === 'card' ? render(props.node) : drawCardFrame({}, { body: [h('div', { class: 'px-1 py-1' }, [render(props.node)])] })
  },
})
