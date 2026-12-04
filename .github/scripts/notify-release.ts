import process from 'node:process'

import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

/** Default international Lark OpenAPI host used by AIRI ops bots. */
const DEFAULT_LARK_OPEN_API_BASE_URL = 'https://open.larksuite.com'

/** Default HTTP timeout for notification and GitHub API calls. */
const REQUEST_TIMEOUT_MS = 15_000

/** Maximum release-note excerpt length kept inside chat notifications. */
const MAX_RELEASE_EXCERPT_CHARS = 1200

/** Maximum number of failed or cancelled jobs listed individually in one workflow alert. */
const MAX_LISTED_FAILED_JOBS = 8

/** Matches semantic release tags such as `v0.16.0` or `v0.16.0-rc.1`. */
const RELEASE_TAG_PATTERN = /^v\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i

export type NotificationTone = 'success' | 'info' | 'failure'

export interface ReleaseEventPayload {
  action?: string
  release?: {
    tag_name?: string
    name?: string
    html_url?: string
    body?: string | null
    prerelease?: boolean
    draft?: boolean
    author?: { login?: string }
  }
  sender?: { login?: string }
  repository?: { full_name?: string, html_url?: string }
}

export interface WorkflowRunEventPayload {
  action?: string
  workflow_run?: {
    id?: number
    name?: string
    event?: string
    head_branch?: string
    head_sha?: string
    conclusion?: string | null
    html_url?: string
    actor?: { login?: string }
    triggering_actor?: { login?: string }
  }
  repository?: { full_name?: string, html_url?: string }
}

export interface WorkflowJobSummary {
  name: string
  conclusion: string | null
}

export interface NotificationContent {
  tone: NotificationTone
  title: string
  summary: string
  metadata: Array<{ label: string, value: string }>
  details?: string[]
  excerpt?: string
  links: Array<{ label: string, url: string }>
}

export interface NotificationPlan {
  notification?: NotificationContent
  skipReason?: string
}

export interface TelegramConfig {
  botToken: string
  chatId: string
  messageThreadId?: number
}

export interface LarkConfig {
  appId: string
  appSecret: string
  chatId: string
  baseUrl: string
}

export interface LarkCard {
  schema: '2.0'
  config: {
    update_multi: true
    width_mode: 'fill'
    summary: { content: string }
  }
  header: {
    template: 'turquoise' | 'orange' | 'red'
    title: { tag: 'plain_text', content: string }
  }
  body: {
    direction: 'vertical'
    padding: '12px'
    elements: Array<{ tag: 'markdown', content: string }>
  }
}

export type FetchLike = typeof fetch

/**
 * Extracts a compact, chat-safe excerpt from Markdown release notes.
 *
 * Strips the trailing GitHub compare link (already shown as a dedicated link)
 * and keeps the output under {@link MAX_RELEASE_EXCERPT_CHARS} characters so
 * neither Telegram nor Lark rejects long releases.
 */
export function summarizeReleaseBody(body: string | null | undefined, maxChars = MAX_RELEASE_EXCERPT_CHARS): string | undefined {
  if (!body)
    return undefined

  const lines = body
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.trimEnd())
    .filter(line => !/^\*\*Full Changelog\*\*:/i.test(line.trim()))

  const compact: string[] = []
  let previousBlank = true
  for (const line of lines) {
    const isBlank = line.trim().length === 0
    if (isBlank && previousBlank)
      continue
    compact.push(line)
    previousBlank = isBlank
  }

  const joined = compact.join('\n').trim()
  if (!joined)
    return undefined

  if (joined.length <= maxChars)
    return joined

  const slice = joined.slice(0, Math.max(0, maxChars - 3))
  const lastNewline = slice.lastIndexOf('\n')
  const cut = lastNewline > maxChars * 0.5 ? slice.slice(0, lastNewline) : slice.trimEnd()
  return `${cut}\n...`
}

/**
 * Plans the notification for a GitHub `release` event.
 *
 * GitHub emits both `published` (with `prerelease: false`) and `released` when
 * a non-prerelease is created directly. Skipping `published` for non-prereleases
 * guarantees exactly one notification across all release lifecycle paths:
 * direct pre-release, draft-to-prerelease, promote-to-stable, and direct stable.
 */
export function planReleaseNotification(payload: ReleaseEventPayload): NotificationPlan {
  const release = payload.release
  if (!release || !release.tag_name)
    return { skipReason: 'Release payload has no tag_name.' }

  if (release.draft)
    return { skipReason: 'Draft releases do not trigger notifications.' }

  const action = payload.action
  const isPrerelease = Boolean(release.prerelease)

  if (action === 'published' && !isPrerelease)
    return { skipReason: 'Non-prerelease published event is handled by the released event.' }

  if (action !== 'published' && action !== 'released')
    return { skipReason: `Unsupported release action: ${action ?? 'unknown'}.` }

  const tag = release.tag_name
  const repo = payload.repository?.full_name ?? 'moeru-ai/airi'
  const actor = payload.sender?.login ?? release.author?.login ?? 'unknown'
  const releaseUrl = release.html_url ?? `https://github.com/${repo}/releases/tag/${tag}`
  const excerpt = summarizeReleaseBody(release.body)

  if (isPrerelease) {
    return {
      notification: {
        tone: 'info',
        title: `AIRI ${tag} Pre-release Published`,
        summary: `AIRI ${tag} pre-release published to Canary.`,
        metadata: [
          { label: 'Version', value: tag },
          { label: 'Channel', value: 'Canary (Pre-release)' },
          { label: 'Repository', value: repo },
          { label: 'Triggered by', value: actor },
        ],
        details: ['Release builds for desktop, mobile, and distribution pipelines have started.'],
        excerpt,
        links: [{ label: 'Release page', url: releaseUrl }],
      },
    }
  }

  return {
    notification: {
      tone: 'success',
      title: `AIRI ${tag} Stable Release Published`,
      summary: `AIRI ${tag} is now live on Stable.`,
      metadata: [
        { label: 'Version', value: tag },
        { label: 'Channel', value: 'Stable' },
        { label: 'Repository', value: repo },
        { label: 'Triggered by', value: actor },
      ],
      details: ['Stable promotion has been triggered for desktop users.'],
      excerpt,
      links: [{ label: 'Release page', url: releaseUrl }],
    },
  }
}

/**
 * Plans the notification for a completed release `workflow_run` event.
 *
 * Filters out scheduled Nightly runs and regular `main` push dev runs so only
 * actual version releases (`release` events or `push` events on `v*` tags)
 * notify the release channels.
 */
export function planWorkflowRunNotification(
  payload: WorkflowRunEventPayload,
  jobs: readonly WorkflowJobSummary[] = [],
): NotificationPlan {
  const run = payload.workflow_run
  if (!run)
    return { skipReason: 'Workflow run payload is missing.' }

  if (payload.action && payload.action !== 'completed')
    return { skipReason: `Ignoring non-completed workflow_run action: ${payload.action}.` }

  if (run.conclusion === 'skipped')
    return { skipReason: 'Skipped workflow runs do not send notifications.' }

  const isReleaseEvent = run.event === 'release'
  const isVersionTagPush = run.event === 'push' && typeof run.head_branch === 'string' && RELEASE_TAG_PATTERN.test(run.head_branch)

  if (!isReleaseEvent && !isVersionTagPush)
    return { skipReason: `Ignoring non-release workflow trigger (${run.event ?? 'unknown'} on ${run.head_branch ?? 'unknown'}).` }

  const repo = payload.repository?.full_name ?? 'moeru-ai/airi'
  const workflowName = run.name ?? 'Release Workflow'
  const ref = run.head_branch ?? run.head_sha?.slice(0, 7) ?? 'unknown'
  const conclusion = run.conclusion ?? 'unknown'
  const isSuccess = conclusion === 'success'
  const statusLabel = isSuccess ? 'Succeeded' : conclusion === 'cancelled' ? 'Cancelled' : 'Failed'
  const actor = run.triggering_actor?.login ?? run.actor?.login ?? 'unknown'

  const details: string[] = []
  if (jobs.length > 0) {
    const succeededCount = jobs.filter(job => job.conclusion === 'success').length
    const failedJobs = jobs.filter(job => job.conclusion === 'failure' || job.conclusion === 'timed_out')
    const cancelledJobs = jobs.filter(job => job.conclusion === 'cancelled')
    const skippedCount = jobs.filter(job => job.conclusion === 'skipped').length

    const counts = [`${succeededCount} passed`]
    if (failedJobs.length > 0)
      counts.push(`${failedJobs.length} failed`)
    if (cancelledJobs.length > 0)
      counts.push(`${cancelledJobs.length} cancelled`)
    if (skippedCount > 0)
      counts.push(`${skippedCount} skipped`)
    details.push(`Jobs: ${counts.join(', ')}`)

    const problematic = [...failedJobs, ...cancelledJobs]
    for (const job of problematic.slice(0, MAX_LISTED_FAILED_JOBS))
      details.push(`${job.conclusion === 'cancelled' ? 'Cancelled' : 'Failed'}: ${job.name}`)

    if (problematic.length > MAX_LISTED_FAILED_JOBS)
      details.push(`...and ${problematic.length - MAX_LISTED_FAILED_JOBS} more`)
  }

  const links: Array<{ label: string, url: string }> = []
  if (run.html_url)
    links.push({ label: 'Workflow run', url: run.html_url })
  if (RELEASE_TAG_PATTERN.test(ref))
    links.push({ label: `Release ${ref}`, url: `https://github.com/${repo}/releases/tag/${ref}` })

  return {
    notification: {
      tone: isSuccess ? 'success' : 'failure',
      title: `${workflowName} (${ref}) ${statusLabel}`,
      summary: `${workflowName} for ${ref} ${statusLabel.toLowerCase()}.`,
      metadata: [
        { label: 'Workflow', value: workflowName },
        { label: 'Version', value: ref },
        { label: 'Result', value: statusLabel },
        { label: 'Triggered by', value: actor },
      ],
      details: details.length > 0 ? details : undefined,
      links,
    },
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function escapeHtmlAttribute(text: string): string {
  return escapeHtml(text).replace(/"/g, '&quot;')
}

/**
 * Formats a notification as a Telegram HTML message.
 *
 * Uses HTML parse mode instead of MarkdownV2 so dots, hyphens, and parentheses
 * in version numbers and job names never cause Telegram parse errors.
 */
export function formatTelegramHtml(notification: NotificationContent): string {
  const sections: string[] = [
    `<b>${escapeHtml(notification.title)}</b>`,
    notification.metadata
      .map(item => `<b>${escapeHtml(item.label)}:</b> ${escapeHtml(item.value)}`)
      .join('\n'),
  ]

  if (notification.details && notification.details.length > 0)
    sections.push(notification.details.map(line => `- ${escapeHtml(line)}`).join('\n'))

  if (notification.excerpt)
    sections.push(`<b>Release notes</b>\n${escapeHtml(notification.excerpt)}`)

  if (notification.links.length > 0) {
    sections.push(
      notification.links
        .map(link => `<a href="${escapeHtmlAttribute(link.url)}">${escapeHtml(link.label)}</a>`)
        .join(' | '),
    )
  }

  return sections.join('\n\n')
}

/**
 * Formats a notification as a Lark Card JSON 2.0 interactive card.
 */
export function buildLarkCard(notification: NotificationContent): LarkCard {
  const template = notification.tone === 'failure'
    ? 'red'
    : notification.tone === 'info'
      ? 'orange'
      : 'turquoise'

  const blocks: string[] = [
    notification.metadata.map(item => `**${item.label}**: ${item.value}`).join('\n'),
  ]

  if (notification.details && notification.details.length > 0)
    blocks.push(notification.details.map(line => `- ${line}`).join('\n'))

  if (notification.excerpt)
    blocks.push(`**Release notes**\n${notification.excerpt}`)

  if (notification.links.length > 0)
    blocks.push(notification.links.map(link => `[${link.label}](${link.url})`).join(' | '))

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'fill',
      summary: { content: notification.summary },
    },
    header: {
      template,
      title: { tag: 'plain_text', content: notification.title },
    },
    body: {
      direction: 'vertical',
      padding: '12px',
      elements: [{ tag: 'markdown', content: blocks.join('\n\n') }],
    },
  }
}

export async function sendTelegramNotification(
  config: TelegramConfig,
  notification: NotificationContent,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  const payload: Record<string, unknown> = {
    chat_id: config.chatId,
    text: formatTelegramHtml(notification),
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
  }
  if (config.messageThreadId !== undefined)
    payload.message_thread_id = config.messageThreadId

  const response = await fetchImpl(`https://api.telegram.org/bot${config.botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })

  const body = await response.json() as { ok?: boolean, description?: string }
  if (!response.ok || !body.ok)
    throw new Error(`Telegram sendMessage failed (${response.status}): ${body.description ?? response.statusText}`)
}

export async function sendLarkNotification(
  config: LarkConfig,
  notification: NotificationContent,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  const baseUrl = config.baseUrl.replace(/\/+$/, '')

  const tokenResponse = await fetchImpl(`${baseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      app_id: config.appId,
      app_secret: config.appSecret,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const tokenBody = await tokenResponse.json() as { code?: number, msg?: string, tenant_access_token?: string }
  if (!tokenResponse.ok || tokenBody.code !== 0 || !tokenBody.tenant_access_token)
    throw new Error(`Lark tenant token request failed (${tokenResponse.status}): ${tokenBody.msg ?? tokenResponse.statusText}`)

  const messageResponse = await fetchImpl(`${baseUrl}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${tokenBody.tenant_access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      receive_id: config.chatId,
      msg_type: 'interactive',
      content: JSON.stringify(buildLarkCard(notification)),
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const messageBody = await messageResponse.json() as { code?: number, msg?: string }
  if (!messageResponse.ok || (messageBody.code ?? 0) !== 0)
    throw new Error(`Lark message send failed (${messageResponse.status}): ${messageBody.msg ?? messageResponse.statusText}`)
}

async function fetchWorkflowJobs(
  repo: string,
  runId: number,
  token: string,
  fetchImpl: FetchLike = fetch,
): Promise<WorkflowJobSummary[]> {
  try {
    const response = await fetchImpl(
      `https://api.github.com/repos/${repo}/actions/runs/${runId}/jobs?per_page=100`,
      {
        headers: {
          'Accept': 'application/vnd.github+json',
          'Authorization': `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    )
    if (!response.ok)
      return []

    const data = await response.json() as { jobs?: Array<{ name?: string, conclusion?: string | null }> }
    return (data.jobs ?? [])
      .filter((job): job is { name: string, conclusion?: string | null } => typeof job.name === 'string')
      .map(job => ({ name: job.name, conclusion: job.conclusion ?? null }))
  }
  catch {
    // Safe fallback: send the workflow-level conclusion even if job breakdown lookup fails.
    return []
  }
}

async function fetchReleaseByTag(
  repo: string,
  tag: string,
  token: string,
  fetchImpl: FetchLike = fetch,
): Promise<ReleaseEventPayload['release']> {
  const response = await fetchImpl(
    `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`,
    {
      headers: {
        'Accept': 'application/vnd.github+json',
        'Authorization': `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  )
  if (!response.ok)
    throw new Error(`Failed to load release ${tag} (${response.status}): ${response.statusText}`)

  return await response.json() as ReleaseEventPayload['release']
}

function readTelegramConfig(env: NodeJS.ProcessEnv): TelegramConfig | undefined {
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim()
  const chatId = env.TELEGRAM_CHAT_ID?.trim()
  if (!botToken || !chatId)
    return undefined

  const rawThreadId = env.TELEGRAM_MESSAGE_THREAD_ID?.trim()
  let messageThreadId: number | undefined
  if (rawThreadId) {
    const parsed = Number.parseInt(rawThreadId, 10)
    if (!Number.isSafeInteger(parsed) || parsed < 1)
      throw new TypeError(`Invalid TELEGRAM_MESSAGE_THREAD_ID: ${rawThreadId}`)
    messageThreadId = parsed
  }

  return { botToken, chatId, messageThreadId }
}

function readLarkConfig(env: NodeJS.ProcessEnv): LarkConfig | undefined {
  const appId = env.LARK_APP_ID?.trim()
  const appSecret = env.LARK_APP_SECRET?.trim()
  const chatId = env.LARK_CHAT_ID?.trim()
  if (!appId || !appSecret || !chatId)
    return undefined

  return {
    appId,
    appSecret,
    chatId,
    baseUrl: env.LARK_OPEN_API_BASE_URL?.trim() || DEFAULT_LARK_OPEN_API_BASE_URL,
  }
}

function describeFailure(reason: unknown): string {
  if (typeof reason === 'object' && reason !== null && 'message' in reason && typeof reason.message === 'string')
    return reason.message
  return String(reason)
}

/**
 * CLI entry point for `.github/workflows/notify-release.yml`.
 *
 * Call stack:
 *
 * main
 *   -> {@link planReleaseNotification} | {@link planWorkflowRunNotification}
 *     -> {@link sendTelegramNotification} / {@link sendLarkNotification}
 */
async function main(): Promise<void> {
  const eventName = process.env.GITHUB_EVENT_NAME ?? ''
  const eventPath = process.env.GITHUB_EVENT_PATH ?? ''
  const githubToken = process.env.GITHUB_TOKEN ?? ''
  const repo = process.env.GITHUB_REPOSITORY ?? 'moeru-ai/airi'
  const dryRun = process.env.DRY_RUN === 'true'

  let plan: NotificationPlan
  if (eventName === 'workflow_dispatch') {
    const tag = process.env.DISPATCH_TAG?.trim()
    if (!tag) {
      console.info('No tag provided for workflow_dispatch; skipping notification.')
      return
    }
    const release = await fetchReleaseByTag(repo, tag, githubToken)
    plan = planReleaseNotification({
      action: release?.prerelease ? 'published' : 'released',
      release,
      sender: { login: process.env.GITHUB_ACTOR ?? 'manual' },
      repository: { full_name: repo },
    })
  }
  else {
    const rawEvent = JSON.parse(await readFile(eventPath, 'utf-8')) as ReleaseEventPayload & WorkflowRunEventPayload
    if (eventName === 'release') {
      plan = planReleaseNotification(rawEvent)
    }
    else if (eventName === 'workflow_run') {
      const runId = rawEvent.workflow_run?.id
      const jobs = runId && githubToken ? await fetchWorkflowJobs(repo, runId, githubToken) : []
      plan = planWorkflowRunNotification(rawEvent, jobs)
    }
    else {
      plan = { skipReason: `Unsupported event: ${eventName || 'unknown'}.` }
    }
  }

  if (!plan.notification) {
    console.info(`Skipped release notification: ${plan.skipReason ?? 'no notification planned'}`)
    return
  }

  if (dryRun) {
    console.info('DRY_RUN=true; rendered notifications without sending.')
    console.info('--- Telegram HTML ---')
    console.info(formatTelegramHtml(plan.notification))
    console.info('--- Lark Card JSON ---')
    console.info(JSON.stringify(buildLarkCard(plan.notification), null, 2))
    return
  }

  const telegramConfig = readTelegramConfig(process.env)
  const larkConfig = readLarkConfig(process.env)
  const deliveries: Array<{ channel: string, run: Promise<void> }> = []

  if (telegramConfig)
    deliveries.push({ channel: 'Telegram', run: sendTelegramNotification(telegramConfig, plan.notification) })
  else
    console.info('Telegram credentials not configured; skipping Telegram notification.')

  if (larkConfig)
    deliveries.push({ channel: 'Lark', run: sendLarkNotification(larkConfig, plan.notification) })
  else
    console.info('Lark credentials not configured; skipping Lark notification.')

  if (deliveries.length === 0)
    return

  const results = await Promise.allSettled(deliveries.map(item => item.run))
  const errors: string[] = []
  for (let index = 0; index < results.length; index++) {
    const result = results[index]
    const channel = deliveries[index].channel
    if (result.status === 'fulfilled') {
      console.info(`Sent ${channel} release notification: ${plan.notification.title}`)
    }
    else {
      errors.push(`${channel}: ${describeFailure(result.reason)}`)
    }
  }

  if (errors.length > 0)
    throw new Error(`One or more release notifications failed: ${errors.join('; ')}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}
