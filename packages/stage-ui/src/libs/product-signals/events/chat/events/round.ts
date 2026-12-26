import type { ChatInputMode } from '@proj-airi/core-agent'

import { defineEvent } from '../../../utils/dsl'

interface ChatRoundProperties {
  conversation_id: string
  round_id: string
  turn_index: number
}

export const messageRoundEvent = defineEvent<ChatRoundProperties & {
  duration_ms: number
  has_voice: boolean
  input_mode: ChatInputMode
  model: string
  /** Provider class. Reports split official and custom providers by this value. */
  provider_type: 'official' | 'custom' | 'unknown'
  provider_name: string
  input_tokens?: number
  output_tokens?: number
  total_tokens?: number
  usage_source?: 'reported' | 'estimated' | 'unavailable'
  trigger_method: 'text_input' | 'voice'
  trigger_type: 'user_flow_result'
}>('message_round')

export const messageRoundFailedEvent = defineEvent<ChatRoundProperties & {
  provider_id: string
  model_id: string
  source: 'text' | 'voice'
  input_mode: ChatInputMode
  error_code?: string
  failure_stage?: string
  trigger_method: 'text_input' | 'voice'
  trigger_type: 'user_flow_result'
}>('message_round_failed')
