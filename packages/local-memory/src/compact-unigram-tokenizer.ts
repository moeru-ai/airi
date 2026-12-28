import { Buffer } from 'node:buffer'
import { readFileSync, writeFileSync } from 'node:fs'

interface TokenizerJsonShape {
  readonly added_tokens?: ReadonlyArray<{
    readonly id: number
    readonly content: string
    readonly lstrip?: boolean
    readonly rstrip?: boolean
    readonly special?: boolean
  }>
  readonly normalizer?: {
    readonly type: string
    readonly normalizers?: ReadonlyArray<{
      readonly type: string
      readonly pattern?: { readonly Regex?: string, readonly String?: string }
      readonly content?: string
    }>
  }
  readonly pre_tokenizer?: {
    readonly type: string
    readonly pretokenizers?: ReadonlyArray<Record<string, unknown>>
    readonly replacement?: string
    readonly str_rep?: string
    readonly prepend_scheme?: 'first' | 'never' | 'always'
    readonly add_prefix_space?: boolean
  }
  readonly truncation?: {
    readonly max_length?: number
  } | null
  readonly padding?: {
    readonly pad_id?: number
    readonly pad_token?: string
  } | null
  readonly post_processor?: {
    readonly single?: ReadonlyArray<{
      readonly SpecialToken?: { readonly id: string }
      readonly Sequence?: { readonly id: string }
    }>
    readonly special_tokens?: Readonly<Record<string, { readonly ids: readonly number[] }>>
  }
  readonly model: {
    readonly type: string
    readonly unk_id: number
    readonly vocab: ReadonlyArray<readonly [string, number]>
  }
}

interface TempTrieNode {
  tokenId: number
  children: Map<number, TempTrieNode>
}

interface CompactHeaderMeta {
  readonly vocabCount: number
  readonly nodeCount: number
  readonly edgeCount: number
  readonly unkId: number
  readonly unkScore: number
  readonly bosId: number
  readonly eosId: number
  readonly padId: number
  readonly maxLength: number
  readonly addedTokens: ReadonlyArray<{
    readonly id: number
    readonly content: string
    readonly lstrip: boolean
    readonly rstrip: boolean
  }>
  readonly normalizerSteps: ReadonlyArray<{
    readonly kind: 'precompiled' | 'replace'
    readonly regex?: string
    readonly replacement?: string
  }>
  readonly preTokenizerSteps: ReadonlyArray<{
    readonly kind: 'whitespace_split' | 'metaspace'
    readonly replacement?: string
    readonly prependScheme?: 'first' | 'never' | 'always'
  }>
}

function alignUp4(n: number): number {
  return (n + 3) & ~3
}

/**
 * Compiles a HuggingFace Unigram `tokenizer.json` into a binary `.utok` file backed by flat typed arrays.
 */
export function compileCompactUnigramFile(tokenizerJsonPath: string, outUtokPath: string): {
  readonly binaryBytes: number
  readonly vocabCount: number
  readonly nodeCount: number
  readonly edgeCount: number
} {
  const raw = JSON.parse(readFileSync(tokenizerJsonPath, 'utf8')) as TokenizerJsonShape
  if (raw.model.type !== 'Unigram') {
    throw new Error(`Unsupported tokenizer model type: ${raw.model.type}`)
  }

  const vocab = raw.model.vocab
  const vocabCount = vocab.length
  const unkId = raw.model.unk_id
  const scores = new Float64Array(vocabCount)
  let minScore = Number.POSITIVE_INFINITY
  for (let i = 0; i < vocabCount; i++) {
    const sc = vocab[i]![1]
    scores[i] = sc
    if (sc < minScore) {
      minScore = sc
    }
  }
  const unkScore = minScore - 10.0
  scores[unkId] = unkScore

  // Build temporary prefix trie over Unicode code points.
  const root: TempTrieNode = { tokenId: -1, children: new Map() }
  let nodeCount = 1
  for (let id = 0; id < vocabCount; id++) {
    const piece = vocab[id]![0]
    let cur = root
    for (const ch of piece) {
      const cp = ch.codePointAt(0)!
      let nxt = cur.children.get(cp)
      if (!nxt) {
        nxt = { tokenId: -1, children: new Map() }
        cur.children.set(cp, nxt)
        nodeCount++
      }
      cur = nxt
    }
    if (cur.tokenId < 0) {
      cur.tokenId = id
    }
  }

  const nodeEdgeStart = new Int32Array(nodeCount)
  const nodeEdgeCount = new Uint16Array(nodeCount)
  const nodeTokenId = new Int32Array(nodeCount)
  const edgeCodepoint = new Uint32Array(nodeCount - 1)
  const edgeTarget = new Int32Array(nodeCount - 1)

  const queue: TempTrieNode[] = [root]
  let nextNodeId = 1
  let edgeCursor = 0

  for (let nodeId = 0; nodeId < queue.length; nodeId++) {
    const node = queue[nodeId]!
    nodeTokenId[nodeId] = node.tokenId
    nodeEdgeStart[nodeId] = edgeCursor
    nodeEdgeCount[nodeId] = node.children.size

    const sortedEdges = [...node.children.entries()].sort((a, b) => a[0] - b[0])
    for (const [cp, child] of sortedEdges) {
      const childId = nextNodeId++
      queue.push(child)
      edgeCodepoint[edgeCursor] = cp
      edgeTarget[edgeCursor] = childId
      edgeCursor++
    }
  }

  const normalizerSteps: CompactHeaderMeta['normalizerSteps'][number][] = []
  if (raw.normalizer?.type === 'Precompiled') {
    normalizerSteps.push({ kind: 'precompiled' })
  }
  else if (raw.normalizer?.type === 'Sequence' && raw.normalizer.normalizers) {
    for (const n of raw.normalizer.normalizers) {
      if (n.type === 'Precompiled') {
        normalizerSteps.push({ kind: 'precompiled' })
      }
      else if (n.type === 'Replace') {
        normalizerSteps.push({
          kind: 'replace',
          regex: n.pattern?.Regex ?? n.pattern?.String,
          replacement: n.content ?? '',
        })
      }
    }
  }

  const preTokenizerSteps: CompactHeaderMeta['preTokenizerSteps'][number][] = []
  const appendPre = (pt: Record<string, unknown>): void => {
    const t = pt.type
    if (t === 'WhitespaceSplit') {
      preTokenizerSteps.push({ kind: 'whitespace_split' })
    }
    else if (t === 'Metaspace') {
      const scheme = pt.prepend_scheme as ('first' | 'never' | 'always') | undefined
      const addPrefix = pt.add_prefix_space as boolean | undefined
      preTokenizerSteps.push({
        kind: 'metaspace',
        replacement: (pt.str_rep as string | undefined) || (pt.replacement as string | undefined) || '▁',
        prependScheme: scheme ?? (addPrefix === false ? 'never' : 'always'),
      })
    }
  }
  if (raw.pre_tokenizer?.type === 'Sequence' && raw.pre_tokenizer.pretokenizers) {
    for (const pt of raw.pre_tokenizer.pretokenizers) {
      appendPre(pt)
    }
  }
  else if (raw.pre_tokenizer) {
    appendPre(raw.pre_tokenizer as Record<string, unknown>)
  }

  const addedTokens = (raw.added_tokens ?? []).map(t => ({
    id: t.id,
    content: t.content,
    lstrip: Boolean(t.lstrip),
    rstrip: Boolean(t.rstrip),
  }))

  const bosId = raw.post_processor?.special_tokens?.['<s>']?.ids[0] ?? 0
  const eosId = raw.post_processor?.special_tokens?.['</s>']?.ids[0] ?? 2
  const padId = raw.padding?.pad_id ?? addedTokens.find(t => t.content === '<pad>')?.id ?? 1
  const maxLength = raw.truncation?.max_length ?? 512

  const meta: CompactHeaderMeta = {
    vocabCount,
    nodeCount,
    edgeCount: edgeCursor,
    unkId,
    unkScore,
    bosId,
    eosId,
    padId,
    maxLength,
    addedTokens,
    normalizerSteps,
    preTokenizerSteps,
  }
  const metaBytes = Buffer.from(JSON.stringify(meta), 'utf8')
  const metaPadded = alignUp4(metaBytes.length)

  const headerBytes = 8 + metaPadded
  const scoresBytes = scores.byteLength
  const nodeStartBytes = nodeEdgeStart.byteLength
  const nodeCountBytes = alignUp4(nodeEdgeCount.byteLength)
  const nodeTokenBytes = nodeTokenId.byteLength
  const edgeCpBytes = edgeCodepoint.byteLength
  const edgeTargetBytes = edgeTarget.byteLength

  const totalBytes = headerBytes + scoresBytes + nodeStartBytes + nodeCountBytes + nodeTokenBytes + edgeCpBytes + edgeTargetBytes
  const out = Buffer.alloc(totalBytes)
  out.write('UTOK', 0, 'ascii')
  out.writeUInt32LE(metaBytes.length, 4)
  metaBytes.copy(out, 8)

  let offset = headerBytes
  Buffer.from(scores.buffer, scores.byteOffset, scoresBytes).copy(out, offset)
  offset += scoresBytes
  Buffer.from(nodeEdgeStart.buffer, nodeEdgeStart.byteOffset, nodeStartBytes).copy(out, offset)
  offset += nodeStartBytes
  Buffer.from(nodeEdgeCount.buffer, nodeEdgeCount.byteOffset, nodeEdgeCount.byteLength).copy(out, offset)
  offset += nodeCountBytes
  Buffer.from(nodeTokenId.buffer, nodeTokenId.byteOffset, nodeTokenBytes).copy(out, offset)
  offset += nodeTokenBytes
  Buffer.from(edgeCodepoint.buffer, edgeCodepoint.byteOffset, edgeCpBytes).copy(out, offset)
  offset += edgeCpBytes
  Buffer.from(edgeTarget.buffer, edgeTarget.byteOffset, edgeTargetBytes).copy(out, offset)

  writeFileSync(outUtokPath, out)
  return {
    binaryBytes: totalBytes,
    vocabCount,
    nodeCount,
    edgeCount: edgeCursor,
  }
}

function precompiledNormalize(text: string): string {
  // oxlint-disable-next-line no-control-regex -- Preserve the tokenizer's exact control character exclusions.
  let out = text.replace(/[\u0001-\u0008\v\u000E-\u001F\u007F\u008F\u009F]/g, '')
  out = out.replace(/[\t\n\f\r\u00A0\u1680\u2000-\u200F\u2028\u2029\u202F\u205F\u2581\u3000\uFEFF\uFFFD]/g, '\u0020')
  if (out.includes('\uFF5E')) {
    return out.split('\uFF5E').map(part => part.normalize('NFKC')).join('\uFF5E')
  }
  return out.normalize('NFKC')
}

export interface CompactBatchEncoding {
  readonly input_ids: { readonly data: BigInt64Array, readonly dims: readonly [number, number] }
  readonly attention_mask: { readonly data: BigInt64Array, readonly dims: readonly [number, number] }
}

/**
 * Compact ArrayBuffer-backed XLM-RoBERTa / Unigram tokenizer with zero nested JS Maps.
 */
export class CompactUnigramTokenizer {
  readonly meta: CompactHeaderMeta
  private readonly scores: Float64Array
  private readonly nodeEdgeStart: Int32Array
  private readonly nodeEdgeCount: Uint16Array
  private readonly nodeTokenId: Int32Array
  private readonly edgeCodepoint: Uint32Array
  private readonly edgeTarget: Int32Array
  private readonly addedTokenMap: Map<string, { id: number, lstrip: boolean, rstrip: boolean }>
  private readonly addedTokenTrie: Record<string, unknown>

  constructor(buf: Buffer) {
    if (buf.subarray(0, 4).toString('ascii') !== 'UTOK' || buf.byteOffset % 8 !== 0)
      throw new Error('invalid-utok-header-or-alignment')
    const metaLen = buf.readUInt32LE(4)
    this.meta = JSON.parse(buf.subarray(8, 8 + metaLen).toString('utf8')) as CompactHeaderMeta

    const { vocabCount, nodeCount, edgeCount } = this.meta
    let offset = buf.byteOffset + 8 + alignUp4(metaLen)
    this.scores = new Float64Array(buf.buffer, offset, vocabCount)
    offset += vocabCount * 8
    this.nodeEdgeStart = new Int32Array(buf.buffer, offset, nodeCount)
    offset += nodeCount * 4
    this.nodeEdgeCount = new Uint16Array(buf.buffer, offset, nodeCount)
    offset += alignUp4(nodeCount * 2)
    this.nodeTokenId = new Int32Array(buf.buffer, offset, nodeCount)
    offset += nodeCount * 4
    this.edgeCodepoint = new Uint32Array(buf.buffer, offset, edgeCount)
    offset += edgeCount * 4
    this.edgeTarget = new Int32Array(buf.buffer, offset, edgeCount)

    this.addedTokenMap = new Map()
    this.addedTokenTrie = Object.create(null) as Record<string, unknown>
    for (const at of this.meta.addedTokens) {
      this.addedTokenMap.set(at.content, { id: at.id, lstrip: at.lstrip, rstrip: at.rstrip })
      let cur = this.addedTokenTrie
      for (let i = 0; i < at.content.length; i++) {
        const ch = at.content[i]!
        cur = (cur[ch] ??= Object.create(null)) as Record<string, unknown>
      }
      cur.__end = at.content
    }
  }

  private splitAddedTokens(text: string): string[] {
    if (this.addedTokenMap.size === 0) {
      return [text]
    }
    const result: string[] = []
    const n = text.length
    let start = 0
    let i = 0
    while (i < n) {
      let node: Record<string, unknown> | undefined = this.addedTokenTrie
      let match: string | null = null
      let j = i
      while (j < n) {
        node = node[text[j]!] as Record<string, unknown> | undefined
        if (!node)
          break
        if (typeof node.__end === 'string') {
          match = node.__end
        }
        j++
      }
      if (match !== null) {
        if (i > start) {
          result.push(text.slice(start, i))
        }
        result.push(match)
        i += match.length
        start = i
      }
      else {
        i++
      }
    }
    if (start < n) {
      result.push(text.slice(start))
    }
    return result
  }

  private normalizeSection(text: string): string {
    let cur = text
    for (const step of this.meta.normalizerSteps) {
      if (step.kind === 'precompiled') {
        cur = precompiledNormalize(cur)
      }
      else if (step.kind === 'replace' && step.regex !== undefined) {
        cur = cur.replaceAll(new RegExp(step.regex, 'gu'), step.replacement ?? '')
      }
    }
    return cur
  }

  private preTokenizeSection(text: string, sectionIndex: number): string[] {
    let pieces = [text]
    for (const step of this.meta.preTokenizerSteps) {
      if (step.kind === 'whitespace_split') {
        pieces = pieces.flatMap(p => p.match(/\S+/g) ?? [])
      }
      else if (step.kind === 'metaspace') {
        const rep = step.replacement ?? '▁'
        const scheme = step.prependScheme ?? 'always'
        pieces = pieces.map((p) => {
          let norm = p.replaceAll(' ', rep)
          if (!norm.startsWith(rep) && (scheme === 'always' || (scheme === 'first' && sectionIndex === 0))) {
            norm = rep + norm
          }
          return norm
        })
      }
    }
    return pieces
  }

  private encodeUnigramPiece(piece: string, outIds: number[]): void {
    const cps: number[] = []
    for (const ch of piece) {
      cps.push(ch.codePointAt(0)!)
    }
    const len = cps.length
    if (len === 0) {
      return
    }

    // Populate TokenLattice identically to Transformers.js Unigram + CharTrie with flat arrays.
    const beginNodes: number[][] = Array.from({ length: len + 1 }, () => [])
    const endNodes: number[][] = Array.from({ length: len + 1 }, () => [])
    const nodeTokId: number[] = [this.meta.bosId, -1]
    const nodePos: number[] = [0, len]
    const nodeLen: number[] = [0, 0]
    const nodeScore: number[] = [0.0, 0.0]
    const nodePrev: number[] = [-1, -1]
    const nodeBest: number[] = [0.0, 0.0]

    endNodes[0]!.push(0)
    beginNodes[len]!.push(1)

    for (let pos = 0; pos < len; pos++) {
      let hasSingle = false
      let trieNode = 0
      for (let k = pos; k < len; k++) {
        const cp = cps[k]!
        const start = this.nodeEdgeStart[trieNode]!
        const count = this.nodeEdgeCount[trieNode]!
        // Binary search sorted edges on node.
        let lo = start
        let hi = start + count - 1
        let nextTrie = -1
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1
          const midCp = this.edgeCodepoint[mid]!
          if (midCp === cp) {
            nextTrie = this.edgeTarget[mid]!
            break
          }
          if (midCp < cp) {
            lo = mid + 1
          }
          else {
            hi = mid - 1
          }
        }
        if (nextTrie < 0) {
          break
        }
        trieNode = nextTrie
        const tokId = this.nodeTokenId[trieNode]!
        if (tokId >= 0) {
          const span = k - pos + 1
          const idx = nodeTokId.length
          nodeTokId.push(tokId)
          nodePos.push(pos)
          nodeLen.push(span)
          nodeScore.push(this.scores[tokId]!)
          nodePrev.push(-1)
          nodeBest.push(0.0)
          beginNodes[pos]!.push(idx)
          endNodes[pos + span]!.push(idx)
          if (span === 1) {
            hasSingle = true
          }
        }
      }
      if (!hasSingle) {
        const idx = nodeTokId.length
        nodeTokId.push(this.meta.unkId)
        nodePos.push(pos)
        nodeLen.push(1)
        nodeScore.push(this.meta.unkScore)
        nodePrev.push(-1)
        nodeBest.push(0.0)
        beginNodes[pos]!.push(idx)
        endNodes[pos + 1]!.push(idx)
      }
    }

    // Viterbi forward pass matching TokenLattice.viterbi() tie-breaking (`score > bestScore` strictly).
    for (let pos = 0; pos <= len; pos++) {
      const bList = beginNodes[pos]!
      if (bList.length === 0) {
        return
      }
      const eList = endNodes[pos]!
      for (let bi = 0; bi < bList.length; bi++) {
        const rIdx = bList[bi]!
        const rScore = nodeScore[rIdx]!
        let bestScore = 0.0
        let bestPrev = -1
        for (let ei = 0; ei < eList.length; ei++) {
          const lIdx = eList[ei]!
          const score = nodeBest[lIdx]! + rScore
          if (bestPrev === -1 || score > bestScore) {
            bestPrev = lIdx
            bestScore = score
          }
        }
        if (bestPrev === -1) {
          return
        }
        nodePrev[rIdx] = bestPrev
        nodeBest[rIdx] = bestScore
      }
    }

    const rev: number[] = []
    let cur = nodePrev[1]!
    while (cur > 0) {
      rev.push(nodeTokId[cur]!)
      cur = nodePrev[cur]!
    }
    for (let i = rev.length - 1; i >= 0; i--) {
      const id = rev[i]!
      // Mirror Unigram.fuse_unk: collapse consecutive UNK tokens into a single UNK ID.
      if (id === this.meta.unkId && outIds.length > 0 && outIds[outIds.length - 1] === this.meta.unkId) {
        continue
      }
      outIds.push(id)
    }
  }

  encodeSingle(text: string, maxLength = this.meta.maxLength): number[] {
    const sections = this.splitAddedTokens(text)
    for (let i = 0; i < sections.length; i++) {
      const at = this.addedTokenMap.get(sections[i]!)
      if (at) {
        if (at.lstrip && i > 0) {
          sections[i - 1] = sections[i - 1]!.trimEnd()
        }
        if (at.rstrip && i < sections.length - 1) {
          sections[i + 1] = sections[i + 1]!.trimStart()
        }
      }
    }

    const bodyIds: number[] = []
    for (let i = 0; i < sections.length; i++) {
      const sec = sections[i]!
      if (sec.length === 0) {
        continue
      }
      const at = this.addedTokenMap.get(sec)
      if (at) {
        bodyIds.push(at.id)
        continue
      }
      const norm = this.normalizeSection(sec)
      if (norm.length === 0) {
        continue
      }
      const pieces = this.preTokenizeSection(norm, i)
      for (const p of pieces) {
        this.encodeUnigramPiece(p, bodyIds)
      }
    }

    // Reserve 2 slots for <s> ... </s> template processing, matching Truncate right.
    const cap = Math.max(0, maxLength - 2)
    if (bodyIds.length > cap) {
      bodyIds.length = cap
    }
    return [this.meta.bosId, ...bodyIds, this.meta.eosId]
  }

  encodeBatch(texts: readonly string[], options?: { maxLength?: number }): CompactBatchEncoding {
    const maxLen = options?.maxLength ?? this.meta.maxLength
    const seqs = texts.map(t => this.encodeSingle(t, maxLen))
    let maxSeqLen = 0
    for (const s of seqs) {
      if (s.length > maxSeqLen) {
        maxSeqLen = s.length
      }
    }
    const batch = seqs.length
    const ids = new BigInt64Array(batch * maxSeqLen).fill(BigInt(this.meta.padId))
    const mask = new BigInt64Array(batch * maxSeqLen)
    for (let b = 0; b < batch; b++) {
      const seq = seqs[b]!
      const off = b * maxSeqLen
      for (let t = 0; t < seq.length; t++) {
        ids[off + t] = BigInt(seq[t]!)
        mask[off + t] = 1n
      }
    }
    return {
      input_ids: { data: ids, dims: [batch, maxSeqLen] },
      attention_mask: { data: mask, dims: [batch, maxSeqLen] },
    }
  }
}
