import type { Evidence, Recall, RecallResult, Revision } from './contracts'

export type Lane = 'dense' | 'lexical' | 'alias'

export interface Selector {
  text: string
  lane: 'active' | 'historical'
  asOf?: number
  after?: number
  before?: number
  topK: number
}

export interface Pointer { id: string, revision: number }
export interface Source extends Pointer {
  text: string
  state: 'active' | 'closed' | 'superseded'
  observedAt: number
  validFrom: number
  validTo: number | null
  roles?: { speaker?: string, addressee?: string }
}
interface Alias {
  id: string
  start: number
  end: number
  form: string
  verified: true
  source: Pointer
}
interface Tokenizer {
  id: string
}

export interface CatalogPort {
  read: (id: string, revision?: number) => Source | undefined
  aliases: (text: string) => Alias[]
  sourceAliases: (source: Source) => Alias[]
  prepareAliases: (sources: Source[], checkpoint: () => void) => void
  search: (lane: Lane, selector: Selector, antecedent: string | undefined, checkpoint: () => void) => Promise<(Source & { score: number })[]>
  edges: (anchor: string, selector: Selector) => Pointer[]
  terminals: (subject: string, selector: Selector) => Pointer[]
  evidence: (pointer: Pointer, span: { start: number, end: number }) => Evidence | undefined
}

export function loadProfile(): Tokenizer
export interface FormationEpisodeLookup {
  aliases: { id: string, form: string }[]
  sources: { evidence: Evidence, record: Revision, validFrom: number }[]
  overflow: boolean
}
export function captureFormationEpisode(input: Recall, lookup: FormationEpisodeLookup, tokenizer: ReturnType<typeof loadProfile>, check: () => void, traced?: boolean): RecallResult
export function captureFormation(input: Recall, result: RecallResult, tokenizer: ReturnType<typeof loadProfile>, check: () => void, traced?: boolean, proofKind?: 'claim' | 'episode'): RecallResult
export function recallV5(input: Recall, catalog: CatalogPort, check: () => void, phase: (name: string) => void, tokenizer: Tokenizer, trace?: true, workUntil?: number): Promise<RecallResult>
