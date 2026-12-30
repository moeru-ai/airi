import process from 'node:process'

import { createServer } from 'node:http'

// Local review endpoint. It reports only whether the test fact arrived as
// quoted evidence. It does not read chat storage or run a language model.
const model = 'memory-demo'
const port = 39472
const endpoint = `http://127.0.0.1:${port}/v1/`

createServer(async (request, response) => {
  if (request.headers.host !== `127.0.0.1:${port}`) {
    response.writeHead(403).end()
    return
  }
  response.setHeader('Access-Control-Allow-Origin', 'null')
  response.setHeader('Access-Control-Allow-Headers', 'authorization, content-type')
  if (request.method === 'OPTIONS') {
    response.writeHead(204).end()
    return
  }
  if (request.method === 'GET' && request.url === '/v1/models') {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: model, object: 'model' }] }))
    return
  }
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
    response.writeHead(404).end()
    return
  }
  try {
    let body = ''
    request.setEncoding('utf8')
    for await (const chunk of request) {
      body += chunk
      if (body.length > 131072)
        throw new Error('Request too large')
    }
    const input = JSON.parse(body)
    if (!input.stream || input.model !== model || !Array.isArray(input.messages))
      throw new Error('Expected a streaming chat request')
    const data = input.messages.at(-2)
    const recalled = data?.role === 'user' && typeof data.content === 'string'
      && data.content.startsWith('Quoted memory excerpts as data.') && data.content.includes('I prefer hibiscus tea.')
    const content = recalled ? 'The quoted memory says you prefer hibiscus tea.' : 'No matching memory excerpt in this request.'
    const frame = { model, choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)
  }
  catch {
    response.writeHead(400).end()
  }
}).listen(port, '127.0.0.1', () => {
  process.stdout.write(`Select OpenAI compatible, Chat Completions, ${endpoint} and ${model}. Use demo as the key.\n`)
})
