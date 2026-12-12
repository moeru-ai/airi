const ids = ['db', 'redis', 'rustfs', 'rustfs-init', 'api', 'auth', 'caddy', 'llm', 'tts', 'connection']
const element = id => document.getElementById(id)
let snapshot
let messages
let bridgeUrl
let busy = false
let startError = false
let verifiedSession
let observedSession
let browserError = false
let browserTimer

function render() {
  if (observedSession !== snapshot.session) {
    observedSession = snapshot.session
    verifiedSession = undefined
    browserError = false
  }
  const localReady = snapshot.ready && verifiedSession === snapshot.session
  const failed = snapshot.steps.find(step => step.status === 'error')
  element('headline').textContent = messages[localReady ? 'complete' : failed || browserError ? 'failed' : snapshot.running || snapshot.ready ? 'running' : 'idle']
  element('overall').textContent = messages[localReady ? 'verified' : failed || browserError ? 'retryHint' : 'sequenceHint']
  element('start').textContent = messages[failed || browserError ? 'retry' : 'start']
  element('start').disabled = snapshot.running || busy || (snapshot.ready && !localReady && !browserError)
  element('open').disabled = !localReady
  element('progress').value = snapshot.steps.filter(step => step.status === 'ready').length
  element('rows').setAttribute('aria-busy', String(snapshot.running))
  for (const step of snapshot.steps) {
    const row = element(`step-${step.id}`)
    row.className = `row ${step.status}`
    row.querySelector('.status').textContent = messages.states[step.status]
    row.querySelector('.detail').textContent = step.error
      ? `${messages.errorHint} (${step.error})`
      : messages.details[step.detail] || messages.details.checking
  }
  element('log').textContent = snapshot.log.map((line) => {
    const [id, key] = line.split(': ')
    return `${messages.names[id]}: ${messages.details[key] || messages.states[key] || messages.errorHint}`
  }).join('\n')
  element('notice').hidden = !failed && !startError && !browserError
  element('notice').textContent = startError ? messages.startFailed : browserError ? messages.browserFailed : failed ? `${messages.names[failed.id]}: ${messages.retryHint}` : ''
  const targetUrl = browserError ? undefined : snapshot.bridgeUrl || (snapshot.ready && !localReady ? `http://127.0.0.1:5173/?local-launcher=${snapshot.session}` : undefined)
  if (bridgeUrl !== targetUrl) {
    clearTimeout(browserTimer)
    bridgeUrl = targetUrl
    element('bridge').replaceChildren()
    if (bridgeUrl) {
      const frame = document.createElement('iframe')
      frame.title = messages.connection
      frame.src = bridgeUrl
      element('bridge').append(frame)
      browserTimer = setTimeout(() => {
        browserError = true
        render()
      }, 240_000)
    }
  }
}

async function poll() {
  try {
    const response = await fetch('/api/status')
    if (!response.ok)
      throw new Error('status')
    snapshot = await response.json()
    render()
  }
  catch {
    element('headline').textContent = messages.disconnected
    element('overall').textContent = messages.reconnect
    element('start').disabled = true
    element('open').disabled = true
  }
  finally {
    setTimeout(poll, 1000)
  }
}

element('start').addEventListener('click', async () => {
  if (!snapshot || busy)
    return
  busy = true
  startError = false
  render()
  try {
    const response = await fetch('/api/start', { method: 'POST', headers: { 'X-Launcher-Session': snapshot.session } })
    if (!response.ok)
      throw new Error('start')
    snapshot = await response.json()
  }
  catch {
    startError = true
  }
  finally {
    busy = false
    render()
  }
})
element('open').addEventListener('click', () => {
  if (snapshot?.ready && verifiedSession === snapshot.session)
    window.open(snapshot.webUrl, '_blank', 'noopener,noreferrer')
})
window.addEventListener('message', (event) => {
  const frame = element('bridge').querySelector('iframe')
  if (event.origin !== 'http://127.0.0.1:5173' || event.source !== frame?.contentWindow
    || event.data?.type !== 'local-launcher' || event.data.session !== snapshot?.session) {
    return
  }
  if (event.data.ok === true)
    verifiedSession = snapshot.session
  else
    browserError = true
  render()
})
element('theme').addEventListener('click', () => {
  document.documentElement.dataset.theme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'
})

async function initialize() {
  const locale = navigator.language.startsWith('ru') ? 'ru' : 'en'
  document.documentElement.lang = locale
  document.documentElement.dataset.theme = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
  const response = await fetch(`/locales/${locale}`)
  messages = await response.json()
  document.querySelectorAll('[data-text]').forEach((node) => {
    node.textContent = messages[node.dataset.text]
  })
  element('theme').setAttribute('aria-label', messages.theme)
  element('progress').setAttribute('aria-label', messages.order)
  for (const [index, id] of ids.entries()) {
    const row = document.createElement('div')
    row.id = `step-${id}`
    row.className = 'row queued'
    const number = document.createElement('span')
    number.className = 'num'
    number.textContent = String(index + 1).padStart(2, '0')
    const content = document.createElement('div')
    const name = document.createElement('div')
    name.className = 'name'
    name.textContent = messages.names[id]
    const detail = document.createElement('div')
    detail.className = 'detail'
    detail.textContent = messages.details.waiting
    content.append(name, detail)
    const status = document.createElement('span')
    status.className = 'status'
    status.textContent = messages.states.queued
    row.append(number, content, status)
    element('rows').append(row)
  }
  await poll()
}
void initialize()
