import type { ElementNode } from '@openuidev/lang-core'
import type { VNodeChild } from 'vue'

import { createLibrary, defineComponent } from '@openuidev/lang-core'
import { h } from 'vue'
import { z } from 'zod'

import CardBoard from './parts/card-board.vue'
import CardButton from './parts/card-button.vue'
import CardFile from './parts/card-file.vue'
import CardFitValue from './parts/card-fit-value.vue'
import CardFold from './parts/card-fold.vue'
import CardInput from './parts/card-input.vue'
import CardLine from './parts/card-line.vue'
import CardPages from './parts/card-pages.vue'
import CardSuggestion from './parts/card-suggestion.vue'
import CardTable from './parts/card-table.vue'
import CardTabs from './parts/card-tabs.vue'
import CardTray from './parts/card-tray.vue'

import { SEARCH_ICONS_TOOL_NAME } from '../../tools/search-icons'
import { TablerIcon } from '../tabler-icons'
import { cardHeadClasses, cardIconSquareClasses, cardListLineClasses, cardSurfaceClasses, cardTitleClasses, cardWatermarkClasses } from './classes'

// The parts that a model can use in a card. A part holds its own look, and the program only arranges parts and writes
// their values. Pages, Tabs, Fold, a long Table, Suggestions, and Input keep their own state, so they are components.

function iconOf(name: string | undefined, extra: string) {
  return name ? h(TablerIcon, { name, class: extra }) : null
}

/** As in the web search widget, only a web page becomes a link. Another scheme leaves the part without a link. */
function webUrl(url: string | undefined) {
  return url && /^https?:\/\//i.test(url) ? url : undefined
}

/** Whether a value is a part as OpenUI evaluates it. */
export function isPartNode(value: unknown): value is ElementNode {
  if (value === null || typeof value !== 'object')
    return false
  const node = value as Partial<ElementNode>
  return node.type === 'element' && typeof node.typeName === 'string' && node.props !== null && typeof node.props === 'object'
}

/** Draws one part from its checked values. `draw` draws the parts nested in it. */
type DrawPart = (props: Record<string, unknown>, draw: (value: unknown) => VNodeChild) => VNodeChild

/**
 * The data fields of each part. A field that holds nested parts holds a list of the parts that its schema names. Each
 * nested part checks its own fields.
 */
const partDataSchemas = new Map<string, z.ZodObject>()
/** The part that each `ref` schema stands for, so a field that holds nested parts knows their names. */
const partNamesOfRefs = new Map<unknown, string>()

/**
 * The check of one item of a field that holds nested parts: one of the parts that the field's schema names, or `null`
 * for a missing value. OpenUI draws nothing for plain data in that place and reports nothing.
 */
function nestedPartOf(field: z.ZodType) {
  const element = field instanceof z.ZodArray ? field.element : field
  const names = (element instanceof z.ZodUnion ? element.options : [element]).flatMap((option) => {
    const name = partNamesOfRefs.get(option)
    return name ? [name] : []
  })
  return z.custom(
    value => value === null || (isPartNode(value) && names.includes(value.typeName)),
    `must be ${names.join(' or ')}, not plain data or another part. Turn each data item into a part with @Each.`,
  )
}

/**
 * The first problem of the values of a part, or undefined when they fit. The values can come from data, so the schema
 * types alone do not hold them. OpenUI writes `null` for a missing value, which counts as an absent field.
 */
export function partProblem(name: string, props: Record<string, unknown>) {
  const schema = partDataSchemas.get(name)
  if (!schema)
    return `${name} is not a part of the card catalog.`
  const parsed = schema.safeParse(Object.fromEntries(Object.entries(props).filter(([, value]) => value !== null)))
  if (parsed.success)
    return undefined
  const issue = parsed.error.issues[0]
  return `${name}${issue?.path.length ? ` ${issue.path.join('.')}` : ''}: ${issue?.message ?? 'invalid value'}`
}

/**
 * Defines a part from its schema and its drawing. The drawing gets the values of the program, typed by the schema. A
 * card checks the values of every part before it draws, so the drawing can trust them.
 */
function definePart<T extends z.ZodObject>(config: {
  name: string
  description: string
  props: T
  /** The fields that hold nested parts. Each of them holds a list of the parts that its schema names. */
  slots?: string[]
  render: (props: z.infer<T>, draw: (value: unknown) => VNodeChild) => VNodeChild
}) {
  partDataSchemas.set(config.name, z.object(Object.fromEntries(Object.entries(config.props.shape)
    .map(([key, field]) => [key, config.slots?.includes(key) ? z.array(nestedPartOf(field as z.ZodType)) : field]))))
  // A field of nested parts can hold null for a missing part, for example from a condition. It draws nothing, so the
  // drawing gets the parts only.
  const component: DrawPart = (props, draw) => config.render({
    ...props,
    ...Object.fromEntries((config.slots ?? []).map(slot => [slot, (props[slot] as unknown[]).filter(item => item !== null)])),
  } as z.infer<T>, draw)
  const part = defineComponent({ name: config.name, description: config.description, props: config.props, component })
  partNamesOfRefs.set(part.ref, config.name)
  return part
}

const mutedText = 'text-neutral-500 dark:text-neutral-400'
const bodyText = 'text-neutral-700 dark:text-neutral-200'
const strongText = 'text-neutral-900 dark:text-white'
/** A tinted cell, for a Stat. The card is 16px round with 8px padding, so a cell is 8px round. */
const tintedCell = ['rounded-lg px-2.5 py-2', 'bg-primary-50 dark:bg-primary-950/55']
/** A neutral cell, for a part in a Grid. */
const neutralCell = ['rounded-lg px-2.5 py-2', 'bg-neutral-50 dark:bg-white/4']

/**
 * Draws parts below each other. Rows next to each other form one list: a thin line parts two rows, and a row has no
 * cell, so its text gets the width of the card. The approval card draws its units the same way.
 */
function drawParts(children: readonly unknown[], draw: (node: unknown) => VNodeChild): VNodeChild[] {
  const runs: Array<{ rows: unknown[] } | { part: unknown }> = []
  for (const child of children) {
    const last = runs.at(-1)
    if (isPartNode(child) && child.typeName === 'Row' && last && 'rows' in last)
      last.rows.push(child)
    else if (isPartNode(child) && child.typeName === 'Row')
      runs.push({ rows: [child] })
    else
      runs.push({ part: child })
  }
  return runs.map(run => 'rows' in run
    ? h('div', { class: ['flex flex-col'] }, run.rows.map((row, index) => h('div', {
        class: index > 0 ? ['mt-2 border-t pt-2', cardListLineClasses] : [],
      }, [draw(row)])))
    : draw(run.part))
}

/** The nested parts of a part that its owner draws itself. OpenUI writes null for a missing part. */
function partsIn(value: unknown) {
  return Array.isArray(value) ? value.filter(isPartNode) : []
}

/**
 * A small label in the tone of the card, for a Tag and for the tags of a Row. The card is 16px round, its cells 8px, and
 * its small parts 6px, so a tag is 6px round. The label is a bubble, so its text takes the tone too.
 */
const tagClasses = ['shrink-0 rounded-md px-1.5 text-[11px] leading-4.5', 'bg-primary-50 text-primary-700 dark:bg-primary-950/55 dark:text-primary-300']

const Tag = definePart({
  name: 'Tag',
  description: 'A small label, for example a state or a category. Write the state as words.',
  props: z.object({ text: z.string() }),
  // In a column, a Tag keeps its own width.
  render: props => h('span', { class: ['self-start', ...tagClasses] }, props.text),
})

const Row = definePart({
  name: 'Row',
  description: `One item with its own title: small gray details under it, an icon, tags, and a link, for example an issue or a message. Several items with the same fields read better as a Table. The icon is a Tabler icon name that \`${SEARCH_ICONS_TOOL_NAME}\` found.`,
  props: z.object({
    title: z.string(),
    details: z.array(z.string()).optional(),
    icon: z.string().optional(),
    tags: z.array(z.string()).optional(),
    url: z.string().optional(),
  }),
  render: (props) => {
    const href = webUrl(props.url)
    const details = (props.details ?? []).filter(detail => detail !== '')
    return h(href ? 'a' : 'div', {
      href,
      target: href ? '_blank' : undefined,
      rel: href ? 'noopener noreferrer' : undefined,
      class: [
        'flex items-start gap-2 outline-none',
        // A link row lights up across the width of the card, out to the padding of the card body.
        href ? '-m-2 rounded-lg p-2 transition-colors duration-200 hover:bg-primary-50 dark:hover:bg-primary-950/55 focus-visible:ring-2 focus-visible:ring-primary-400/60' : '',
      ],
    }, [
      iconOf(props.icon, 'mt-0.5 shrink-0 text-sm text-primary-500 dark:text-primary-400'),
      h('span', { class: ['min-w-0 flex flex-1 flex-col'] }, [
        h('span', { class: ['flex flex-wrap items-center gap-1.5'] }, [
          h('span', { class: ['min-w-0 break-words text-xs font-medium', 'text-neutral-800 dark:text-neutral-100'] }, props.title),
          ...(props.tags ?? []).map(tag => h('span', { class: tagClasses }, tag)),
        ]),
        details.length > 0
          ? h('span', { class: ['flex flex-wrap gap-x-2 text-[11px]', mutedText] }, details.map(detail => h('span', { class: ['min-w-0 break-words'] }, detail)))
          : null,
      ]),
    ])
  },
})

const Stat = definePart({
  name: 'Stat',
  description: `One large value with its unit, a label, and an icon, for a number that matters. The icon is a Tabler icon name that \`${SEARCH_ICONS_TOOL_NAME}\` found.`,
  props: z.object({
    value: z.union([z.string(), z.number()]),
    label: z.string().optional(),
    unit: z.string().optional(),
    icon: z.string().optional(),
  }),
  render: props => h('div', { class: ['flex flex-col gap-0.5', ...tintedCell] }, [
    props.label || props.icon
      ? h('span', { class: ['flex items-center gap-1 text-[11px]', mutedText] }, [
          iconOf(props.icon, 'shrink-0 text-[13px] text-primary-500 dark:text-primary-400'),
          props.label ? h('span', { class: ['min-w-0 truncate'] }, props.label) : null,
        ])
      : null,
    // The line keeps the height of 20px text while a long value shrinks, so the cells of a row stay level.
    h(CardFitValue, {
      value: String(props.value),
      unit: props.unit,
      maxSize: 20,
      minSize: 14,
      valueClass: ['font-semibold leading-7 tracking-tight tabular-nums', strongText],
      unitClass: ['text-[11px]', mutedText],
      gapClass: 'gap-0.5',
    }),
  ]),
})

const Fact = definePart({
  name: 'Fact',
  description: 'One label and its value, with an optional Tabler icon. Use it only inside Facts.',
  props: z.object({ label: z.string(), value: z.union([z.string(), z.number(), z.boolean()]), icon: z.string().optional() }),
  // A label keeps its words. A value that does not fit beside it goes below, from the start of the label, and a short
  // one stays at the end of its line. The icon sits in the start padding, 14px wide with a gap of 8px.
  render: props => h('div', { class: ['relative flex flex-wrap items-baseline gap-x-3 gap-y-0.5', props.icon ? 'ps-5.5' : ''] }, [
    h('dt', { class: ['shrink-0 whitespace-nowrap', mutedText] }, [
      iconOf(props.icon, 'absolute start-0 top-0.5 text-sm text-primary-500 dark:text-primary-400'),
      props.label,
    ]),
    h('dd', { class: ['m-0 ms-auto min-w-0 max-w-full break-words font-medium tabular-nums', 'text-neutral-800 dark:text-neutral-100'] }, String(props.value)),
  ]),
})

const Facts = definePart({
  name: 'Facts',
  description: 'Labels and their values, one on each line, for the fields of one item.',
  props: z.object({ items: z.array(Fact.ref) }),
  slots: ['items'],
  render: (props, draw) => h('dl', { class: ['m-0 flex flex-col gap-1.5 px-1 text-xs'] }, props.items.map(item => draw(item))),
})

const Col = definePart({
  name: 'Col',
  description: 'One column of a Table: its label and its values from top to bottom. `data.items.price` gives the values of every item. Use it only inside Table.',
  props: z.object({ label: z.string(), values: z.array(z.union([z.string(), z.number(), z.boolean()]).nullable()) }),
  // A Table draws its columns itself, cell by cell.
  render: () => null,
})

const Table = definePart({
  name: 'Table',
  description: 'Rows and columns, for several items with the same fields or for a comparison. Write it column by column. For a long table, `shown` rows show first, and a button shows the rest.',
  props: z.object({ columns: z.array(Col.ref), shown: z.number().optional() }),
  slots: ['columns'],
  render: props => h(CardTable, { columns: props.columns.map(column => column.props), shown: props.shown }),
})

const Bar = definePart({
  name: 'Bar',
  description: 'One label and its amount. Use it only inside Bars.',
  props: z.object({ label: z.string(), value: z.number() }),
  // Bars draws each bar against the largest amount.
  render: () => null,
})

const Bars = definePart({
  name: 'Bars',
  description: 'Horizontal bars that compare amounts of one unit. The largest amount fills its bar.',
  props: z.object({ bars: z.array(Bar.ref), unit: z.string().optional() }),
  slots: ['bars'],
  render: (props) => {
    const bars = props.bars.map(bar => bar.props)
    const largest = Math.max(0, ...bars.map(bar => bar.value))
    return h('div', { class: ['grid grid-cols-[minmax(3.5rem,max-content)_1fr_max-content] items-center gap-x-2 gap-y-1.5 px-1 text-[11px]'] }, bars.flatMap(bar => [
      h('span', { class: ['min-w-0 truncate', bodyText] }, bar.label),
      h('span', { class: ['h-2 overflow-hidden rounded-full', 'bg-primary-50 dark:bg-primary-950/55'] }, h('span', {
        class: ['block h-full rounded-full', 'bg-gradient-to-r from-primary-300 to-primary-500 dark:from-primary-600 dark:to-primary-400'],
        style: { width: `${largest > 0 ? Math.max(0, bar.value) / largest * 100 : 0}%` },
      })),
      h('span', { class: ['font-medium tabular-nums', 'text-neutral-800 dark:text-neutral-100'] }, props.unit ? `${bar.value} ${props.unit}` : String(bar.value)),
    ]))
  },
})

const Point = definePart({
  name: 'Point',
  description: 'One label on the line and its value, for example a day and its temperature. Use it only inside Line.',
  props: z.object({ label: z.string(), value: z.number() }),
  // Line draws its points as one line.
  render: () => null,
})

const Line = definePart({
  name: 'Line',
  description: 'A line of values in order, for a change over time. The axis shows the first and the last label, and the last value stands above the line.',
  props: z.object({ points: z.array(Point.ref), unit: z.string().optional() }),
  slots: ['points'],
  render: props => h(CardLine, { points: props.points.map(point => point.props), unit: props.unit }),
})

const Progress = definePart({
  name: 'Progress',
  description: 'One value against its limit, for example a quota or a step count. The bar shows how full it is.',
  props: z.object({ label: z.string(), value: z.number(), max: z.number(), unit: z.string().optional() }),
  render: (props) => {
    const share = props.max > 0 ? Math.min(1, Math.max(0, props.value / props.max)) : 0
    return h('div', { class: ['flex flex-col gap-1.5 px-1 text-xs'] }, [
      h('span', { class: ['flex items-baseline justify-between gap-2'] }, [
        h('span', { class: ['min-w-0 truncate', bodyText] }, props.label),
        h('span', { class: ['shrink-0 tabular-nums', mutedText] }, [
          h('span', { class: ['font-semibold', strongText] }, String(props.value)),
          ` / ${props.max}${props.unit ? ` ${props.unit}` : ''}`,
        ]),
      ]),
      h('span', { class: ['h-2 overflow-hidden rounded-full', 'bg-primary-50 dark:bg-primary-950/55'] }, h('span', {
        class: ['block h-full rounded-full', 'bg-gradient-to-r from-primary-300 to-primary-500 dark:from-primary-600 dark:to-primary-400'],
        style: { width: `${share * 100}%` },
      })),
    ])
  },
})

const Step = definePart({
  name: 'Step',
  description: 'One step of a Timeline: what happens, and small gray details such as the time or the place. Write a state as words. Use it only inside Timeline.',
  props: z.object({ title: z.string(), detail: z.string().optional() }),
  // The dot is 8px wide at 3px, so its center is at 7px. The 2px line starts at 6px, 4px under the dot, and runs to the
  // next one.
  render: props => h('li', { class: ['group relative pb-3 pl-5 last:pb-0'] }, [
    h('span', { 'class': ['absolute left-[3px] top-[5px] size-2 rounded-full', 'bg-primary-400 dark:bg-primary-500'], 'aria-hidden': 'true' }),
    h('span', { 'class': ['absolute bottom-0 left-1.5 top-[17px] w-0.5 rounded-full group-last:hidden', 'bg-primary-100 dark:bg-primary-900/60'], 'aria-hidden': 'true' }),
    h('span', { class: ['block text-xs font-medium', 'text-neutral-800 dark:text-neutral-100'] }, props.title),
    props.detail ? h('span', { class: ['block text-[11px]', mutedText] }, props.detail) : null,
  ]),
})

const Timeline = definePart({
  name: 'Timeline',
  description: 'Steps or events in order, for example a schedule, the steps of a recipe or a how-to, or a delivery.',
  props: z.object({ steps: z.array(Step.ref) }),
  slots: ['steps'],
  render: (props, draw) => h('ol', { class: ['m-0 list-none px-1'] }, props.steps.map(step => draw(step))),
})

const Text = definePart({
  name: 'Text',
  description: 'A sentence or a paragraph. Muted text is small and gray.',
  props: z.object({ text: z.string(), muted: z.boolean().optional() }),
  render: props => h('p', {
    class: ['m-0 px-1 whitespace-pre-wrap break-words', props.muted ? ['text-[11px]', mutedText] : ['text-xs', bodyText]],
  }, props.text),
})

const Code = definePart({
  name: 'Code',
  description: 'Text as it is, in a monospace block, for example a command output, a file, or a diff.',
  props: z.object({ text: z.string() }),
  render: props => h('pre', {
    class: ['m-0 overflow-x-auto rounded-lg px-2.5 py-2', 'whitespace-pre-wrap break-words font-mono text-[11px]', 'bg-neutral-800 text-neutral-100 dark:bg-neutral-950'],
  }, props.text),
})

const Image = definePart({
  name: 'Image',
  description: 'An image from a URL, with a short text that says what it shows.',
  props: z.object({ src: z.string(), alt: z.string().optional() }),
  render: props => h('img', {
    src: props.src,
    alt: props.alt ?? '',
    class: ['max-h-48 max-w-full self-start rounded-lg object-contain'],
  }),
})

/** The parts that sit side by side in a Grid. */
const boxed = [Stat.ref, Facts.ref, Table.ref, Bars.ref, Line.ref, Progress.ref, Code.ref, Image.ref] as const

const Grid = definePart({
  name: 'Grid',
  description: 'Places parts of the same kind side by side in cells of equal width, for example a few Stats. The cells wrap on a narrow screen.',
  props: z.object({ children: z.array(z.union(boxed)) }),
  slots: ['children'],
  // A Stat is a cell already. Every other part gets a neutral cell, so the cells of a row line up.
  render: (props, draw) => h('div', {
    class: ['grid grid-cols-[repeat(auto-fit,minmax(6.5rem,1fr))] gap-1.5'],
  }, props.children.map(child => isPartNode(child) && child.typeName === 'Stat' ? draw(child) : h('div', { class: neutralCell }, [draw(child)]))),
})

const Board = definePart({
  name: 'Board',
  description: 'A grid of cells, as rows of short texts: a game board, a field, or a month. A cell holds "black" or "white" for a stone, a text, or "". With lines, the cells sit on the crossings of lines. picked cells show a ring, and closed cells take no press. A press on another cell sends the event with { row, column } to the card script.',
  props: z.object({
    cells: z.array(z.array(z.string())),
    event: z.string().optional(),
    lines: z.boolean().optional(),
    picked: z.array(z.array(z.number())).optional(),
    closed: z.array(z.array(z.number())).optional(),
  }),
  render: props => h(CardBoard, { cells: props.cells, event: props.event, lines: props.lines, picked: props.picked, closed: props.closed }),
})

const Button = definePart({
  name: 'Button',
  description: 'A button that sends the event, with the value when it has one, to the card script.',
  props: z.object({ label: z.string(), event: z.string(), value: z.string().optional() }),
  render: props => h(CardButton, { label: props.label, event: props.event, value: props.value }),
})

const File = definePart({
  name: 'File',
  description: 'A file by the reference that a tool gave, with its name. The app shows it by its type: an image draws, a sound or a video plays, and any other file shows its name.',
  props: z.object({ reference: z.string(), name: z.string() }),
  render: props => h(CardFile, { reference: props.reference, name: props.name }),
})

const leaves = [...boxed, Row.ref, Tag.ref, Text.ref, Timeline.ref, Grid.ref, File.ref, Board.ref, Button.ref] as const

const Stack = definePart({
  name: 'Stack',
  description: 'Places parts below each other, for example the rows of a list.',
  props: z.object({ children: z.array(z.union(leaves)) }),
  slots: ['children'],
  render: (props, draw) => h('div', { class: ['flex flex-col gap-1.5'] }, drawParts(props.children, draw)),
})

/** The parts that fill a page, a tab, or a fold. */
const blocks = [...leaves, Stack.ref] as const

const Page = definePart({
  name: 'Page',
  description: `One page of Pages: its short title, for example the day, its parts, and an icon for the page, a Tabler icon name that \`${SEARCH_ICONS_TOOL_NAME}\` found. Use it only inside Pages.`,
  props: z.object({ title: z.string(), children: z.array(z.union(blocks)), icon: z.string().optional() }),
  slots: ['children'],
  // Pages draws its pages itself.
  render: () => null,
})

function isPage(child: unknown): child is ElementNode {
  return isPartNode(child) && child.typeName === 'Page'
}

/** A thin line in the tone beside the title of a page. It fades away from the title. */
function pageTitleLine(side: 'start' | 'end') {
  return h('span', {
    'aria-hidden': 'true',
    'class': ['h-px w-10 shrink-0 rounded-full', side === 'start' ? 'bg-gradient-to-l' : 'bg-gradient-to-r', 'from-primary-300 to-transparent dark:from-primary-600'],
  })
}

/**
 * The head of a page: its title in the middle, as the dots of the pages below, between two lines in the tone, and the
 * icon of the page in front of the title. Only the lines and the icon take the tone. The title is plain text, so it stays
 * neutral.
 */
function pageTitle(title: string, icon: string | undefined) {
  return h('div', { class: ['flex items-center justify-center gap-2 px-1'] }, [
    pageTitleLine('start'),
    h('span', { class: ['min-w-0 flex items-center gap-1.5'] }, [
      iconOf(icon, 'shrink-0 text-sm text-primary-500 dark:text-primary-400'),
      h('span', { class: ['min-w-0 text-center text-xs font-semibold', 'text-neutral-800 dark:text-neutral-100'] }, title),
    ]),
    pageTitleLine('end'),
  ])
}

const Pages = definePart({
  name: 'Pages',
  description: 'Pages that the owner flips one at a time with a swipe or the arrows, for example one day of a forecast or one option on each page. Each Page has a short title, an icon, and its parts.',
  props: z.object({ children: z.array(z.union([...blocks, Page.ref])) }),
  slots: ['children'],
  // The title of a Page is the head of its page, so it moves with the page.
  render: (props, draw) => h(CardPages, {
    // A child is one of several parts, so it is read as unknown and `isPage` tells a Page apart.
    pages: props.children.map((child: unknown) => isPage(child)
      ? h('div', { class: ['flex flex-col gap-2'] }, [
          pageTitle(String(child.props.title), typeof child.props.icon === 'string' ? child.props.icon : undefined),
          ...drawParts(partsIn(child.props.children), draw),
        ])
      : draw(child)),
  }),
})

const Tab = definePart({
  name: 'Tab',
  description: 'One view of Tabs: its short name and its parts. Use it only inside Tabs.',
  props: z.object({ label: z.string(), children: z.array(z.union(blocks)) }),
  slots: ['children'],
  // Tabs draws its tabs itself, one view at a time.
  render: () => null,
})

const Tabs = definePart({
  name: 'Tabs',
  description: 'Views of one subject under short names, for example today, tomorrow, and this week. The owner switches between them.',
  props: z.object({ tabs: z.array(Tab.ref) }),
  slots: ['tabs'],
  render: (props, draw) => h(CardTabs, {
    tabs: props.tabs.map(tab => ({
      label: String(tab.props.label),
      panel: h('div', { class: ['flex flex-col gap-2'] }, drawParts(partsIn(tab.props.children), draw)),
    })),
  }),
})

const Fold = definePart({
  name: 'Fold',
  description: 'Details that stay closed under a label until the owner opens them, for example the full list behind a summary.',
  props: z.object({ label: z.string(), children: z.array(z.union(blocks)) }),
  slots: ['children'],
  render: (props, draw) => h(CardFold, {
    label: props.label,
    content: h('div', { class: ['flex flex-col gap-2'] }, drawParts(props.children, draw)),
  }),
})

const Suggestion = definePart({
  name: 'Suggestion',
  description: 'One next message that the owner can send as it is, with one tap: a short label, and the message when it says more than the label. A message that needs the words of the owner is an Input. Use it only inside Suggestions.',
  props: z.object({ label: z.string(), message: z.string().optional() }),
  render: props => h(CardSuggestion, { label: props.label, message: props.message }),
})

const Suggestions = definePart({
  name: 'Suggestions',
  description: 'Buttons under the card for the next steps that the owner can take with one tap, for example to plan the next day. Put them last in the card.',
  props: z.object({ items: z.array(Suggestion.ref) }),
  slots: ['items'],
  render: (props, draw) => h('div', { class: ['flex flex-wrap gap-1.5'] }, props.items.map(item => draw(item))),
})

const Input = definePart({
  name: 'Input',
  description: 'A field with a send button, for something that only the owner knows, for example a date or a budget. The label says what to write. The message is the sentence that the owner sends, with {} where the words of the owner go.',
  props: z.object({ label: z.string(), message: z.string().optional() }),
  render: props => h(CardInput, { label: props.label, message: props.message }),
})

/**
 * The tones of a card, as hues of the theme palette. They are the hues of the Tailwind palettes of the same names. A
 * card with a tone sets `--chromatic-hue` on its subtree, so every theme color in it turns to the tone. See the
 * `model` option of `@proj-airi/unocss-preset-chromatic`.
 */
const TONES = ['sky', 'violet', 'lime', 'rose', 'amber'] as const
const TONE_HUES: Record<(typeof TONES)[number], number> = { sky: 237, violet: 293, lime: 131, rose: 16, amber: 70 }

/** The parts that only a reply card can use. A tool card shows the result of a call, and a tap sends nothing there. */
const REPLY_ONLY_PARTS: ReadonlySet<string> = new Set(['Suggestions', 'Suggestion', 'Input'])

/** Whether only a reply card can use the part of this name. */
export function isReplyOnlyPart(name: string) {
  return REPLY_ONLY_PARTS.has(name)
}

/** The parts that send events. Only a card script handles events, so the model does not write them. */
const SCRIPT_ONLY_PARTS: ReadonlySet<string> = new Set(['Board', 'Button'])

/** Whether only a card script can use the part of this name. */
export function isScriptOnlyPart(name: string) {
  return SCRIPT_ONLY_PARTS.has(name)
}

/** The parts of a Card that the tray at its bottom holds, wherever the program places them, in the order of the tray. */
const NEXT_STEP_PARTS = ['Suggestions', 'Input']

function isNextStep(child: unknown): child is ElementNode {
  return isPartNode(child) && NEXT_STEP_PARTS.includes(child.typeName)
}

function isHeadline(child: unknown): child is ElementNode {
  return isPartNode(child) && child.typeName === 'Headline'
}

const Headline = definePart({
  name: 'Headline',
  description: 'The one value that answers the question, large in the head of the card, with its unit and a short label. Use it only as a child of Card, at most once.',
  props: z.object({
    value: z.union([z.string(), z.number()]),
    label: z.string().optional(),
    unit: z.string().optional(),
  }),
  render: props => h('div', { class: ['relative flex items-end gap-3'] }, [
    h(CardFitValue, {
      class: 'flex-1',
      value: String(props.value),
      unit: props.unit,
      maxSize: 40,
      minSize: 24,
      valueClass: ['font-semibold leading-none tracking-tight tabular-nums', strongText],
      unitClass: ['text-base', mutedText],
      gapClass: 'gap-1',
    }),
    props.label ? h('span', { class: ['shrink-0 whitespace-nowrap text-xs font-medium', mutedText] }, props.label) : null,
  ]),
})

const Card = definePart({
  name: 'Card',
  description: `The whole card. Every other part goes inside it. The title line has an icon, a Tabler icon name that \`${SEARCH_ICONS_TOOL_NAME}\` found, and a subtitle with small facts such as a date or a place. The tone colors the card. Leave it out for the theme color.`,
  props: z.object({
    children: z.array(z.union([...blocks, Headline.ref, Pages.ref, Tabs.ref, Fold.ref, Suggestions.ref, Input.ref])),
    title: z.string().optional(),
    icon: z.string().optional(),
    subtitle: z.string().optional(),
    tone: z.enum(TONES).optional(),
  }),
  slots: ['children'],
  render: (props, draw) => {
    // The head holds the title and the headline, the body the content, and the tray at the bottom the next steps.
    const headline = props.children.find(isHeadline)
    const body = props.children.filter(child => !isHeadline(child) && !isNextStep(child))
    // The buttons come first and the sentence to fill last, as the tray reads from the quick steps to the one that takes words.
    const nextSteps = props.children.filter(isNextStep)
      .sort((first, second) => NEXT_STEP_PARTS.indexOf(first.typeName) - NEXT_STEP_PARTS.indexOf(second.typeName))
    const title = props.title
      ? h('div', { class: ['relative flex items-center gap-2'] }, [
          props.icon ? h('span', { class: cardIconSquareClasses }, [iconOf(props.icon, 'text-base')]) : null,
          h('span', { class: ['min-w-0 flex flex-col'] }, [
            h('span', { class: cardTitleClasses }, props.title),
            props.subtitle ? h('span', { class: ['truncate text-[11px]', mutedText] }, props.subtitle) : null,
          ]),
        ])
      : null
    const headlineRow = headline ? h('div', { class: [title ? 'mt-2' : ''] }, [draw(headline)]) : null
    return h('div', {
      class: cardSurfaceClasses,
      style: props.tone ? { '--chromatic-hue': TONE_HUES[props.tone] } : undefined,
    }, [
      title || headlineRow
        ? h('div', { class: cardHeadClasses }, [
            iconOf(props.icon, cardWatermarkClasses),
            title,
            headlineRow,
          ])
        : null,
      body.length > 0
        ? h('div', { class: ['flex flex-col gap-2 p-2'] }, drawParts(body, draw))
        : null,
      nextSteps.length > 0
        ? h(CardTray, null, { default: () => nextSteps.map(child => draw(child)) })
        : null,
    ])
  },
})

/**
 * The parts of a card, as an OpenUI library.
 *
 * The card prompt lists their signatures, the parser checks a program against them, and `drawCard` draws a program
 * with them. Every program starts at `Card`.
 */
export const cardLibrary = createLibrary<DrawPart>({
  components: [Card, Headline, Stack, Grid, Pages, Page, Tabs, Tab, Fold, Suggestions, Suggestion, Input, Row, Tag, Stat, Facts, Fact, Table, Col, Bars, Bar, Line, Point, Progress, Timeline, Step, Text, Code, Image, File, Board, Button],
  root: 'Card',
})

/** Draws an evaluated card. Each part trusts its values, so the caller draws only a card whose check passed. */
export function drawCard(value: unknown): VNodeChild {
  if (Array.isArray(value))
    return value.map(drawCard)
  if (!isPartNode(value))
    return null
  return cardLibrary.components[value.typeName]?.component(value.props, drawCard) ?? null
}
