import type { Locale } from '@intlify/core'
import type {
  GameletIframeRequestPayload as GameletIframeInvokePayload,
  GameletIframeResponsePayload,
} from '@proj-airi/plugin-sdk-tamagotchi/gamelet'
import type { ServerOptions } from '@proj-airi/server-runtime/server'
import type {
  ShortcutAccelerator,
  ShortcutBinding,
  ShortcutRegistrationResult,
} from '@proj-airi/stage-shared/global-shortcut'
import type {
  StageViewErrorPayload,
  StageViewPatch,
  StageViewRequestAckPayload,
  StageViewSnapshotPayload,
} from '@proj-airi/stage-shared/godot-stage'
import type { ServerChannelQrPayload } from '@proj-airi/stage-shared/server-channel-qr'
import type {
  ThreeHitTestReadTracePayload,
  ThreeSceneRenderInfoTracePayload,
  VrmDisposeEndTracePayload,
  VrmDisposeStartTracePayload,
  VrmLoadEndTracePayload,
  VrmLoadErrorTracePayload,
  VrmLoadStartTracePayload,
  VrmUpdateFrameTracePayload,
} from '@proj-airi/stage-ui-three/trace'
import type { ChatComposerCommand, ChatHistoryReplyPayload } from '@proj-airi/stage-ui/components/scenarios/chat'
import type { McpDispatchOutcome } from '@proj-airi/stage-ui/tools/mcp'
import type { Rectangle } from 'electron'

import { defineEventa, defineInvokeEventa } from '@moeru/eventa'

export interface AiriDesktopDisplayBounds {
  x: number
  y: number
  width: number
  height: number
}

/** Physical display geometry and scale reported by the AIRI Godot host. */
export interface AiriDesktopDisplaySnapshot {
  bounds: AiriDesktopDisplayBounds
  workArea: AiriDesktopDisplayBounds
  scale: number
}

export const airiGetCurrentDisplaySnapshot = defineInvokeEventa<AiriDesktopDisplaySnapshot, Record<string, never>>('eventa:invoke:airi:desktop:current-display:get')

export type AiriMicrophonePermissionState = 'not-determined' | 'granted' | 'denied'
export type AiriMicrophonePermissionDecision = Exclude<AiriMicrophonePermissionState, 'not-determined'>

export interface AiriMicrophonePermissionStatePayload {
  permission: 'microphone'
  state: AiriMicrophonePermissionState
}

export interface AiriMicrophonePermissionPromptPayload {
  permission: 'microphone'
  promptId: string
}

export interface AiriMicrophonePermissionPromptSnapshotPayload {
  permission: 'microphone'
  promptId: string | null
}

export interface AiriMicrophonePermissionDecisionPayload {
  decision: AiriMicrophonePermissionDecision
  promptId: string
}

export const airiMicrophonePermissionGetState = defineInvokeEventa<AiriMicrophonePermissionStatePayload, Record<string, never>>('eventa:invoke:airi:permissions:microphone:get-state')
export const airiMicrophonePermissionGetPrompt = defineInvokeEventa<AiriMicrophonePermissionPromptSnapshotPayload, Record<string, never>>('eventa:invoke:airi:permissions:microphone:get-prompt')
export const airiMicrophonePermissionReset = defineInvokeEventa<AiriMicrophonePermissionStatePayload, Record<string, never>>('eventa:invoke:airi:permissions:microphone:reset')
export const airiMicrophonePermissionResolvePrompt = defineInvokeEventa<void, AiriMicrophonePermissionDecisionPayload>('eventa:invoke:airi:permissions:microphone:resolve-prompt')
export const airiMicrophonePermissionStateChanged = defineEventa<AiriMicrophonePermissionStatePayload>('eventa:event:airi:permissions:microphone:state-changed')
export const airiMicrophonePermissionPromptRequested = defineEventa<AiriMicrophonePermissionPromptPayload>('eventa:event:airi:permissions:microphone:prompt-requested')
export const airiMicrophonePermissionPromptDismissed = defineEventa<{ promptId: string }>('eventa:event:airi:permissions:microphone:prompt-dismissed')

/** Localized tray menu labels. Godot owns the tray. The main renderer owns the translations. */
export interface AiriTrayLabels {
  show: string
  adjustSizes: string
  recommendedSize: string
  fullHeight: string
  halfHeight: string
  fullScreen: string
  alignTo: string
  center: string
  topLeft: string
  topRight: string
  bottomLeft: string
  bottomRight: string
  settings: string
  about: string
  openInlay: string
  openWidgets: string
  openCaption: string
  captionOverlay: string
  followWindow: string
  resetPosition: string
  devtools: string
  troubleshootBeatSync: string
  quit: string
}

export const airiTraySetLabels = defineInvokeEventa<void, AiriTrayLabels>('eventa:invoke:airi:tray:labels:set')

export const electronStartTrackMousePosition = defineInvokeEventa('eventa:invoke:electron:start-tracking-mouse-position')
export const electronStartDraggingWindow = defineInvokeEventa('eventa:invoke:electron:start-dragging-window')

export const electronOpenMainDevtools = defineInvokeEventa<void, Record<string, never>>('eventa:invoke:electron:windows:main:devtools:open')
export const electronCenterMainWindow = defineInvokeEventa<Rectangle>('eventa:invoke:electron:windows:main:center')
export const electronOpenSettings = defineInvokeEventa<void, { route?: string }>('eventa:invoke:electron:windows:settings:open')
export const electronSettingsNavigate = defineEventa<{ route: string }>('eventa:event:electron:windows:settings:navigate')
export const electronSettingsReady = defineEventa<Record<string, never>>('eventa:event:electron:windows:settings:ready')
export const electronOpenChat = defineInvokeEventa('eventa:invoke:electron:windows:chat:open')
export const electronChatReady = defineEventa<Record<string, never>>('eventa:event:electron:windows:chat:ready')

/**
 * Where the Controls Island chat button opens the chat.
 *
 * - `legacy`: the opaque chat window with a title bar.
 * - `floating`: a transparent, click-through window where only the chat
 *   bubbles and controls are drawn. The chat button folds and unfolds it.
 */
export type ChatWindowMode = 'legacy' | 'floating'

/**
 * Where the floating chat window stays.
 *
 * - `attached`: beside the main window, which it follows.
 * - `free`: where the user drags it.
 */
export type ChatFloatingPlacement = 'attached' | 'free'

/** An edge or a corner of the floating chat window, by compass direction. */
export type ChatFloatingResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

/** Chat window choices that the host saves for every chat renderer. */
export interface ChatWindowPreferences {
  mode: ChatWindowMode
  placement: ChatFloatingPlacement
  /**
   * Shows the floating chat as a message feed: the composer folds away, and
   * read messages hide.
   */
  danmaku: boolean
  /**
   * Keeps a `free` floating chat above other windows. An `attached` chat
   * takes the pin of the main window.
   */
  pinned: boolean
}

/** What the floating chat renderer needs from the host to lay itself out. */
export interface ChatFloatingState {
  placement: ChatFloatingPlacement
  danmaku: boolean
  /** The side of the main window that an attached chat sits on. It is `left` for a `free` chat. */
  side: 'left' | 'right'
  /**
   * The edges and corners that resize the chat. A `free` chat resizes from
   * all of them. An `attached` chat keeps the edges that it shares with the
   * main window in place.
   */
  resizeEdges: ChatFloatingResizeEdge[]
  /**
   * `true` after the chat button folds the chat. The renderer plays the fold
   * and then calls {@link electronChatFloatingContentHidden}, so the host
   * hides the window.
   */
  folded: boolean
  /**
   * `true` while an attached chat moves to the other side of the main window.
   * The renderer hides the content and calls
   * {@link electronChatFloatingContentHidden}. The host then moves the window
   * and sets this back to `false`.
   */
  relocating: boolean
  /** Whether the chat window stays above other windows. */
  pinned: boolean
}

/**
 * What the Controls Island chat button reflects. In the floating mode the
 * button folds and unfolds the chat, so it shows a pressed state while the
 * chat is unfolded. In the legacy mode it only opens the window.
 */
export interface ChatButtonState {
  mode: ChatWindowMode
  /** `true` while the floating chat is unfolded. It is always `false` in the legacy mode. */
  floatingShown: boolean
}

/** A keyboard move or resize of the floating chat, in CSS pixels. */
export interface ChatFloatingDelta {
  deltaX: number
  deltaY: number
}

// The Godot host answers requests without a body only when they carry `{}`.
export const electronGetChatButtonState = defineInvokeEventa<ChatButtonState, Record<string, never>>('eventa:invoke:electron:windows:chat:get-button-state')
export const electronChatButtonStateChanged = defineEventa<ChatButtonState>('eventa:event:electron:windows:chat:button-state-changed')
/** Reads the saved placement, message feed, and pin, with the mode of the chat that asks. */
export const electronChatWindowGetPreferences = defineInvokeEventa<ChatWindowPreferences, Record<string, never>>('eventa:invoke:electron:windows:chat:get-preferences')
/**
 * Saves the preferences that a control changes. A mode that differs from the
 * mode of the chat that asks moves the chat to the window of that mode. The
 * move carries the unsent draft over, and it rejects without closing the chat
 * that asked when the draft cannot be carried.
 */
export const electronChatWindowSetPreferences = defineInvokeEventa<void, Partial<ChatWindowPreferences>>('eventa:invoke:electron:windows:chat:set-preferences')
export const electronChatFloatingGetState = defineInvokeEventa<ChatFloatingState, Record<string, never>>('eventa:invoke:electron:windows:chat-floating:get-state')
export const electronChatFloatingStateChanged = defineEventa<ChatFloatingState>('eventa:event:electron:windows:chat-floating:state-changed')
/** Reports that the content finished its fold, so the host can hide or move the window. */
export const electronChatFloatingContentHidden = defineInvokeEventa<void, Record<string, never>>('eventa:invoke:electron:windows:chat-floating:content-hidden')
/** Folds the chat, as the chat button does. */
export const electronChatFloatingFold = defineInvokeEventa<void, Record<string, never>>('eventa:invoke:electron:windows:chat-floating:fold')
/** Moves a `free` chat from the keyboard. The pointer moves it with the native window gesture. */
export const electronChatFloatingMoveBy = defineInvokeEventa<void, ChatFloatingDelta>('eventa:invoke:electron:windows:chat-floating:move-by')
/** Resizes the chat from the keyboard. The pointer resizes it with the native window gesture. */
export const electronChatFloatingResizeBy = defineInvokeEventa<void, ChatFloatingDelta & { direction: ChatFloatingResizeEdge }>('eventa:invoke:electron:windows:chat-floating:resize-by')

/**
 * The conversation and the unsent composer content that a chat mode switch
 * carries from the window it closes to the window it opens.
 */
export interface ChatDraftHandover {
  /** The chat session that the closing window shows, and that the content belongs to. */
  sessionId: string
  text: string
  replyTarget?: ChatHistoryReplyPayload
  /** Images as the composer sends them: base64 data without the data URL prefix. */
  attachments: { data: string, mimeType: string, name: string }[]
  /** The recipe that the owner picked in the `/` menu for the code word of `text`. */
  command?: ChatComposerCommand
}

/**
 * A draft of a chat mode switch, which is missing or `null` when there is
 * none. The Godot host drops a reply without a body, so the draft travels
 * inside this object.
 */
export interface ChatDraftHandoverReply {
  draft?: ChatDraftHandover | null
}

/**
 * Asks the chat window that a mode switch is about to close for its unsent
 * draft. The host invokes it and the chat renderer answers, after any image it
 * is still reading has entered the draft.
 */
export const electronChatWindowCollectDraft = defineInvokeEventa<ChatDraftHandoverReply, Record<string, never>>('eventa:invoke:electron:windows:chat:collect-draft')
/**
 * Returns the draft that a mode switch carries into the calling chat window.
 * A chat renderer calls it once it has mounted.
 */
export const electronChatWindowTakeDraft = defineInvokeEventa<ChatDraftHandoverReply, Record<string, never>>('eventa:invoke:electron:windows:chat:take-draft')
/**
 * Tells a chat window that is already open that a mode switch carries a draft
 * to it. The page takes the draft again, as it did when it mounted.
 */
export const electronChatWindowDraftOffered = defineEventa<Record<string, never>>('eventa:event:electron:windows:chat:draft-offered')
/**
 * Reports what happened to the taken draft. The mode switch closes the
 * previous window only after `restored: true`. With `false` it closes the new
 * window instead, and the draft stays where it was. A window with no draft to
 * take reports `true`, which also tells the switch that the page has mounted.
 */
export const electronChatWindowDraftSettled = defineInvokeEventa<void, { restored: boolean }>('eventa:invoke:electron:windows:chat:draft-settled')
export const electronSpotlightOpen = defineInvokeEventa<void>('eventa:invoke:electron:windows:spotlight:open')
export const electronSpotlightHide = defineInvokeEventa<void>('eventa:invoke:electron:windows:spotlight:hide')
export const electronSpotlightShowResultNotification = defineInvokeEventa<void, { body: string }>('eventa:invoke:electron:windows:spotlight:show-result-notification')
export const electronSpotlightShortcutGet = defineInvokeEventa<ShortcutAccelerator>('eventa:invoke:electron:windows:spotlight:shortcut:get')
export const electronSpotlightShortcutSet = defineInvokeEventa<ShortcutRegistrationResult, { accelerator: ShortcutAccelerator | null }>('eventa:invoke:electron:windows:spotlight:shortcut:set')
export const airiSpotlightShortcutChanged = defineEventa<ShortcutAccelerator>('eventa:event:airi:windows:spotlight:shortcut-changed')
export interface OpenDevtoolsWindowPayload {
  key: string
  route?: string
  width?: number
  height?: number
  x?: number
  y?: number
}
export const electronOpenDevtoolsWindow = defineInvokeEventa<void, OpenDevtoolsWindowPayload>('eventa:invoke:electron:windows:devtools:open')

export interface ElectronServerChannelConfig {
  tlsConfig?: ServerOptions['tlsConfig'] | null
  authToken: string
  hostname: string
}
export const electronGetServerChannelConfig = defineInvokeEventa<ElectronServerChannelConfig>('eventa:invoke:electron:server-channel:get-config')
export const electronApplyServerChannelConfig = defineInvokeEventa<ElectronServerChannelConfig, Partial<ElectronServerChannelConfig>>('eventa:invoke:electron:server-channel:apply-config')
export const electronGetServerChannelQrPayload = defineInvokeEventa<ServerChannelQrPayload>('eventa:invoke:electron:server-channel:get-qr-payload')

export type ElectronUpdaterChannel = 'latest' | 'stable' | 'alpha' | 'beta' | 'nightly' | 'canary'

export interface ElectronUpdaterPreferences {
  channel?: ElectronUpdaterChannel
}

export const electronGetUpdaterPreferences = defineInvokeEventa<ElectronUpdaterPreferences>('eventa:invoke:electron:auto-updater:get-preferences')
export const electronSetUpdaterPreferences = defineInvokeEventa<ElectronUpdaterPreferences, ElectronUpdaterPreferences>('eventa:invoke:electron:auto-updater:set-preferences')

export * from './plugin/assets'
export * from './plugin/capabilities'
export * from './plugin/host'
export * from './plugin/tools'

export interface DesktopOverlayReadiness {
  state: 'booting' | 'ready' | 'degraded'
  error?: string
}

export const getDesktopOverlayReadinessContract = defineInvokeEventa<DesktopOverlayReadiness>('eventa:invoke:electron:windows:desktop-overlay:get-readiness')

export const captionIsFollowingWindowChanged = defineEventa<boolean>('eventa:event:electron:windows:caption-overlay:is-following-window-changed')
export const captionGetIsFollowingWindow = defineInvokeEventa<boolean>('eventa:invoke:electron:windows:caption-overlay:get-is-following-window')

export interface NoticeOpenPayload {
  id?: string
  route: string
  type?: string
  payload?: Record<string, any>
}
export interface NoticePendingPayload {
  id: string
  type?: string
  payload?: Record<string, any>
}

// Notice window contract. The Godot host mirrors these ids and payload shapes
// in AiriDesktopEvents (src-godot/scripts/AiriDesktopContracts.cs).
export const noticeWindowEventa = {
  openWindow: defineInvokeEventa<boolean, NoticeOpenPayload>('eventa:invoke:open:electron:windows:notice'),
  windowAction: defineInvokeEventa<void, { id: string, action: 'confirm' | 'cancel' | 'close' }>('eventa:invoke:action:electron:windows:notice'),
  pageMounted: defineInvokeEventa<NoticePendingPayload | undefined, { id?: string }>('eventa:invoke:page-mounted:electron:windows:notice'),
  pageUnmounted: defineInvokeEventa<void, { id?: string }>('eventa:invoke:page-unmounted:electron:windows:notice'),
}

// Widgets / Adhoc window events
export interface WidgetWindowSize {
  width?: number
  height?: number
  minWidth?: number
  minHeight?: number
  maxWidth?: number
  maxHeight?: number
}

export type WidgetGridSize = 's' | 'm' | 'l' | { cols?: number, rows?: number }

export interface WidgetsAddPayload {
  id?: string
  componentName: string
  componentProps?: Record<string, unknown>
  alwaysOnTop?: boolean
  // size presets or explicit spans; renderer decides mapping
  size?: WidgetGridSize
  windowSize?: WidgetWindowSize | Record<string, unknown>
  /** Automatic destruction delay in milliseconds. If omitted or zero, the widget stays until an explicit close. */
  ttlMs?: number
}

export interface WidgetsUpdatePayload {
  id: string
  componentProps?: Record<string, unknown>
  alwaysOnTop?: boolean
  size?: WidgetGridSize
  windowSize?: WidgetWindowSize | Record<string, unknown>
  /** Replaces the automatic destruction delay. If omitted, the current expiry time does not change. */
  ttlMs?: number
}

export interface WidgetSnapshot {
  id: string
  componentName: string
  componentProps: Record<string, unknown>
  alwaysOnTop: boolean
  size: WidgetGridSize
  windowSize?: WidgetWindowSize
  ttlMs: number
}

/**
 * Request relayed from Electron main to one mounted widget iframe through the widgets renderer.
 */
export interface WidgetsIframeRequestPayload {
  /** Widget id that identifies the mounted iframe target. */
  id: string
  /** Relay correlation id echoed by the renderer-to-main result event. */
  requestId: string
  /** Structured-clone-safe request record forwarded into the iframe Eventa runtime. */
  payload: GameletIframeInvokePayload['payload']
  /** Request timeout budget in milliseconds. */
  timeoutMs: number
}

/**
 * Shared fields for a renderer-to-main iframe request result.
 */
export interface WidgetsIframeRequestResultBasePayload {
  /** Widget id that produced the result. */
  id: string
  /** Relay correlation id matching the original main-to-renderer request. */
  requestId: string
}

/**
 * Successful renderer-to-main iframe request result.
 */
export interface WidgetsIframeRequestSuccessPayload extends WidgetsIframeRequestResultBasePayload {
  /** Marks this result as a successful iframe response. */
  ok: true
  /** Structured-clone-safe response record returned by the iframe Eventa runtime. */
  result: GameletIframeResponsePayload
}

/**
 * Failed renderer-to-main iframe request result.
 */
export interface WidgetsIframeRequestFailurePayload extends WidgetsIframeRequestResultBasePayload {
  /** Marks this result as a failed iframe response. */
  ok: false
  /** Error message returned when the iframe request fails. */
  error: string
}

/**
 * Result relayed from the widgets renderer back to Electron main for one iframe request.
 */
export type WidgetsIframeRequestResultPayload
  = | WidgetsIframeRequestSuccessPayload
    | WidgetsIframeRequestFailurePayload

export interface ElectronMcpStdioServerConfig {
  command: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  enabled?: boolean
}

/**
 * One remote MCP server that AIRI reaches over streamable HTTP.
 *
 * Use when:
 * - A server runs outside this machine and AIRI talks to it by URL
 *
 * Expects:
 * - `url` is an absolute `http` or `https` endpoint
 * - `headers` carries whatever the server expects, usually an `Authorization` entry
 */
export interface ElectronMcpHttpServerConfig {
  url: string
  headers?: Record<string, string>
  enabled?: boolean
}

/**
 * Configuration of one MCP server.
 *
 * The transport follows from the fields that are present: `command` starts a
 * child process over stdio, `url` reaches a remote server over streamable HTTP.
 */
export type ElectronMcpServerConfig = ElectronMcpStdioServerConfig | ElectronMcpHttpServerConfig

export interface ElectronMcpConfigFile {
  mcpServers: Record<string, ElectronMcpServerConfig>
}

export interface ElectronMcpApplyResult {
  path: string
  started: Array<{ name: string }>
  failed: Array<{ name: string, error: string }>
  skipped: Array<{ name: string, reason: string }>
}

/**
 * Runtime state of one MCP server, narrowed by the transport that carries it.
 *
 * A stdio server reports the process it spawned. An HTTP server reports the
 * endpoint it talks to and has no process to report.
 */
export type ElectronMcpServerRuntimeStatus
  = | {
    name: string
    state: 'running' | 'stopped' | 'error'
    transport: 'stdio'
    command: string
    args: string[]
    pid: number | null
    lastError?: string
  }
  | {
    name: string
    state: 'running' | 'stopped' | 'error'
    transport: 'http'
    url: string
    lastError?: string
  }

export interface ElectronMcpRuntimeStatus {
  path: string
  servers: ElectronMcpServerRuntimeStatus[]
  updatedAt: number
}

export interface ElectronMcpToolDescriptor {
  serverName: string
  name: string
  toolName: string
  description?: string
  inputSchema: Record<string, unknown>
}

export interface ElectronMcpCallToolPayload {
  name: string
  arguments?: Record<string, unknown>
}

export interface ElectronMcpCallToolResult {
  content?: Array<Record<string, unknown>>
  structuredContent?: Record<string, unknown>
  toolResult?: unknown
  isError?: boolean
  dispatchOutcome?: McpDispatchOutcome
}

export interface ElectronMcpConfigText {
  path: string
  text: string
}

export interface ElectronMcpTestResult {
  ok: boolean
  error?: string
  tools?: string[]
  durationMs: number
}

export interface ElectronMcpTestPayload {
  name: string
  config: ElectronMcpServerConfig
}

export const electronMcpOpenConfigFile = defineInvokeEventa<{ path: string }>('eventa:invoke:electron:mcp:open-config-file')
export const electronMcpApplyAndRestart = defineInvokeEventa<ElectronMcpApplyResult>('eventa:invoke:electron:mcp:apply-and-restart')
export const electronMcpGetRuntimeStatus = defineInvokeEventa<ElectronMcpRuntimeStatus>('eventa:invoke:electron:mcp:get-runtime-status')
export const electronMcpListTools = defineInvokeEventa<ElectronMcpToolDescriptor[]>('eventa:invoke:electron:mcp:list-tools')
export const electronMcpCallTool = defineInvokeEventa<ElectronMcpCallToolResult, ElectronMcpCallToolPayload>('eventa:invoke:electron:mcp:call-tool')
export const electronMcpReadConfigText = defineInvokeEventa<ElectronMcpConfigText>('eventa:invoke:electron:mcp:read-config-text')
export const electronMcpWriteConfigText = defineInvokeEventa<ElectronMcpConfigText, { text: string }>('eventa:invoke:electron:mcp:write-config-text')
export const electronMcpTestServer = defineInvokeEventa<ElectronMcpTestResult, ElectronMcpTestPayload>('eventa:invoke:electron:mcp:test-server')

/** The widget requests its own close without waiting for a reply from the transport it closes. */
export const widgetsCloseRequested = defineEventa<{ id: string }>('eventa:event:airi:widgets:close-requested')

export const widgetsOpenWindow = defineInvokeEventa<void, { id?: string }>('eventa:invoke:electron:windows:widgets:open')
export const widgetsHideWindow = defineInvokeEventa<void, { id?: string }>('eventa:invoke:electron:windows:widgets:hide')
export const widgetsAdd = defineInvokeEventa<string | undefined, WidgetsAddPayload>('eventa:invoke:electron:windows:widgets:add')
export const widgetsRemove = defineInvokeEventa<void, { id: string }>('eventa:invoke:electron:windows:widgets:remove')
export const widgetsClear = defineInvokeEventa<void, Record<string, never>>('eventa:invoke:electron:windows:widgets:clear')
export const widgetsUpdate = defineInvokeEventa<void, WidgetsUpdatePayload>('eventa:invoke:electron:windows:widgets:update')
export const widgetsFetch = defineInvokeEventa<WidgetSnapshot | void, { id: string }>('eventa:invoke:electron:windows:widgets:fetch')
export const widgetsPrepareWindow = defineInvokeEventa<string | undefined, { id?: string }>('eventa:invoke:electron:windows:widgets:prepare')
export const widgetsIframePublish = defineInvokeEventa<void, { id: string, event: Record<string, unknown> }>('eventa:invoke:electron:windows:widgets:iframe-publish')

export type ElectronWindowLifecycleReason
  = | 'initial'
    | 'snapshot'
    | 'show'
    | 'hide'
    | 'minimize'
    | 'restore'
    | 'focus'
    | 'blur'

export interface ElectronWindowLifecycleState {
  focused: boolean
  minimized: boolean
  reason: ElectronWindowLifecycleReason
  updatedAt: number
  visible: boolean
}

export const electronWindowLifecycleChanged = defineEventa<ElectronWindowLifecycleState>('eventa:event:electron:window:lifecycle-changed')
export const electronGetWindowLifecycleState = defineInvokeEventa<ElectronWindowLifecycleState>('eventa:invoke:electron:window:get-lifecycle-state')
export const electronWindowSetAlwaysOnTop = defineInvokeEventa<void, boolean>('eventa:invoke:electron:window:set-always-on-top')
export const electronAppOpenUserDataFolder = defineInvokeEventa<{ path: string }>('eventa:invoke:electron:app:open-user-data-folder')
export const electronAppQuit = defineInvokeEventa<void>('eventa:invoke:electron:app:quit')

export type ElectronGodotStageState = 'stopped' | 'starting' | 'running' | 'stopping' | 'error'

/**
 * Snapshot of the Godot sidecar lifecycle owned by Electron main.
 *
 * Use when:
 * - Renderer windows need to reflect whether the external Godot window is available
 * - Settings or stage pages need lifecycle feedback after start/stop actions
 *
 * Expects:
 * - `pid` is only set while the Godot child process exists
 * - `lastError` is present for the most recent lifecycle or scene-apply failure
 *
 * Returns:
 * - N/A
 */
export interface ElectronGodotStageStatus {
  state: ElectronGodotStageState
  pid: number | null
  lastError?: string
  updatedAt: number
}

/**
 * Serialized scene input payload forwarded from renderer to Electron main.
 *
 * Use when:
 * - The selected model should be materialized to disk and applied to the Godot scene
 *
 * Expects:
 * - `data` contains the full model file bytes
 * - `fileName` matches the original model asset name when available
 *
 * Returns:
 * - N/A
 */
export interface ElectronGodotStageSceneInputPayload {
  modelId: string
  format: 'vrm'
  name: string
  fileName: string
  data: Uint8Array
}

export const electronGodotStageStart = defineInvokeEventa<ElectronGodotStageStatus>('eventa:invoke:electron:godot-stage:start')
export const electronGodotStageStop = defineInvokeEventa<ElectronGodotStageStatus>('eventa:invoke:electron:godot-stage:stop')
export const electronGodotStageGetStatus = defineInvokeEventa<ElectronGodotStageStatus>('eventa:invoke:electron:godot-stage:get-status')
export const electronGodotStageApplySceneInput = defineInvokeEventa<void, ElectronGodotStageSceneInputPayload>('eventa:invoke:electron:godot-stage:apply-scene-input')
export const electronGodotStageGetViewSnapshot = defineInvokeEventa<StageViewSnapshotPayload | null>('eventa:invoke:electron:godot-stage:view-snapshot:get')
export const electronGodotStageApplyViewPatch = defineInvokeEventa<StageViewRequestAckPayload, StageViewPatch>('eventa:invoke:electron:godot-stage:view-state:apply-patch')
export const electronGodotStageRequestViewSnapshot = defineInvokeEventa<StageViewRequestAckPayload>('eventa:invoke:electron:godot-stage:view-state:request-snapshot')
export const electronGodotStageStatusChanged = defineEventa<ElectronGodotStageStatus>('eventa:event:electron:godot-stage:status-changed')
export const electronGodotStageViewSnapshotChanged = defineEventa<StageViewSnapshotPayload>('eventa:event:electron:godot-stage:view-snapshot-changed')
export const electronGodotStageViewStateError = defineEventa<StageViewErrorPayload>('eventa:event:electron:godot-stage:view-state-error')

// Global shortcut ->

/**
 * Phase of a shortcut trigger event.
 *
 * - `down` — key combination pressed
 * - `up`   — key combination released; only emitted by drivers that
 *            accepted a binding with `receiveKeyUps: true`
 */
export type ElectronShortcutTriggerPhase = 'down' | 'up'

/**
 * Payload broadcast to all subscribed windows when a registered shortcut
 * fires. Renderer composables filter by `id` to dispatch local handlers.
 */
export interface ElectronShortcutTriggerPayload {
  id: string
  phase: ElectronShortcutTriggerPhase
}

export const electronShortcutRegister = defineInvokeEventa<ShortcutRegistrationResult, ShortcutBinding>('eventa:invoke:electron:shortcut:register')
export const electronShortcutUnregister = defineInvokeEventa<void, { id: string }>('eventa:invoke:electron:shortcut:unregister')
export const electronShortcutUnregisterAll = defineInvokeEventa<void>('eventa:invoke:electron:shortcut:unregister-all')
export const electronShortcutList = defineInvokeEventa<ShortcutBinding[]>('eventa:invoke:electron:shortcut:list')
export const electronShortcutTriggered = defineEventa<ElectronShortcutTriggerPayload>('eventa:event:electron:shortcut:triggered')

// <- Global shortcut

export type StageThreeRuntimeTraceEnvelope
  = | { type: 'three-render-info', payload: ThreeSceneRenderInfoTracePayload }
    | { type: 'three-hit-test-read', payload: ThreeHitTestReadTracePayload }
    | { type: 'vrm-update-frame', payload: VrmUpdateFrameTracePayload }
    | { type: 'vrm-load-start', payload: VrmLoadStartTracePayload }
    | { type: 'vrm-load-end', payload: VrmLoadEndTracePayload }
    | { type: 'vrm-load-error', payload: VrmLoadErrorTracePayload }
    | { type: 'vrm-dispose-start', payload: VrmDisposeStartTracePayload }
    | { type: 'vrm-dispose-end', payload: VrmDisposeEndTracePayload }

export interface StageThreeRuntimeTraceForwardedPayload {
  envelope: StageThreeRuntimeTraceEnvelope
  origin: string
}

export interface StageThreeRuntimeTraceRemoteControlPayload {
  origin: string
}

export const stageThreeRuntimeTraceForwardedEvent = defineEventa<StageThreeRuntimeTraceForwardedPayload>('eventa:event:stage-three-runtime-trace:forwarded')
export const stageThreeRuntimeTraceRemoteEnableEvent = defineEventa<StageThreeRuntimeTraceRemoteControlPayload>('eventa:event:stage-three-runtime-trace:remote-enable')
export const stageThreeRuntimeTraceRemoteDisableEvent = defineEventa<StageThreeRuntimeTraceRemoteControlPayload>('eventa:event:stage-three-runtime-trace:remote-disable')

// Internal event from main -> widgets renderer when a widget should render
export const widgetsRenderEvent = defineEventa<WidgetSnapshot>('eventa:event:electron:windows:widgets:render')
export const widgetsRemoveEvent = defineEventa<{ id: string }>('eventa:event:electron:windows:widgets:remove')
export const widgetsClearEvent = defineEventa('eventa:event:electron:windows:widgets:clear')
export const widgetsUpdateEvent = defineEventa<WidgetsUpdatePayload>('eventa:event:electron:windows:widgets:update')
/** Main-to-renderer event requesting work from a mounted widget iframe. */
export const widgetsIframeRequestEvent = defineEventa<WidgetsIframeRequestPayload>('eventa:event:electron:windows:widgets:iframe-request')
/** Renderer-to-main event carrying the correlated result for a widget iframe request. */
export const widgetsIframeRequestResultEvent = defineEventa<WidgetsIframeRequestResultPayload>('eventa:event:electron:windows:widgets:iframe-request-result')

// Onboarding window events
export const electronOnboardingClose = defineInvokeEventa('eventa:invoke:electron:windows:onboarding:close')
export const electronOpenOnboarding = defineInvokeEventa('eventa:invoke:electron:windows:onboarding:open')

// Auth — OIDC Authorization Code + PKCE flow via system browser
export interface ElectronAuthTokens {
  accessToken: string
  refreshToken?: string
  idToken?: string
  expiresIn: number
}
export const electronAuthStartLogin = defineInvokeEventa<void>('eventa:invoke:electron:auth:start-login')
export const electronAuthCallback = defineEventa<ElectronAuthTokens>('eventa:event:electron:auth:callback')
export const electronAuthCallbackError = defineEventa<{ error: string }>('eventa:event:electron:auth:callback-error')
export const electronAuthLogout = defineInvokeEventa<void>('eventa:invoke:electron:auth:logout')
export const airiAuthConfigure = defineInvokeEventa<void, { clientId: string, serverUrl: string }>('eventa:invoke:airi:auth:configure')

export const i18nSetLocale = defineInvokeEventa<void, Locale>('eventa:invoke:electron:i18n:set-locale')
export const i18nGetLocale = defineInvokeEventa<string | undefined>('eventa:invoke:electron:i18n:get-locale')

export { electron } from '@proj-airi/electron-eventa'
export * from '@proj-airi/electron-eventa/electron-updater'
