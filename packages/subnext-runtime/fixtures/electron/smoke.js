// Native browser modules retain their file extensions because this fixture has no renderer bundler.
async function smoke() {
  const { SubnextClient } = await import(new URL('./client/client.js', import.meta.url).href)
  const { connection } = await import(new URL('./connection.js', import.meta.url).href)

  const output = document.querySelector('#result')
  const client = new SubnextClient(connection)
  try {
    output.dataset.stage = 'connect'
    await client.ready()
    output.dataset.stage = 'synchronize'
    await client.synchronize([{ id: 'drink', scope: 'airi', summary: 'Favorite tea', text: 'The favorite tea is jasmine.' }])
    output.dataset.stage = 'recall'
    const request = { persona: 'airi', query: 'favorite tea', budgetTokens: 2048, budgetBytes: 8192 }
    const recalled = JSON.stringify(await client.recall(request)).includes('jasmine')
    const isolated = (await client.recall({ ...request, persona: 'other' })).hits.length === 0
    output.dataset.stage = 'forget'
    await client.synchronize([])
    const forgotten = (await client.recall(request)).hits.length === 0
    output.textContent = JSON.stringify({ recalled, isolated, forgotten })
    output.dataset.state = recalled && isolated && forgotten ? 'passed' : 'failed'
  }
  catch {
    output.textContent = `Packaged renderer memory check failed at ${output.dataset.stage}.`
    output.dataset.state = 'failed'
  }
  finally {
    client.dispose()
  }
}

void smoke()
