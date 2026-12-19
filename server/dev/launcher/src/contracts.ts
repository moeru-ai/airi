import { array, boolean, literal, number, object, optional, picklist, string, union } from 'valibot'

export const stepIds = ['db', 'redis', 'rustfs', 'rustfs-init', 'api', 'auth', 'caddy', 'llm', 'tts', 'connection'] as const

export const stepSchema = object({
  id: picklist(stepIds),
  status: picklist(['queued', 'starting', 'ready', 'error', 'unknown']),
  detail: string(),
  error: optional(string()),
})

export const profileSchema = object({
  llm: object({ baseUrl: literal('http://127.0.0.1:11434/v1/'), model: string() }),
  tts: object({ baseUrl: literal('http://127.0.0.1:8000/v1/'), model: string(), voice: string() }),
})

export const bridgeResultSchema = union([
  object({ ok: literal(true) }),
  object({ ok: literal(false), error: picklist(['configuration', 'chat', 'speech', 'audio']) }),
])

export const snapshotSchema = object({
  running: boolean(),
  ready: boolean(),
  steps: array(stepSchema),
  log: array(string()),
  session: string(),
  bridgeUrl: optional(string()),
  webUrl: string(),
  checked: number(),
})
