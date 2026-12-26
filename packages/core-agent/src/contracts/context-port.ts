import type { ContextMessage } from '../types/chat'

export interface AgentContextPort {
  ingest: (envelope: ContextMessage) => void
  snapshot: (sessionId?: string) => Record<string, ContextMessage[]>
  reset: () => void
}
