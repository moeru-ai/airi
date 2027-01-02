import type { ManagedMemory, ManagementAction, ManagementQuery, ManagementReceipt, ManagementReply, ManagementStatus, MemoryKind, MemoryManagementClient, MemoryReference } from './management-client'

import { useIntervalFn } from '@vueuse/core'
import { nanoid } from 'nanoid'
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'

import { maxSelection, memoryReference, pageSize } from './management-client'

export function useMemoryBrowser(client: MemoryManagementClient) {
  const query = ref('')
  const mode = ref<'keyword' | 'semantic'>('keyword')
  const kind = ref<MemoryKind | ''>('')
  const view = ref<ManagementQuery['view']>('current')
  const sort = ref<ManagementQuery['sort']>('newest')
  const rows = shallowRef<ManagedMemory[]>([])
  const detail = shallowRef<ManagedMemory>()
  const history = shallowRef<ManagedMemory[]>([])
  const historyCursor = ref<string>()
  const listState = ref<ManagementStatus | 'loading'>('loading')
  const detailState = ref<ManagementStatus | 'loading'>()
  const historyState = ref<ManagementStatus | 'loading'>()
  const feedback = ref<ManagementStatus | 'unconfirmed'>()
  const selection = shallowRef<MemoryReference[]>([])
  const pending = shallowRef<ManagementReceipt[]>([])
  const page = ref(1)
  const more = ref(false)
  const busy = ref(false)
  const policy = shallowRef<ManagementReply['policy']>()
  const ready = computed(() => client.health.value === 'ready' && client.scope.value !== undefined)
  let cursors: (string | undefined)[] = [undefined]
  let catalog: number | undefined
  let listRequest: AbortController | undefined
  let detailRequest: AbortController | undefined
  let historyRequest: AbortController | undefined
  let receiptRequest: AbortController | undefined
  let policyRequest: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let scopeGeneration = 0
  let tracked: string[] = []

  function remember(ids: string[]) {
    tracked = ids.slice(0, maxSelection)
    if (client.scope.value)
      client.writeReceiptIds?.(client.scope.value, tracked)
  }

  async function request(action: ManagementAction, signal?: AbortSignal): Promise<ManagementReply> {
    try {
      return await client.request(action, signal)
    }
    catch {
      return { status: signal?.aborted ? 'cancelled' : 'unavailable' }
    }
  }

  function dismissDetail() {
    detailRequest?.abort()
    historyRequest?.abort()
    detail.value = undefined
    history.value = []
    historyCursor.value = undefined
    detailState.value = undefined
    historyState.value = undefined
  }

  async function load(target = 1) {
    clearTimeout(timer)
    listRequest?.abort()
    if (!ready.value)
      return
    const controller = new AbortController()
    listRequest = controller
    rows.value = []
    more.value = false
    listState.value = 'loading'
    const options: ManagementQuery = {
      view: view.value,
      sort: sort.value,
      pageSize,
      cursor: cursors[target - 1],
      filters: kind.value ? { kind: kind.value } : undefined,
    }
    const text = query.value.trim()
    const fetchPage = (cursor?: string) => request(text
      ? { ...options, cursor, type: 'search', query: text, mode: mode.value }
      : { ...options, cursor, type: 'list' }, controller.signal)
    let response = await fetchPage(options.cursor)
    if (controller.signal.aborted)
      return

    if (response.status === 'stale') {
      selection.value = []
      cursors = [undefined]
      dismissDetail()
      // Rebuild nearby pages with fresh cursors. A deep history starts over to bound the work.
      const destination = target <= 3 ? target : 1
      target = 1
      response = await fetchPage()
      while (!controller.signal.aborted && response.status === 'ok' && response.nextCursor && target < destination) {
        cursors.push(response.nextCursor)
        response = await fetchPage(response.nextCursor)
        target++
      }
      if (controller.signal.aborted)
        return
    }
    listState.value = response.status
    if (response.status !== 'ok')
      return
    if (catalog !== undefined && catalog !== response.state?.catalog) {
      selection.value = []
      dismissDetail()
    }
    catalog = response.state?.catalog
    page.value = target
    rows.value = response.items ?? []
    more.value = !!response.nextCursor
    cursors = cursors.slice(0, target)
    if (response.nextCursor)
      cursors.push(response.nextCursor)
  }

  async function inspect(row: ManagedMemory) {
    dismissDetail()
    const controller = new AbortController()
    detailRequest = controller
    detailState.value = 'loading'
    const response = await request({ type: 'detail', item: row.item, revision: row.revision }, controller.signal)
    if (controller.signal.aborted)
      return
    detailState.value = response.status
    detail.value = response.status === 'ok' ? response.item : undefined
    if (detail.value)
      await revisions()
  }

  async function revisions(cursor?: string) {
    if (!detail.value)
      return
    historyRequest?.abort()
    const controller = new AbortController()
    historyRequest = controller
    history.value = []
    historyCursor.value = undefined
    historyState.value = 'loading'
    const response = await request({ type: 'history', item: detail.value.item, cursor, sort: 'newest', pageSize }, controller.signal)
    if (controller.signal.aborted)
      return
    historyState.value = response.status
    if (response.status === 'ok') {
      history.value = response.items ?? []
      historyCursor.value = response.nextCursor
    }
  }

  function selected(row: ManagedMemory) {
    return selection.value.some(item => item.item === row.item && item.expectedRevision === row.revision)
  }

  function toggle(row: ManagedMemory) {
    if (selected(row))
      selection.value = selection.value.filter(item => item.item !== row.item)
    else if (selection.value.length < maxSelection && row.current)
      selection.value = [...selection.value, memoryReference(row)]
  }

  async function refreshPolicy() {
    policyRequest?.abort()
    const controller = new AbortController()
    policyRequest = controller
    const response = await request({ type: 'policy' }, controller.signal)
    if (!controller.signal.aborted)
      policy.value = response.status === 'ok' ? response.policy : undefined
  }

  async function reconcile() {
    if (!ready.value || receiptRequest || busy.value)
      return
    const controller = new AbortController()
    receiptRequest = controller
    try {
      const result = await request({ type: 'pending' }, controller.signal)
      if (controller.signal.aborted || result.status !== 'ok')
        return
      const current = result.pending ?? []
      const previous = new Set([...pending.value.map(receipt => receipt.operation), ...tracked])
      const missing = [...previous].filter(operation => !current.some(receipt => receipt.operation === operation))
      const checks: ManagementReply[] = []
      for (const operation of missing) {
        if (controller.signal.aborted)
          return
        const check = await request({ type: 'status', operation }, controller.signal)
        checks.push(check)
        if (check.status === 'overload' || check.status === 'unavailable')
          break
      }
      if (controller.signal.aborted)
        return
      const terminal = checks.filter(check => (check.receipt && check.receipt.status !== 'pending') || check.status === 'rejected' || check.status === 'stale')
      remember([...current.map(receipt => receipt.operation), ...missing.filter((_, index) => !terminal.includes(checks[index]!))])
      pending.value = [...current, ...checks.flatMap(check => check.receipt?.status === 'pending' ? [check.receipt] : [])]
      if (terminal.length) {
        feedback.value = terminal.some(check => check.status === 'rejected' || check.status === 'stale')
          ? 'rejected'
          : terminal.some(check => check.receipt?.status === 'forgotten') ? 'forgotten' : 'committed'
        selection.value = []
        dismissDetail()
        cursors = [undefined]
        await load()
        if (!controller.signal.aborted)
          await refreshPolicy()
      }
    }
    finally {
      if (receiptRequest === controller)
        receiptRequest = undefined
    }
  }

  async function mutate(input: (
    | Omit<Extract<ManagementAction, { type: 'correct' }>, 'operation'>
    | Omit<Extract<ManagementAction, { type: 'forget' }>, 'operation'>
    | Omit<Extract<ManagementAction, { type: 'set-recall' }>, 'operation'>
  )) {
    if (!ready.value || busy.value || tracked.length >= maxSelection)
      return
    // Do not let an earlier receipt poll replace the new operation list.
    receiptRequest?.abort()
    receiptRequest = undefined
    const operation = nanoid()
    const generation = scopeGeneration
    remember([...tracked, operation])
    busy.value = true
    feedback.value = undefined
    const result = await request({ ...input, operation })
    if (generation !== scopeGeneration)
      return
    const status = result.receipt?.status
    if (status === 'pending' || result.status === 'unavailable' || result.status === 'cancelled') {
      feedback.value = status === 'pending' ? 'pending' : 'unconfirmed'
    }
    else {
      remember(tracked.filter(id => id !== operation))
      feedback.value = status ?? (result.status === 'ok' ? 'unconfirmed' : result.status)
    }
    selection.value = []
    dismissDetail()
    cursors = [undefined]
    if (result.status !== 'overload')
      await refreshView()
    if (generation === scopeGeneration) {
      busy.value = false
      if (tracked.length)
        void reconcile()
      if (input.type === 'correct' && feedback.value === 'stale') {
        const latest = await request({ type: 'history', item: input.item, sort: 'newest', pageSize: 1 })
        const current = latest.items?.find(item => item.current)
        if (current && generation === scopeGeneration)
          await inspect(current)
      }
    }
  }

  async function refreshView() {
    const generation = scopeGeneration
    await load()
    if (generation === scopeGeneration && ready.value)
      await refreshPolicy()
    if (generation === scopeGeneration && ready.value)
      await reconcile()
  }

  const polling = useIntervalFn(async () => {
    if (!policy.value)
      await refreshPolicy()
    if (pending.value.length || tracked.length)
      await reconcile()
  }, 2000, { immediate: false })
  watch([pending, feedback, policy, ready], () => {
    if (ready.value && (!policy.value || pending.value.length || tracked.length))
      polling.resume()
    else
      polling.pause()
  })

  watch([query, kind, view, sort, mode], () => {
    listRequest?.abort()
    selection.value = []
    dismissDetail()
    rows.value = []
    more.value = false
    listState.value = 'loading'
    cursors = [undefined]
    clearTimeout(timer)
    if (ready.value)
      timer = setTimeout(() => void load(), mode.value === 'semantic' ? 400 : 180)
  }, { flush: 'sync' })

  watch([client.scope, ready, () => client.generation?.value], ([scope], [previousScope]) => {
    listRequest?.abort()
    policyRequest?.abort()
    receiptRequest?.abort()
    receiptRequest = undefined
    dismissDetail()
    rows.value = []
    selection.value = []
    policy.value = undefined
    catalog = undefined
    cursors = [undefined]
    page.value = 1
    more.value = false
    clearTimeout(timer)
    scopeGeneration++
    busy.value = false
    feedback.value = undefined
    if (scope !== previousScope) {
      pending.value = []
      tracked = scope ? client.readReceiptIds?.(scope) ?? [] : []
    }
    if (ready.value)
      void refreshView()
  }, { immediate: true, flush: 'sync' })

  onScopeDispose(() => {
    scopeGeneration++
    clearTimeout(timer)
    polling.pause()
    listRequest?.abort()
    policyRequest?.abort()
    receiptRequest?.abort()
    dismissDetail()
  })

  return {
    query,
    mode,
    kind,
    view,
    sort,
    rows,
    detail,
    history,
    historyCursor,
    listState,
    detailState,
    historyState,
    feedback,
    selection,
    pending,
    page,
    more,
    busy,
    policy,
    ready,
    load,
    inspect,
    dismissDetail,
    revisions,
    selected,
    toggle,
    mutate,
    reconcile,
    refreshPolicy,
  }
}
