import type { Component } from 'vue'

import type { BubblePart } from '../../../../libs/bubble-cards'

/**
 * Props passed to a tool-call renderer component.
 *
 * Use when:
 * - A runtime registers a custom renderer for a tool name
 * - A generic chat surface needs to forward tool-call render data without owning runtime state
 *
 * Expects:
 * - `args` is the raw serialized tool-call argument payload
 * - `result` is the latest matching tool-call result when available
 *
 * Returns:
 * - A prop contract that custom runtime renderers can implement
 */
export interface ChatToolCallRendererProps {
  toolName: string
  args: string
  state?: 'executing' | 'done' | 'error'
  result?: unknown
}

/**
 * Maps tool names to custom renderer components.
 */
export type ChatToolCallRendererRegistry = Partial<Record<string, Component>>

/** What a widget reads from one tool result. */
export interface ChatToolCallWidgetReading {
  /** The props of the widget component. `defineToolCallWidget` checks them against the component. */
  props: object
  /** The fields of the result that the props do not cover. The row shows them under the widget, so no field is lost. */
  rest?: unknown
  /** The tool returned, but its result says that the call did not do what it asked. The row and the pill count the call as failed. */
  failed?: boolean
  /**
   * What the call made that the owner asked for, for example an image. The reply shows it under the group, drawn by the
   * card of its kind. The row keeps the widget for the details of the call.
   */
  reply?: Omit<BubblePart, 'id' | 'state'>
}

/** A translation key with its named values. A widget names its call with it, and the chat translates it. */
export interface ChatToolCallTitle {
  key: string
  params?: Record<string, string>
}

/**
 * A widget that shows the result of one tool inside the unfolded row of a tool call group, for example a forecast or a
 * list of links.
 */
export interface ChatToolCallWidget {
  component: Component
  /**
   * Gets the raw tool result and the serialized arguments as the model wrote them. They also hold the call summary, so a
   * reader reads only the fields that it needs. `undefined` means that the widget cannot show the result, for example an
   * error text, and the row shows the generic arguments and result.
   */
  read: (result: unknown, args: string) => ChatToolCallWidgetReading | undefined
  /**
   * Gets the same values, and `undefined` as the result while the call runs. The row and a pill of one call show the
   * title in place of the tool name, so it also says the state of the call.
   */
  title?: (result: unknown, args: string) => ChatToolCallTitle | undefined
}

/** The props that a component takes, read from its instance type. */
type PropsOf<TComponent> = TComponent extends abstract new (...args: never[]) => { $props: infer TProps extends object } ? TProps : never

/**
 * Registers a widget, and checks that its reader returns the props of its component.
 *
 * The registry holds widgets of many components, so it keeps only `ChatToolCallWidget`. This helper checks each widget
 * before it enters the registry.
 *
 * @example
 * const weatherWidget = defineToolCallWidget(WeatherCard, result => ({ props: { report: readReport(result) } }))
 */
export function defineToolCallWidget<TComponent extends Component>(
  component: TComponent,
  read: (result: unknown, args: string) => { props: PropsOf<TComponent>, rest?: unknown, failed?: boolean } | undefined,
  options?: Pick<ChatToolCallWidget, 'title'> & {
    /** Reads the part that the reply shows from the props of the row, for example the image that the call made. */
    reply?: (props: PropsOf<TComponent>) => Omit<BubblePart, 'id' | 'state'>
  },
): ChatToolCallWidget {
  const reply = options?.reply
  return {
    component,
    read: reply
      ? (result, args) => {
          const reading = read(result, args)
          return reading && { ...reading, reply: reply(reading.props) }
        }
      : read,
    title: options?.title,
  }
}

/**
 * Maps tool names to the widgets of their results.
 */
export type ChatToolCallWidgetRegistry = Partial<Record<string, ChatToolCallWidget>>
