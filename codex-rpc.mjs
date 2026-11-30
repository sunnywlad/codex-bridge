/**
 * Minimal client for the local Codex app-server daemon (JSON-RPC over WebSocket on a Unix socket).
 *
 * Used by `bridge.mjs wake`: a queued message (`codex queue`) waits in a thread whose last turn was
 * interrupted, even with --resume. Starting a turn through the daemon (`turn/start`) runs it at once,
 * and the TUI holding the thread shows it, since the TUI is a client of the same daemon.
 */
import { randomBytes } from 'node:crypto'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_SOCK = join(homedir(), '.codex', 'app-server-control', 'app-server-control.sock')

function frame(text) {
  const data = Buffer.from(text)
  const mask = randomBytes(4)
  let head
  if (data.length < 126) head = Buffer.from([0x81, 0x80 | data.length])
  else if (data.length < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 0x80 | 126; head.writeUInt16BE(data.length, 2) }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(data.length), 2) }
  for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4]
  return Buffer.concat([head, mask, data])
}

/** Opens a session; returns { call(method, params), close() }. Rejects when the handshake fails. */
export function rpcSession(sock = DEFAULT_SOCK, timeoutMs = 15_000) {
  return new Promise((resolveSession, rejectSession) => {
    const socket = connect(sock)
    const pending = new Map()
    let nextId = 1
    let buf = Buffer.alloc(0)
    let upgraded = false
    const fail = err => {
      for (const { reject } of pending.values()) reject(err)
      pending.clear()
      if (!upgraded) rejectSession(err)
      socket.destroy()
    }
    const timer = setTimeout(() => fail(new Error(`codex daemon: no answer within ${timeoutMs} ms`)), timeoutMs)
    const send = obj => socket.write(frame(JSON.stringify(obj)))
    const call = (method, params) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      send({ jsonrpc: '2.0', id, method, params })
    })
    const session = {
      call,
      close() { clearTimeout(timer); socket.end() },
    }
    socket.on('error', fail)
    socket.on('close', () => fail(new Error('codex daemon: connection closed')))
    socket.on('connect', () => socket.write(
      'GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`))
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk])
      if (!upgraded) {
        const end = buf.indexOf('\r\n\r\n')
        if (end < 0) return
        const status = buf.subarray(0, buf.indexOf('\r\n')).toString()
        buf = buf.subarray(end + 4)
        if (!/^HTTP\/1\.1 101 /.test(status)) return fail(new Error(`codex daemon: handshake refused (${status})`))
        upgraded = true
        call('initialize', { clientInfo: { name: 'codex-bridge-wake', version: '0.1' } })
          .then(() => { send({ jsonrpc: '2.0', method: 'initialized' }); resolveSession(session) })
          .catch(rejectSession)
      }
      while (buf.length >= 2) {
        let len = buf[1] & 0x7f
        let offset = 2
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4 }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); offset = 10 }
        if (buf.length < offset + len) return
        const opcode = buf[0] & 0x0f
        const payload = buf.subarray(offset, offset + len)
        buf = buf.subarray(offset + len)
        if (opcode !== 1) continue
        let msg
        try { msg = JSON.parse(payload.toString()) } catch { continue }
        const waiter = msg.id !== undefined && pending.get(msg.id)
        if (!waiter) continue
        pending.delete(msg.id)
        if (msg.error) waiter.reject(new Error(`codex daemon: ${msg.error.message ?? JSON.stringify(msg.error)}`))
        else waiter.resolve(msg.result)
      }
    })
  })
}

/**
 * Starts a turn on an idle thread. Returns { status: 'started', turnId } or { status: <reason> }
 * without starting anything when the thread is busy ('active') or not loaded ('notLoaded').
 */
export async function wakeThread(threadId, text, sock = DEFAULT_SOCK) {
  const session = await rpcSession(sock)
  try {
    const { thread } = await session.call('thread/read', { threadId })
    const state = thread?.status?.type
    if (state !== 'idle') return { status: state ?? 'unknown' }
    const { turn } = await session.call('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }] })
    return { status: 'started', turnId: turn?.id }
  } finally {
    session.close()
  }
}
