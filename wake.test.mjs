import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const BRIDGE = new URL('./bridge.mjs', import.meta.url).pathname

// Fake daemon: WebSocket handshake, then answers JSON-RPC calls; records every method received.
function fakeDaemon(t, threadStatus) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-bridge-wake-'))
  const sock = join(dir, 'daemon.sock')
  const calls = []
  const server = createServer(socket => {
    let buf = Buffer.alloc(0)
    let upgraded = false
    const reply = obj => {
      const data = Buffer.from(JSON.stringify(obj))
      const head = data.length < 126 ? Buffer.from([0x81, data.length]) : Buffer.from([0x81, 126, data.length >> 8, data.length & 0xff])
      socket.write(Buffer.concat([head, data]))
    }
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk])
      if (!upgraded) {
        const end = buf.indexOf('\r\n\r\n')
        if (end < 0) return
        buf = buf.subarray(end + 4)
        upgraded = true
        socket.write('HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n')
      }
      while (buf.length >= 2) {
        let len = buf[1] & 0x7f
        let offset = 2
        if (len === 126) { len = buf.readUInt16BE(2); offset = 4 }
        if (buf.length < offset + 4 + len) return
        const mask = buf.subarray(offset, offset + 4)
        const data = Buffer.from(buf.subarray(offset + 4, offset + 4 + len))
        buf = buf.subarray(offset + 4 + len)
        for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4]
        const msg = JSON.parse(data.toString())
        calls.push(msg)
        if (msg.id === undefined) continue
        if (msg.method === 'initialize') reply({ id: msg.id, result: { userAgent: 'fake' } })
        else if (msg.method === 'thread/read') reply({ id: msg.id, result: { thread: { id: msg.params.threadId, status: threadStatus } } })
        else if (msg.method === 'turn/start') reply({ id: msg.id, result: { turn: { id: 'turn-1', status: 'inProgress' } } })
      }
    })
  })
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }) })
  return new Promise(resolve => server.listen(sock, () => resolve({ sock, calls })))
}

// The fake daemon runs in this process, so the CLI must run asynchronously.
function spawnAsync(sock, ...args) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [BRIDGE, 'wake', ...args], { env: { ...process.env, CODEX_BRIDGE_DAEMON_SOCK: sock } })
    let stdout = '', stderr = ''
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

test('wake starts a turn on an idle thread with the message text', async t => {
  const { sock, calls } = await fakeDaemon(t, { type: 'idle' })
  const result = await spawnAsync(sock, '--thread', 'thread-a', 'Reprise', 'du', 'travail')
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /turn turn-1 started on thread thread-a/)
  const start = calls.find(c => c.method === 'turn/start')
  assert.deepEqual(start.params, { threadId: 'thread-a', input: [{ type: 'text', text: 'Reprise du travail', text_elements: [] }] })
})

test('wake refuses a busy thread and starts nothing', async t => {
  const { sock, calls } = await fakeDaemon(t, { type: 'active', activeFlags: [] })
  const result = await spawnAsync(sock, '--thread', 'thread-a', 'Reprise')
  assert.equal(result.code, 2)
  assert.match(result.stderr, /is active: a turn is running; use codex queue/)
  assert.equal(calls.some(c => c.method === 'turn/start'), false)
})

test('wake refuses a thread no client holds', async t => {
  const { sock, calls } = await fakeDaemon(t, { type: 'notLoaded' })
  const result = await spawnAsync(sock, '--thread', 'thread-a', 'Reprise')
  assert.equal(result.code, 2)
  assert.match(result.stderr, /is notLoaded: no client holds the thread; use codex queue --resume/)
  assert.equal(calls.some(c => c.method === 'turn/start'), false)
})

test('wake without a message prints its usage', () => {
  const result = spawnSync(process.execPath, [BRIDGE, 'wake', '--thread', 'thread-a'], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /usage: bridge.mjs wake --thread <UUID> <message>/)
})
