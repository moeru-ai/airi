import { SEARCH_ICONS_TOOL_NAME } from '../../tools/search-icons'
import { CARD_TONES, isCardTone } from '../cards/tones'

/**
 * The elements that a card script draws. `view` returns them as plain objects, made with `h(tag, props, ...children)`,
 * and the host builds HTML and SVG from them. The script never touches the page: the host reads only the tags, the
 * attributes, and the styles of the allow-lists below, and it turns the event props into calls of `on`.
 */
export type CardNode = string | CardElement

/** One element of a card, as the host draws it. */
export interface CardElement {
  tag: string
  /** Attributes of the allow-list, as text. The ids of the card carry its prefix. */
  attrs: Record<string, string>
  /** CSS properties in kebab case. */
  style: Record<string, string>
  /** The events that the element sends to `on`, by kind: a press, a drag, a pinch, or typing in a field. */
  events: { press?: string, drag?: string, zoom?: string, input?: string }
  /** The value that a press sends with its event. */
  value?: unknown
  children: CardNode[]
}

/** What the host reads from the return value of `view`: the element, and what it left out and why. */
export interface CardNodeReading {
  node?: CardElement
  problems: string[]
}

/** Tags for layout and text. */
const HTML_TAGS = new Set([
  'div',
  'span',
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'strong',
  'em',
  'b',
  'i',
  's',
  'u',
  'small',
  'code',
  'pre',
  'blockquote',
  'ul',
  'ol',
  'li',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'button',
  'label',
  'progress',
  'meter',
  'hr',
  'br',
  'section',
  'header',
  'footer',
  'figure',
  'figcaption',
  'input',
  'textarea',
])

/** Tags for drawing. */
const SVG_TAGS = new Set([
  'svg',
  'g',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'defs',
  'linearGradient',
  'radialGradient',
  'stop',
  'clipPath',
  'title',
])

/**
 * Tags of the app itself. `card` draws the frame of every card of the chat: its surface, and a head with an icon, a
 * title, a subtitle, and a tone. `icon` draws a Tabler icon by name.
 */
const APP_TAGS = new Set(['card', 'icon'])
const APP_ATTRIBUTES: Record<string, ReadonlySet<string>> = {
  card: new Set(['title', 'subtitle', 'icon', 'tone', 'redraw']),
  icon: new Set(['name']),
}
/** How often a card draws again while it shows, to count time from `Date` without storing anything. */
const REDRAWS = new Set(['second', 'minute'])
/** A Tabler icon name. */
const ICON_NAME = /^[a-z0-9-]+$/

/** Attributes of HTML tags. `value`, `min`, and `max` belong to `progress` and `meter`, where `value` is no event value. */
const HTML_ATTRIBUTES = new Set(['title', 'role', 'colspan', 'rowspan'])
const METER_ATTRIBUTES = new Set(['value', 'min', 'max', 'low', 'high', 'optimum'])
/** Attributes of the fields that the owner types in. `value` is the text that the field shows. */
const FIELD_ATTRIBUTES = new Set(['type', 'placeholder', 'min', 'max', 'step', 'rows'])
/** The kinds of `input` that a card draws: fields of text and a slider, and no file, color, or other picker. */
const FIELD_TYPES = new Set(['text', 'number', 'search', 'date', 'time', 'range'])

/** Attributes of SVG tags: geometry, paint, text, and gradients. The keys are their names in SVG. */
const SVG_ATTRIBUTES = new Set([
  'viewBox',
  'preserveAspectRatio',
  'width',
  'height',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'fx',
  'fy',
  'd',
  'points',
  'transform',
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-dasharray',
  'stroke-dashoffset',
  'opacity',
  'clip-path',
  'clip-rule',
  'clipPathUnits',
  'vector-effect',
  'paint-order',
  'text-anchor',
  'dominant-baseline',
  'font-size',
  'font-weight',
  'font-family',
  'letter-spacing',
  'offset',
  'stop-color',
  'stop-opacity',
  'gradientUnits',
  'gradientTransform',
  'spreadMethod',
  'id',
  'role',
  'pointer-events',
])

/** Each attribute by its name without case and dashes, so `strokeWidth` and `stroke-width` both find `stroke-width`. */
const SVG_ATTRIBUTE_NAMES = new Map([...SVG_ATTRIBUTES].map(name => [name.replaceAll('-', '').toLowerCase(), name]))

/** CSS properties whose numbers have no unit. Every other number is in pixels. */
const UNITLESS = new Set(['opacity', 'z-index', 'flex', 'flex-grow', 'flex-shrink', 'font-weight', 'line-height', 'order', 'zoom', 'aspect-ratio', 'fill-opacity', 'stroke-opacity', 'grid-row', 'grid-column', 'grid-row-start', 'grid-row-end', 'grid-column-start', 'grid-column-end'])

/** A reference to an element of the card, such as `url(#shade)` for a gradient or a clip path. */
const LOCAL_REFERENCE = /url\(\s*(['"]?)#[\w-]+\1\s*\)/gi

/**
 * Text of a CSS value that could load from the network or run code. Every CSS function that takes a URL counts, with or
 * without a vendor prefix, and so does a backslash, because a CSS escape can spell any of them, for example `u\rl(`.
 */
const UNSAFE_CSS = /\\|(?:-[a-z]+-)?(?:url|src|image|image-set|cross-fade|element|paint)\s*\(|expression\s*\(|javascript:|@import|behavior\s*:/i

/** A URL in a CSS value as the browser reads it. Only a local reference passes. */
const PARSED_URL = /url\(\s*(?!['"]?#)/i

/**
 * Reads a CSS value as the browser does, on an element outside the page, so no request goes out. Undefined without a
 * page, for example in a test in Node, where the text check alone decides.
 */
const parsingStyle = typeof document === 'undefined' ? undefined : document.createElement('div').style

/** Whether the browser reads a value of a property as a URL that loads from outside the card. */
function loadsAsParsed(property: string, text: string) {
  if (!parsingStyle)
    return false
  parsingStyle.setProperty(property, text)
  const parsed = parsingStyle.getPropertyValue(property)
  parsingStyle.removeProperty(property)
  return PARSED_URL.test(parsed)
}

/**
 * Props that scripts write from habit and that change nothing on the card, for example the `key` of a React list. They
 * drop without a problem, so a proposal does not fail over them.
 */
const IGNORED_PROP = /^(?:key|ref|data-.+)$/

/** Accessibility attributes pass on every tag. */
const ARIA_PROP = /^aria-[a-z]+$/

/** The props that are no attribute: the style, the events, and the value of a press. */
const EVENT_PROPS = { onPress: 'press', onDrag: 'drag', onZoom: 'zoom', onInput: 'input' } as const

/**
 * A card draws in one bubble. The limits stop a script that returns a huge tree before the page tries to draw it.
 */
const LIMITS = { nodes: 4000, depth: 48, text: 4000, attribute: 12000 }

/**
 * Reads the return value of `view` into elements that the host can draw. Every tag, attribute, and style outside the
 * allow-lists drops, with a problem that says what dropped, so the check of a recipe can tell the model. The ids of the
 * card get `idPrefix`, so the gradients of two cards on one page never meet.
 *
 * @example
 * readCardNode({ tag: 'div', props: { style: { gap: 8 } }, children: ['Hi'] }, 'c1')
 * // => { node: { tag: 'div', attrs: {}, style: { gap: '8px' }, events: {}, children: ['Hi'] }, problems: [] }
 */
export function readCardNode(raw: unknown, idPrefix: string): CardNodeReading {
  const problems: string[] = []
  let count = 0

  /**
   * Checks a value that the browser reads as CSS: a style, or an attribute of SVG, which SVG reads as a CSS value too.
   * `property` names it for the browser. A text attribute of HTML, such as a title, is no CSS and passes as text.
   */
  function value(text: string, where: string, property?: string): string | undefined {
    if (property !== undefined && (UNSAFE_CSS.test(text.replace(LOCAL_REFERENCE, '')) || loadsAsParsed(property, text))) {
      problems.push(`${where} drops: it loads from outside the card or runs code. Use local values, and \`url(#id)\` only for a gradient or a clip path.`)
      return undefined
    }
    // The ids of the card carry its prefix, and so do its references to them.
    return text.replace(/url\(\s*(['"]?)#([\w-]+)\1\s*\)/g, (_, __, id: string) => `url(#${idPrefix}-${id})`)
  }

  function readStyle(style: unknown, tag: string): Record<string, string> {
    if (style === undefined || style === null)
      return {}
    if (typeof style !== 'object' || Array.isArray(style)) {
      problems.push(`The style of <${tag}> drops: it must be an object of CSS properties, for example { gap: 8 }.`)
      return {}
    }
    const read: Record<string, string> = {}
    for (const [key, entry] of Object.entries(style)) {
      // A script writes a property in camel case, as React does, and `WebkitMask` becomes `-webkit-mask`. A custom
      // property keeps its name.
      const property = key.startsWith('--') ? key : key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)
      if (typeof entry === 'number' && Number.isFinite(entry)) {
        read[property] = UNITLESS.has(property) || property.startsWith('--') ? String(entry) : `${entry}px`
        continue
      }
      if (typeof entry !== 'string') {
        problems.push(`The style "${key}" of <${tag}> drops: a style value is a string or a number.`)
        continue
      }
      const text = value(entry, `The style "${key}" of <${tag}>`, property)
      if (text !== undefined)
        read[property] = text
    }
    return read
  }

  function readNode(node: unknown, depth: number): CardNode | undefined {
    if (typeof node === 'string')
      return node.slice(0, LIMITS.text)
    if (typeof node === 'number' && Number.isFinite(node))
      return String(node)
    if (node === null || node === undefined || node === false || node === true)
      return undefined
    if (++count > LIMITS.nodes) {
      if (count === LIMITS.nodes + 1)
        problems.push(`The card has more than ${LIMITS.nodes} elements. The rest drop.`)
      return undefined
    }
    if (depth > LIMITS.depth) {
      problems.push(`The elements nest deeper than ${LIMITS.depth} levels. The deeper ones drop.`)
      return undefined
    }
    if (typeof node !== 'object' || Array.isArray(node) || typeof (node as { tag?: unknown }).tag !== 'string') {
      problems.push('A child drops: a child is an element made with h(tag, props, ...children), a string, or a number.')
      return undefined
    }
    const { tag, props, children } = node as { tag: string, props?: unknown, children?: unknown }
    const svg = SVG_TAGS.has(tag)
    const app = APP_TAGS.has(tag)
    if (!svg && !app && !HTML_TAGS.has(tag)) {
      problems.push(`<${tag}> drops: the tag is not in the lists of HTML and SVG tags that a card draws.`)
      return undefined
    }
    const element: CardElement = { tag, attrs: {}, style: {}, events: {}, children: [] }
    const entries = props && typeof props === 'object' && !Array.isArray(props) ? Object.entries(props) : []
    for (const [key, entry] of entries) {
      if (key === 'style') {
        element.style = readStyle(entry, tag)
        continue
      }
      if (key in EVENT_PROPS) {
        if (typeof entry === 'string' && entry)
          element.events[EVENT_PROPS[key as keyof typeof EVENT_PROPS]] = entry
        else
          problems.push(`${key} of <${tag}> drops: it names the event that \`on\` receives, as a string.`)
        continue
      }
      if (IGNORED_PROP.test(key))
        continue
      if (app && APP_ATTRIBUTES[tag]!.has(key)) {
        const text = typeof entry === 'string' ? entry.trim() : ''
        if ((key === 'icon' || key === 'name') && !ICON_NAME.test(text))
          problems.push(`The ${key} "${String(entry)}" of <${tag}> drops: it must be a Tabler icon name in lowercase words with dashes.`)
        else if (key === 'tone' && !isCardTone(text))
          problems.push(`The tone "${String(entry)}" of <card> drops: use one of ${CARD_TONES.join(', ')}.`)
        else if (key === 'redraw' && !REDRAWS.has(text))
          problems.push(`The redraw "${String(entry)}" of <card> drops: use one of ${[...REDRAWS].join(', ')}.`)
        else if (text)
          element.attrs[key] = text.slice(0, 200)
        continue
      }
      if (ARIA_PROP.test(key) && (typeof entry === 'string' || typeof entry === 'number')) {
        element.attrs[key] = String(entry)
        continue
      }
      const field = tag === 'input' || tag === 'textarea'
      if (field && FIELD_ATTRIBUTES.has(key)) {
        if (key === 'type' && !FIELD_TYPES.has(String(entry)))
          problems.push(`The type "${String(entry)}" of <input> drops: use one of ${[...FIELD_TYPES].join(', ')}.`)
        else if (typeof entry === 'string' || (typeof entry === 'number' && Number.isFinite(entry)))
          element.attrs[key] = String(entry).slice(0, LIMITS.attribute)
        continue
      }
      // On a field, `value` is the text that it shows. On a meter, it is the reading. On every other element, it is what a
      // press sends.
      if (key === 'value' && field) {
        element.attrs.value = typeof entry === 'string' || typeof entry === 'number' ? String(entry).slice(0, LIMITS.attribute) : ''
        continue
      }
      if (key === 'value' && tag !== 'progress' && tag !== 'meter') {
        element.value = entry
        continue
      }
      const name = svg ? SVG_ATTRIBUTE_NAMES.get(key.replaceAll('-', '').toLowerCase()) : key
      const allowed = svg
        ? name !== undefined
        : HTML_ATTRIBUTES.has(key) || ((tag === 'progress' || tag === 'meter') && METER_ATTRIBUTES.has(key))
      if (!allowed || name === undefined) {
        problems.push(`The attribute "${key}" of <${tag}> drops: a card takes \`style\`, the event props, \`value\`, and the geometry and paint attributes of SVG.`)
        continue
      }
      if (typeof entry !== 'string' && (typeof entry !== 'number' || !Number.isFinite(entry))) {
        problems.push(`The attribute "${key}" of <${tag}> drops: its value must be a string or a number.`)
        continue
      }
      const text = value(String(entry).slice(0, LIMITS.attribute), `The attribute "${key}" of <${tag}>`, svg ? name : undefined)
      if (text !== undefined)
        element.attrs[name] = name === 'id' ? `${idPrefix}-${text}` : text
    }
    const list = Array.isArray(children) ? children.flat(Infinity) : children === undefined ? [] : [children]
    for (const child of list) {
      const read = readNode(child, depth + 1)
      if (read !== undefined)
        element.children.push(read)
    }
    return element
  }

  if (typeof raw === 'string')
    return { problems: ['`view` returned a string. It must return an element made with h(tag, props, ...children).'] }
  const node = readNode(raw, 0)
  if (node === undefined || typeof node === 'string')
    return { problems: problems.length ? problems : ['`view` returned no element. It must return an element made with h(tag, props, ...children).'] }
  return { node, problems }
}

/** How a card script draws, for the model that writes one, so the model writes only what the host draws. */
export function cardElementsPrompt() {
  return [
    '## Card elements',
    '',
    '`view` returns one element made with `h(tag, props, ...children)`. `h` exists in every card script. A child is an element, a string, or a number. null, false, and arrays of children work too.',
    `- Start the card with \`h('card', { title, icon, subtitle, tone }, ...children)\`. It draws the frame that every card of the chat has: a head with a Tabler icon, the title, and a short subtitle, colored by the theme or by tone (${CARD_TONES.join(', ')}). A card without it gets the plain frame. Name only icons that \`${SEARCH_ICONS_TOOL_NAME}\` found.`,
    '- Draw with SVG what the card is about when it has a look, for example a board, a map, a chart, a flag, or a shape. Do not describe it in words. Let a board or a drawing take the width of the card.',
    `- \`h('icon', { name, style })\` draws a Tabler icon by name, for example in a button or a list row.`,
    '- Buttons, headings, paragraphs, small text, and tables already have the look of the app. Style only what the layout needs, and keep the frame: no own border, shadow, or background on the outer element.',
    '- Mark a group or a cell with a fill of `var(--surface)` and a radius, not with a border. A line is for a board or a chart, for example the grid of a game.',
    '- In a drawing, give each label its own room. Keep text off the shapes that it does not name, and fit the viewBox to what you draw.',
    `- HTML tags for layout and text: ${[...HTML_TAGS].join(', ')}.`,
    `- SVG tags for drawing: ${[...SVG_TAGS].join(', ')}. An svg needs a viewBox. Draw a board, a chart, or a shape with them.`,
    `- props.style is an object of CSS properties, for example { display: 'grid', gap: 8, color: 'var(--muted)' }. A number is in pixels, except for unitless properties such as opacity.`,
    '- The colors of the app follow its theme and dark mode: var(--text), var(--muted), var(--line), var(--surface), var(--accent), var(--accent-soft), and var(--on-accent) for text on var(--accent). Use them instead of fixed colors for text and surfaces.',
    `- Other props are SVG attributes: ${[...SVG_ATTRIBUTES].join(', ')}. HTML elements take only ${[...HTML_ATTRIBUTES].join(', ')}, and progress and meter also take value, min, and max.`,
    '- Events: `onPress: "name"` on any element sends `{ name, value }` to `on` at a press, with the `value` prop of the element. A press inside another element with `onPress` sends only the event of the inner one. `onDrag: "name"` sends `{ name, value: { phase: "move", dx, dy } }` in pixels on each frame of a drag, and `{ phase: "end" }` at the release. `onZoom: "name"` sends `{ name, value: { phase: "move", scale } }` on a pinch, and `{ phase: "end" }` after it.',
    `- Fields: \`h('input', { type, value, placeholder, onInput: 'name' })\` with a type of ${[...FIELD_TYPES].join(', ')}, or \`h('textarea', { value, rows, onInput: 'name' })\`. \`onInput\` sends \`{ name, value: text }\` as the owner types, and the card stores the state when the field loses focus or the owner presses Enter. Keep the text in the state, and show it as \`value\`. The type "range" is a slider, with \`min\`, \`max\`, and \`step\`, and its text is the number. Use it for a level that the owner sets.`,
    `- \`Date\` gives the time now, so \`view\` can count the time to a date. The card draws again each time it shows. To show time that passes, keep the start or the end in the state, count the rest from \`Date\` in \`view\`, and set \`redraw\` on the card to ${[...REDRAWS].join(' or ')}. It draws again while it shows and stores nothing. Use a wake only for a moment that changes the state, for example the end of a timer.`,
    '- No class names, no links, no images from the web, and no url() except `url(#id)` for a gradient or a clip path.',
  ].join('\n')
}

/** The elements that show without a text of their own. */
const DRAWN_TAGS = new Set(['button', 'input', 'textarea', 'progress', 'meter', 'svg', 'icon'])

/**
 * What a card draws, in lines for the model, which does not see the card: its texts, and its controls with the events
 * that they send.
 */
export function describeCardNode(node: CardNode): string {
  const lines: string[] = []
  const textOf = (child: CardNode): string => typeof child === 'string' ? child : child.children.map(textOf).filter(Boolean).join(' ')
  function walk(child: CardNode) {
    if (typeof child === 'string') {
      lines.push(child)
      return
    }
    const events = Object.entries(child.events).map(([event, name]) => `${event} "${name}"`)
    if (DRAWN_TAGS.has(child.tag) || events.length) {
      const text = [child.attrs.type, child.attrs.name, child.attrs.value, textOf(child)].filter(Boolean).join(' ')
      lines.push(`<${[child.tag, ...events].join(' ')}>${text ? ` ${text}` : ''}`)
      return
    }
    lines.push(...[child.attrs.title, child.attrs.subtitle].filter((text): text is string => Boolean(text)))
    child.children.forEach(walk)
  }
  walk(node)
  return lines.join('\n')
}
