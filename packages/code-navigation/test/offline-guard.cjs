const process = require('node:process')

// Prevent process and network APIs in the installed-bin smoke test.
function blocked() {
  process.stderr.write('Unexpected outbound call in the offline smoke test.\n')
  throw new Error('Blocked during the offline smoke test.')
}

const child = require('node:child_process')

for (const key of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'])
  child[key] = blocked

const net = require('node:net')

net.Socket.prototype.connect = blocked
net.connect = blocked
net.createConnection = blocked
require('node:tls').connect = blocked
for (const client of [require('node:http'), require('node:https')]) {
  client.get = blocked
  client.request = blocked
}

globalThis.fetch = blocked
require('node:module').syncBuiltinESMExports()
