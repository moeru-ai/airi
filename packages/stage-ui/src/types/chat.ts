export type {
  ChatAssistantMessage,
  ChatChoice,
  ChatHistoryItem,
  ChatMessage,
  ChatPartCall,
  ChatPartWake,
  ChatQuestion,
  ChatSlices,
  ChatSlicesCard,
  ChatSlicesChoices,
  ChatSlicesPart,
  ChatSlicesSticker,
  ChatSlicesText,
  ChatSlicesToolCall,
  ChatSlicesToolCallResult,
  ChatStreamEvent,
  ChatStreamEventContext,
  ChatToolReference,
  ContextMessage,
  ErrorMessage,
  StreamingAssistantMessage,
} from '@proj-airi/core-agent'
/** Routing captured by the normal request closure. The Desktop Host separately issues and validates its request identity. */
export interface ToolAttributionContext {
  sessionId: string
  turnId?: string
}
