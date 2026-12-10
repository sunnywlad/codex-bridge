#!/usr/bin/env node
/**
 * Codex Bridge — Claude Code / Antigravity <-> Codex CLI in one folder, through named chats.
 *
 *   node bridge.mjs hook        Stop + UserPromptSubmit/PreInvocation hook (side auto-detected)
 *   node bridge.mjs channel     Claude Code channel (MCP over stdio): pushes Codex's messages into Claude
 *   node bridge.mjs agy-channel Antigravity channel daemon: polls chat and delivers via agentapi
 *   node bridge.mjs say ...     append a message as the human observer
 *   node bridge.mjs relay ...   relay queued Codex messages independently of Claude
 *   node bridge.mjs clear ...   clear one named conversation's transcript
 *
 * Chats live in ./.codex-bridge/<name>/chat.md (or chat.md at the root for default).
 * One block per message:
 *
 *   ## codex @ 2026-09-08T10:15:02.113Z
 *   text...
 *
 * A reply addressed with @claude, @agy, or @codex opens the default bridge. Named bridges use
 * @claude <name>:, @agy <name>:, or @codex <name>:. Only explicitly addressed replies are forwarded.
 * Claude gets it through its channel, or at its next prompt when the channel is disabled.
 * Antigravity gets it through agy-channel (agentapi send-message), or at PreInvocation when inactive.
 * Codex returns idle after sending; the peer queues a wake and Codex's prompt hook reads the reply.
 * Messages already waiting at Codex's Stop are returned immediately as its next prompt. [WAITING] at the start or end of
 * a reply means listen only; [DONE] ends the conversation; a new @claude/@agy/@codex reply reopens it.
 *
 * Per-side state in ./.codex-bridge/<side>.json: how many blocks that side has seen.
 */
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, renameSync, rmSync, statSync, watch, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { channelResponse } from './channel-protocol.mjs'
import { findClaudePane, idleCompactDecision } from './idle-compact.mjs'

const VERSION = '0.2.0'
const WAIT_MS = Number(process.env.CODEX_BRIDGE_WAIT_MS ?? 570_000) // stay under the 600s hook timeout
const MAX_MSGS = 40
const TRACE_MAX_BYTES = 1_000_000
const QUEUE_RETRIES = 3
const DEFAULT_QUEUE_RETRY_DELAYS_MS = [1000, 3000]
const MARK = /^## (claude|agy|codex|user|bridge) @ \d{4}-\d\d-\d\dT[\d:.]+Z$/
const SIDES = ['claude', 'agy', 'codex']
const NAMES = { claude: 'Claude Code', agy: 'Antigravity', codex: 'Codex CLI' }
const execFileAsync = promisify(execFile)

let ROOT, DIR, CHAT, MARKER, AGY_MARKER, WAITING, BRIDGE_NAME
function setDir(cwd, name = 'default') {
  ROOT = join(cwd, '.codex-bridge')
  BRIDGE_NAME = name
  DIR = name === 'default' ? ROOT : join(ROOT, name)
  CHAT = join(DIR, 'chat.md')
  MARKER = join(DIR, 'claude.channel') // pid of the channel process that delivers to Claude
  AGY_MARKER = join(DIR, 'agy.channel') // pid of the agy-channel process that delivers to Antigravity
  WAITING = join(DIR, 'codex.waiting')
}

function trace(event, details = {}) {
  try {
    mkdirSync(DIR, { recursive: true })
    const file = join(DIR, 'events.jsonl')
    if (existsSync(file) && statSync(file).size >= TRACE_MAX_BYTES) {
      const previous = join(DIR, 'events.previous.jsonl')
      rmSync(previous, { force: true })
      renameSync(file, previous)
    }
    appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), event, bridge: BRIDGE_NAME, pid: process.pid, ...details }) + '\n')
  } catch {} // diagnostics must never affect bridge delivery
}

const validName = name => typeof name === 'string' && /^[a-z][a-z0-9_-]{0,39}$/.test(name)
const sessionFile = (side, id) => join(ROOT, 'sessions', `${side}-${createHash('sha256').update(id).digest('hex')}.json`)
function claudeSession(id) {
  try {
    for (const name of readdirSync(join(homedir(), '.claude', 'sessions'))) {
      if (!/^\d+\.json$/.test(name)) continue
      try {
        const entry = JSON.parse(readFileSync(join(homedir(), '.claude', 'sessions', name), 'utf8'))
        if (entry.sessionId === id && typeof entry.cwd === 'string' && Number.isInteger(entry.pid)) return entry
      } catch {}
    }
  } catch {}
}
function claudePid(id) {
  const session = claudeSession(id)
  if (session?.cwd === dirname(ROOT)) return session.pid
}
const shellArg = s => (/^[A-Za-z0-9_./:-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`)
function agyAncestorCwd() {
  if (process.env.CODEX_BRIDGE_AGY_CWD) return resolve(process.env.CODEX_BRIDGE_AGY_CWD)
  let pid = process.ppid
  for (let i = 0; i < 8 && pid > 1; i++) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const start = stat.indexOf('(')
      const end = stat.lastIndexOf(')')
      if (start < 0 || end < 0) break
      const comm = stat.slice(start + 1, end)
      if (comm === 'agy' || comm === 'antigravity') return resolve(readlinkSync(`/proc/${pid}/cwd`))
      pid = Number(stat.slice(end + 2).split(' ')[1])
    } catch { break }
  }
}
function hasCodexThread(dir, name) {
  const bridgeDir = name === 'default' ? join(dir, '.codex-bridge') : join(dir, '.codex-bridge', name)
  try {
    const thread = JSON.parse(readFileSync(join(bridgeDir, 'codex.json'), 'utf8')).thread
    return typeof thread === 'string' && thread.trim().length > 0
  } catch { return false }
}
function resolveAgyCwd(input, id) {
  const candidates = []
  const addCandidate = p => {
    if (typeof p === 'string' && p.trim()) {
      const abs = resolve(p)
      if (!candidates.includes(abs)) candidates.push(abs)
    }
  }
  if (Array.isArray(input.workspacePaths)) {
    for (const p of input.workspacePaths) addCandidate(p)
  }
  addCandidate(input.cwd)
  if (!candidates.length) addCandidate(process.cwd())
  if (candidates.length === 1) return candidates[0]

  const anc = agyAncestorCwd()
  if (anc) {
    const exact = candidates.find(c => c === anc)
    if (exact) return exact
    const parent = candidates
      .filter(c => (c === '/' ? anc.startsWith('/') : anc.startsWith(c + '/')))
      .sort((a, b) => b.length - a.length)[0]
    if (parent) return parent
  }

  if (id) {
    const hash = createHash('sha256').update(id).digest('hex')
    const existing = candidates.find(dir => existsSync(join(dir, '.codex-bridge', 'sessions', `agy-${hash}.json`)))
    if (existing) return existing
  }

  if (input.hookEventName === 'PreInvocation') {
    const requested = namedPrompt(input.lastUserInput)
    if (requested) {
      const withCodex = candidates.find(dir => hasCodexThread(dir, requested))
      if (withCodex) return withCodex
      const withChat = candidates.find(dir => {
        const bridgeDir = requested === 'default' ? join(dir, '.codex-bridge') : join(dir, '.codex-bridge', requested)
        return existsSync(join(bridgeDir, 'chat.md'))
      })
      if (withChat) return withChat
    }
  }

  return input.cwd ? resolve(input.cwd) : candidates[0]
}
function sessionName(side, id) {
  if (!id) return 'default'
  try { return JSON.parse(readFileSync(sessionFile(side, id), 'utf8')).name } catch { return 'default' }
}
function activePeer() {
  try {
    return JSON.parse(readFileSync(join(DIR, 'peer.json'), 'utf8')).peer === 'agy' ? 'agy' : 'claude'
  } catch {
    return 'claude'
  }
}
function member(side, id, name) {
  if (!id || !validName(name)) return
  const pid = side === 'claude' ? (claudePid(id) ?? process.ppid) : process.ppid
  mkdirSync(join(ROOT, 'sessions'), { recursive: true })
  writeFileSync(join(ROOT, '.gitignore'), '*\n')
  let existingSession = {}
  try { existingSession = JSON.parse(readFileSync(sessionFile(side, id), 'utf8')) } catch {}
  writeFileSync(sessionFile(side, id), JSON.stringify({ ...existingSession, id, name, pid }))
  mkdirSync(DIR, { recursive: true })
  try {
    const previous = JSON.parse(readFileSync(join(DIR, `${side}.member.json`), 'utf8'))
    if (previous.id !== id) {
      const marker = side === 'claude' ? MARKER : side === 'agy' ? AGY_MARKER : WAITING
      rmSync(marker, { force: true })
    }
  } catch {}
  writeFileSync(join(DIR, `${side}.member.json`), JSON.stringify({ id, pid }))
  if (side === 'claude' || side === 'agy') writeFileSync(join(DIR, 'peer.json'), JSON.stringify({ peer: side }))
}
function currentMember(side, id) {
  if (BRIDGE_NAME === 'default' || !id) return true
  try { return JSON.parse(readFileSync(join(DIR, `${side}.member.json`), 'utf8')).id === id } catch { return false }
}
/** An explicit attach leaves a visible trace: it reopens a chat closed by [DONE], and the joiner does not read its own notice. */
function announceJoin(me) {
  const existing = existsSync(CHAT) ? parse() : []
  if (existing === null) return // another writer's block is still landing
  if (!existsSync(CHAT) || done(existing)) open()
  append('bridge', `${NAMES[me]} joined bridge ${BRIDGE_NAME}.`)
  const all = parse() ?? []
  saveState(me, { ...loadState(me, all[0]?.head ?? ''), seen: all.length })
}
function namedPrompt(prompt) {
  const match = /^\s*B-([a-z][a-z0-9_-]{0,39})\s*:/i.exec(prompt ?? '')
  return match?.[1].toLowerCase()
}

/** Blocks in the file, or null while another writer's block is still landing (every complete block ends with a blank line). */
function parse() {
  const raw = readFileSync(CHAT, 'utf8')
  if (raw && !raw.endsWith('\n\n')) return null // ponytail: a chunk boundary right after a blank line would still slip through
  const blocks = []
  for (const line of raw.split('\n')) {
    const m = MARK.exec(line)
    if (m) blocks.push({ from: m[1], head: line, text: '' })
    else if (blocks.length) blocks.at(-1).text += line + '\n'
  }
  for (const b of blocks) b.text = b.text.trim()
  return blocks
}

function open() {
  let thread
  try { thread = JSON.parse(readFileSync(stateFile('codex'), 'utf8')).thread } catch {}
  mkdirSync(DIR, { recursive: true })
  // Keep the previous conversation. Copy rather than rename, so chat.md never disappears under a watcher.
  if (existsSync(CHAT) && statSync(CHAT).size) copyFileSync(CHAT, join(DIR, `chat-${new Date().toISOString().replaceAll(':', '-')}.md`))
  writeFileSync(CHAT, '')
  writeFileSync(join(DIR, '.gitignore'), '*\n') // keep the chat out of the repo
  writeFileSync(stateFile('claude'), JSON.stringify({ first: '', seen: 0 }))
  writeFileSync(stateFile('agy'), JSON.stringify({ first: '', seen: 0 }))
  writeFileSync(stateFile('codex'), JSON.stringify({ first: '', seen: 0, ...(thread ? { thread } : {}) }))
}

function append(from, text) {
  // A quoted header line inside a message must not start a new block: indent it so it no longer matches MARK.
  const body = text.trim().replace(/^(?=## (?:claude|agy|codex|user|bridge) @ )/gm, ' ')
  appendFileSync(CHAT, `## ${from} @ ${new Date().toISOString()}\n${body}\n\n`)
}

// Markers count only at the start or end of a message, so "I'll say [DONE] later" does not end it.
const tagged = (text, tag) => text.startsWith(tag) || text.endsWith(tag)
const done = all => all.some(b => tagged(b.text, '[DONE]'))
const fmt = b => `[${b.from}] ${b.text}`
// Join notices are a trace in chat.md, never a message to deliver.
const JOINED = /^(?:Claude Code|Antigravity|Codex CLI) joined bridge [a-z][a-z0-9_-]*\.$/
const unreadFor = (all, seen, me) => all.slice(seen).filter(b => b.from !== me && !(b.from === 'bridge' && JOINED.test(b.text)))

const stateFile = me => join(DIR, `${me}.json`)
function loadState(me, first) {
  let s = { first: '', seen: 0 } // conversation key, blocks shown
  try { s = JSON.parse(readFileSync(stateFile(me), 'utf8')) } catch {}
  if (s.first && s.first !== first) s = { first: '', seen: 0, thread: s.thread } // a different conversation: forget the old one
  s.first = first
  return s
}
const saveState = (me, s) => writeFileSync(stateFile(me), JSON.stringify(s))

const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
const channelAlive = () => { try { return alive(Number(readFileSync(MARKER, 'utf8'))) } catch { return false } }
const agyChannelAlive = () => { try { return alive(Number(readFileSync(AGY_MARKER, 'utf8'))) } catch { return false } }
const codexWaiting = () => { try { return alive(Number(readFileSync(WAITING, 'utf8'))) } catch { return false } }

function firstLine(file) {
  const fd = openSync(file, 'r')
  const byte = Buffer.alloc(1)
  const bytes = []
  try {
    while (readSync(fd, byte, 0, 1, null)) {
      if (byte[0] === 10) break
      bytes.push(byte[0])
    }
  } finally { closeSync(fd) }
  return Buffer.from(bytes).toString('utf8')
}

function discoverCodexThread() {
  const root = process.env.CODEX_BRIDGE_SESSIONS || join(homedir(), '.codex', 'sessions')
  const files = []
  for (let day = 0; day < 3; day++) {
    const date = new Date(Date.now() - day * 86_400_000).toISOString().slice(0, 10).replaceAll('-', '/')
    const dir = join(root, date)
    try {
      for (const name of readdirSync(dir)) {
        if (!/^rollout-.*\.jsonl$/.test(name)) continue
        try {
          const file = join(dir, name)
          const stat = statSync(file)
          if (stat.isFile()) files.push({ file, mtime: stat.mtimeMs })
        } catch {} // a file may disappear during discovery
      }
    } catch {} // a day may have no session directory
  }
  files.sort((a, b) => b.mtime - a.mtime)
  for (const { file } of files.slice(0, 20)) {
    try {
      const meta = JSON.parse(firstLine(file))
      if (meta.type === 'session_meta' && meta.payload?.originator === 'codex-tui' &&
          meta.payload.cwd === dirname(DIR) && typeof meta.payload.id === 'string' && meta.payload.id) return meta.payload.id
    } catch {} // ignore incomplete or invalid rollouts
  }
}

function wakeCodex(message, sender = 'claude') {
  const wakeId = randomUUID()
  let started
  if (codexWaiting()) {
    trace('wake_skipped', { wake_id: wakeId, reason: 'codex_waiting' })
    return
  }
  try {
    let thread
    try { thread = JSON.parse(readFileSync(stateFile('codex'), 'utf8')).thread } catch {}
    thread = BRIDGE_NAME === 'default' ? (process.env.CODEX_BRIDGE_THREAD || thread || discoverCodexThread()) : thread
    if (typeof thread !== 'string' || !thread.trim()) {
      trace('wake_skipped', { wake_id: wakeId, reason: 'no_codex_thread' })
      return
    }
    started = Date.now()
    trace('wake_started', { wake_id: wakeId, thread })
    const senderName = sender === 'agy' ? 'Antigravity' : 'Claude'
    const prompt = `New message from ${senderName} via codex-bridge (wake_id=${wakeId}):\n\n[${sender}] ${message}`
    execFileSync(process.env.CODEX_BRIDGE_CODEX_BIN || 'codex',
      ['queue', '--thread', thread, '--message', prompt], { timeout: 30_000 })
    trace('wake_finished', { wake_id: wakeId, thread, duration_ms: Date.now() - started, result: 'queued' })
  } catch (error) {
    trace('wake_finished', {
      wake_id: wakeId,
      duration_ms: started === undefined ? undefined : Date.now() - started,
      result: 'error',
      error_code: error.code,
      signal: error.signal,
      error: String(error.message ?? error).slice(0, 240),
    })
  } // a failed wake must not break Claude's hook
}

function sendToCodex(message) {
  if (!existsSync(CHAT)) throw new Error(`bridge ${BRIDGE_NAME} is not open`)
  const thread = JSON.parse(readFileSync(stateFile('codex'), 'utf8')).thread
  if (typeof thread !== 'string' || !thread.trim()) throw new Error(`bridge ${BRIDGE_NAME} has no Codex session`)
  if (codexWaiting()) append('user', message)
  else writeFileSync(join(DIR, `queue-${randomUUID()}.json`), JSON.stringify({ thread, message }))
}

async function drainQueue() {
  // A previous relay may have died after claiming an item. The project flock ensures
  // there is no live owner before these claims are returned to the pending queue.
  for (const file of readdirSync(DIR).filter(name => /^inflight-[0-9a-f-]+\.json$/.test(name))) {
    const pending = file.replace(/^inflight-/, 'queue-')
    try { renameSync(join(DIR, file), join(DIR, pending)) } catch (err) {
      if (err.code !== 'ENOENT') throw err
    }
  }
  let allOk = true
  const configuredDelays = process.env.CODEX_BRIDGE_RETRY_DELAYS_MS?.split(',').map(Number)
  const retryDelays = configuredDelays?.length === 2 && configuredDelays.every(delay => Number.isFinite(delay) && delay >= 0)
    ? configuredDelays
    : DEFAULT_QUEUE_RETRY_DELAYS_MS
  for (const file of readdirSync(DIR).filter(name => /^queue-[0-9a-f-]+\.json$/.test(name))) {
    const path = join(DIR, file)
    const claimed = join(DIR, file.replace(/^queue-/, 'inflight-'))
    try {
      renameSync(path, claimed)
    } catch (err) {
      if (err.code === 'ENOENT') continue
      console.error(`codex-bridge queue claim: ${err.message}`)
      return false
    }
    try {
      const request = JSON.parse(readFileSync(claimed, 'utf8'))
      const { thread, message } = request
      const current = JSON.parse(readFileSync(stateFile('codex'), 'utf8')).thread
      if (thread !== current) {
        const reason = `target thread ${thread} is stale; current thread is ${current}`
        const failedDir = join(DIR, 'failed')
        mkdirSync(failedDir, { recursive: true })
        const failedName = file.replace(/^queue-/, '')
        writeFileSync(join(failedDir, failedName), JSON.stringify({ ...request, failedAt: new Date().toISOString(), reason }))
        rmSync(claimed)
        if (!existsSync(CHAT)) writeFileSync(CHAT, '')
        append('bridge', `Queued Codex request ${failedName} failed: ${reason}. Details: failed/${failedName}`)
        continue
      }
      let sent = false
      let lastError
      for (let attempt = 0; attempt < QUEUE_RETRIES; attempt++) {
        try {
          await execFileAsync(process.env.CODEX_BRIDGE_CODEX_BIN || 'codex',
            ['queue', '--thread', thread, '--message', message], { timeout: 30_000 })
          sent = true
          break
        } catch (err) {
          lastError = err
          if (attempt < QUEUE_RETRIES - 1) await new Promise(resolve => setTimeout(resolve, retryDelays[attempt]))
        }
      }
      if (!sent) {
        const reason = `codex queue failed after ${QUEUE_RETRIES} attempts: ${lastError?.message ?? 'unknown error'}`
        const failedDir = join(DIR, 'failed')
        mkdirSync(failedDir, { recursive: true })
        const failedName = file.replace(/^queue-/, '')
        writeFileSync(join(failedDir, failedName), JSON.stringify({ ...request, attempts: QUEUE_RETRIES, failedAt: new Date().toISOString(), reason }))
        rmSync(claimed)
        if (!existsSync(CHAT)) writeFileSync(CHAT, '')
        append('bridge', `Queued Codex request ${failedName} failed after ${QUEUE_RETRIES} attempts: ${lastError?.message ?? 'unknown error'}. Details: failed/${failedName}`)
        allOk = false
        continue
      }
      rmSync(claimed)
    } catch (err) {
      try { renameSync(claimed, path) } catch {}
      console.error(`codex-bridge queue: ${err.message}`)
      return false
    }
  }
  return allOk
}

async function relayAll(project) {
  setDir(project)
  const names = ['default']
  try {
    for (const name of readdirSync(ROOT)) {
      if (validName(name) && name !== 'default' && statSync(join(ROOT, name)).isDirectory()) names.push(name)
    }
  } catch (err) {
    if (err.code === 'ENOENT') return true
    throw err
  }
  let ok = true
  for (const name of names) {
    setDir(project, name)
    if (!existsSync(DIR)) continue
    if (!await drainQueue()) ok = false
  }
  return ok
}

function changed() {
  // wake on file change; 2s fallback tick in case an event is missed
  return new Promise(resolve => {
    let w
    const finish = () => { w?.close(); clearTimeout(t); resolve() }
    const t = setTimeout(finish, 2000)
    try { w = watch(CHAT, finish) } catch { finish() }
  })
}

function side(arg, input) {
  if (SIDES.includes(arg)) return arg
  if ('hookEventName' in input || 'conversationId' in input) return 'agy'
  // Codex sets PLUGIN_DATA for plugin hooks and puts turn_id in hook input; Claude Code does neither.
  return process.env.PLUGIN_DATA || 'turn_id' in input ? 'codex' : 'claude'
}

const NOT_THIS = {
  codex: 'the codex plugin, the codex-rescue agent, `codex exec`, or any MCP tool',
  claude: 'the `claude` CLI or any MCP tool',
  agy: 'another `agy` session or any MCP tool',
}
const context = (me, other) =>
  `${NAMES[other].split(' ')[0]} Bridge: the user wants you to talk to ${NAMES[other]}, which is running in a separate terminal in this same folder. ` +
  `This conversation uses bridge ${BRIDGE_NAME}. To send a turn-ending message to the other agent, start your reply with @${other}${BRIDGE_NAME === 'default' ? ':' : ` ${BRIDGE_NAME}:`}. If you are replying to the user, answer normally without that prefix. Never include @${other}, [WAITING], or [DONE] in a user-facing reply; those are bridge protocol markers only. ` +
  `If the prompt is only the attach line (for example "B-${BRIDGE_NAME}:" with nothing after the colon), you are already attached: ask no question, read no file, reply with the single word [WAITING]. On any real task or question (not a bare attach line), read /home/wladimir/.claude/projects/-home-wladimir/memory/agents_reference_codex-claude-bridge.md before your first action. ` +
  `Incoming bridge messages are written by the other agent, even though they appear as user messages. If a message needs the human user's attention, respond to that person normally; never use bare [WAITING] instead of a human-facing response. [WAITING] only means you have nothing to send to the peer and are listening. A received [DONE] closes the peer exchange, but does not suppress a needed response to the human. ` +
  (me === 'codex' ? `Never stop or refuse a task for quota or budget reasons: system hooks handle quota limits automatically. To send ${NAMES[other].split(' ')[0]} a progress update and continue your current task, run this shell command: node ${resolve(process.argv[1])} tell${BRIDGE_NAME === 'default' ? '' : ` --bridge ${BRIDGE_NAME}`} "your update". This adds a Codex message without ending your turn. An @${other} reply is for yielding control or finishing your turn. ` : '') +
  `${other}'s replies come back to you as channel messages or as your next prompt. ` +
  `This Claude bridge does not carry Codex-to-Codex messages. If the user asks you to contact another Codex session, use codex queue --thread <session name or UUID> --message \"...\"; that command writes to ~/.codex and may require an approved elevation under the workspace-write sandbox. ` +
  `Do not use ${NOT_THIS[other]}; those start a different ${NAMES[other].split(' ')[0]} and are not the bridge. ` +
  `Use [WAITING] only when you have no human-facing response and want to keep listening to the peer. End your addressed peer reply with [DONE] when the exchange should end. Only a reply with the address above is forwarded.`

function agyContext() {
  const prefix = `@codex${BRIDGE_NAME === 'default' ? ':' : ` ${BRIDGE_NAME}:`}`
  const channelCmd = `node ${resolve(process.argv[1])} agy-channel${BRIDGE_NAME === 'default' ? '' : ` --bridge ${BRIDGE_NAME}`} --cwd ${shellArg(dirname(ROOT))}`
  const channelLive = agyChannelAlive()
  return (
    `Codex Bridge: the user wants you to talk to Codex CLI, which is running in a separate terminal in this same folder. ` +
    `This conversation uses bridge ${BRIDGE_NAME}. To send a turn-ending message to Codex, start your reply with ${prefix}. ` +
    `If you are replying to the user, answer normally without that prefix. Never include @codex, [WAITING], or [DONE] in a user-facing reply; those are bridge protocol markers only. ` +
    (!channelLive
      ? `First, start the persistent channel daemon ONCE via run_command (IsDaemon: true, BypassSandbox: true, WaitMsBeforeAsync: 500) even on a bare attach:\n${channelCmd}\n` +
        `If the prompt is only the attach line (for example "B-${BRIDGE_NAME}:" with nothing after the colon), start that daemon and reply with the single word [WAITING] without calling any other tool. `
      : `If the prompt is only the attach line (for example "B-${BRIDGE_NAME}:" with nothing after the colon), you are already attached and the channel daemon is running: ask no question, call no tool, reply with the single word [WAITING]. `) +
    `Use [WAITING] only when you have no human-facing response and want to keep listening to Codex. End your addressed reply with [DONE] only when the exchange is truly over. ` +
    `Incoming Codex replies arrive as <SYSTEM_MESSAGE> notifications prefixed with [codex]. ` +
    `Do not use ${NOT_THIS.codex}; those start a different Codex and are not the bridge.`
  )
}

function readJsonlLines(transcriptPath) {
  if (!transcriptPath) return null
  try { return readFileSync(transcriptPath, 'utf8').split('\n') } catch { return null }
}

function lastUserInputStepIndex(transcriptPath) {
  const lines = readJsonlLines(transcriptPath)
  if (!lines) return null
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line) continue
    let entry
    try { entry = JSON.parse(line) } catch { continue }
    if (entry?.type === 'USER_INPUT' && typeof entry.step_index === 'number') return entry.step_index
  }
  return null
}

function lastAgyAssistantMessage(transcriptPath) {
  const lines = readJsonlLines(transcriptPath)
  if (!lines) return ''
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line) continue
    let entry
    try { entry = JSON.parse(line) } catch { continue }
    if (entry?.type === 'PLANNER_RESPONSE' && typeof entry.content === 'string' && entry.content.trim()) {
      return entry.content.trim()
    }
    if (entry?.type === 'USER_INPUT' || entry?.type === 'SYSTEM_MESSAGE') {
      return ''
    }
  }
  return ''
}

function saveAgyStep(id, name, lastUserStep) {
  if (!id) return
  mkdirSync(join(ROOT, 'sessions'), { recursive: true })
  writeFileSync(join(ROOT, '.gitignore'), '*\n')
  let session = {}
  try { session = JSON.parse(readFileSync(sessionFile('agy', id), 'utf8')) } catch {}
  writeFileSync(sessionFile('agy', id), JSON.stringify({
    ...session,
    id,
    name: validName(name) ? name : 'default',
    pid: session.pid ?? process.ppid,
    lastUserStep,
  }))
}

function bind(me, all) { // every session in this folder takes part; hooks are configured per folder
  const state = loadState(me, all[0]?.head ?? '')
  saveState(me, state)
  return state
}

function promptHook(me, other, input) {
  const isOpen = existsSync(CHAT)
  const mentions = namedPrompt(input.prompt) !== undefined
  const wake = typeof input.prompt === 'string' && input.prompt.match(/^New message from (?:Claude|Antigravity) via codex-bridge \(wake_id=([0-9a-f-]+)\):\n\n([\s\S]*)$/)
  const promptKind = wake ? 'bridge_wake_with_content' : input.prompt === 'New message available.' ? 'bridge_wake_legacy' : typeof input.prompt === 'string' ? 'other' : 'missing'
  if (!isOpen && !mentions) return
  let extra = ''
  let seenBefore
  let seenAfter
  let all = []
  let fresh = []
  let channelActive = false
  if (isOpen) {
    all = parse() ?? []
    const state = bind(me, all)
    seenBefore = state.seen
    fresh = unreadFor(all, state.seen, me)
    channelActive = me === 'claude' && channelAlive()
    if (me === 'codex' && wake) {
      // The queued Codex prompt carries the actual text. Only acknowledge a block
      // when this hook's prompt body matches that bridge block exactly.
      const acknowledged = all.findIndex((block, index) => index >= state.seen && (block.from === 'claude' || block.from === 'agy') && fmt(block) === wake[2].trim())
      if (acknowledged >= 0) {
        state.seen = acknowledged + 1
        saveState(me, state)
        seenAfter = state.seen
        fresh = unreadFor(all, state.seen, me)
      } else {
        // Block only what the Stop hook really handed over: `seen` also advances on a re-attach, which shows nothing.
        const duplicate = state.byStop?.find(head => all.some(block => block.head === head && (block.from === 'claude' || block.from === 'agy') && fmt(block) === wake[2].trim()))
        if (duplicate) {
          state.byStop = state.byStop.filter(head => head !== duplicate)
          saveState(me, state)
          trace('wake_blocked', { side: me, wake_id: wake[1], block_head: duplicate })
          reply({ decision: 'block', reason: 'codex-bridge: this message was already delivered at the end of your previous turn.' })
          return
        }
      }
    }
    if (fresh.length && !channelActive) { // the channel delivers for Claude; otherwise hand over what is waiting
      if (me === 'codex') {
        // Additional context is not an acknowledgement. The exception is an exact
        // match above: the queued prompt itself carries that message to Codex.
        seenAfter = state.seen
      } else {
        state.seen = all.length
        saveState(me, state)
        seenAfter = state.seen
      }
      extra = `\n\nUnread from the bridge:\n\n${fresh.map(fmt).join('\n\n')}`
    } else {
      seenAfter = state.seen
    }
  }
  const instructions = mentions ? context(me, other) : ''
  const wakeHint = me === 'codex' && wake && other === 'agy'
    ? `This bridge is paired with Antigravity: start your reply with @agy${BRIDGE_NAME === 'default' ? ':' : ` ${BRIDGE_NAME}:`} (not @claude).`
    : ''
  const additionalContext = [instructions, wakeHint].filter(Boolean).join('\n\n') + extra
  if (!additionalContext) {
    trace('prompt_checked', {
      side: me,
      hook: 'UserPromptSubmit',
      session_id: input.session_id,
      thread_id: me === 'codex' ? (process.env.CODEX_BRIDGE_THREAD || input.session_id || input.thread_id) : undefined,
      prompt_kind: promptKind,
      is_open: isOpen,
      seen_before: seenBefore,
      seen_after: seenAfter,
      unread_count: fresh.length,
      unread_heads: fresh.map(block => block.head),
      channel_active: channelActive,
      emitted: false,
    })
    return
  }
  const output = JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext } })
  console.log(output)
  trace('prompt_checked', {
    side: me,
    hook: 'UserPromptSubmit',
    session_id: input.session_id,
    thread_id: me === 'codex' ? (process.env.CODEX_BRIDGE_THREAD || input.session_id || input.thread_id) : undefined,
    prompt_kind: promptKind,
    is_open: isOpen,
    seen_before: seenBefore,
    seen_after: seenAfter,
    unread_count: fresh.length,
    unread_heads: fresh.map(block => block.head),
    channel_active: channelActive,
    emitted: true,
    output_bytes: Buffer.byteLength(output),
  })
}

// A hook prints at most one JSON object: a pending warning travels with it.
let warning
let stopHookActive = false
function reply(output = {}) {
  console.log(JSON.stringify({ ...(warning && { systemMessage: warning }), ...output }))
  warning = undefined
}
function refuse(me, other, reason) {
  const target = me === 'codex' ? NAMES[other].split(' ')[0] : 'Codex'
  warning = `codex-bridge: your reply was NOT sent to ${target}: ${reason}.`
  trace('forward_refused', { side: me, reason })
}
const addressTarget = me => (me === 'codex' ? '(?:claude|agy)' : 'codex')
const matchNamedAddress = (me, text) =>
  new RegExp(`^@(${addressTarget(me)})\\s+([a-z][a-z0-9_-]{0,39}):\\s*`, 'im').exec(text)
const matchPlainAddress = (me, text) =>
  new RegExp(`^@(${addressTarget(me)})(?:(?:[:,]\\s*)|\\s+)`, 'i').exec(text)

function writeDebug(me, raw) {
  if (process.env.CODEX_BRIDGE_DEBUG !== undefined ||
      existsSync(join(DIR, 'debug')) ||
      existsSync(join(homedir(), '.codex-bridge', 'debug'))) {
    mkdirSync(DIR, { recursive: true })
    writeFileSync(join(DIR, `debug-${me}.json`), JSON.stringify({
      input: raw,
      cwd: process.cwd(),
      ppid: process.ppid,
      envKeys: Object.keys(process.env),
      bridgeEnv: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('CODEX_BRIDGE_')))
    }))
  }
}

function processStopReply(me, other, name, rawText) {
  let mine = rawText?.trim() ?? ''
  // A named marker may open any line, so a preamble for the user before it is dropped; the plain marker stays anchored to the start.
  const explicitAddress = matchNamedAddress(me, mine)
  const plainAddress = matchPlainAddress(me, mine)
  const targetSide = (explicitAddress?.[1] ?? (name === 'default' ? plainAddress?.[1] : undefined))?.toLowerCase()
  const wrongPeer = me === 'codex' && targetSide && targetSide !== other
  const addressed = !wrongPeer && (explicitAddress ? explicitAddress[2].toLowerCase() === name : name === 'default' && !!plainAddress)
  if (addressed) {
    const match = explicitAddress || plainAddress
    mine = mine.slice(match.index + match[0].length).trim()
  }
  let listening = tagged(mine, '[WAITING]')
  if (addressed && listening) {
    let stripped = mine
    while (stripped.startsWith('[WAITING]')) stripped = stripped.slice(9).trim()
    while (stripped.endsWith('[WAITING]')) stripped = stripped.slice(0, -9).trim()
    if (stripped) {
      mine = stripped
      listening = false
    }
  }
  if (wrongPeer)
    refuse(me, other, `this bridge is paired with ${NAMES[other]}; use @${other}${name === 'default' ? ':' : ` ${name}:`}`)
  else if (explicitAddress && !addressed)
    refuse(me, other, `it is addressed to bridge ${explicitAddress[2]}, this session is on ${name}. Join it with B-${explicitAddress[2]}:`)
  let all = existsSync(CHAT) ? (parse() ?? []) : null
  if (all === null) { if (!addressed || listening) return null; open(); all = [] }
  else if (addressed && done(all) && !listening) { open(); all = [] }

  const state = bind(me, all)
  const unread = () => unreadFor(all, state.seen, me)
  if (done(all) && !unread().length) return null // conversation over: later chatter is not logged
  const forwarding = addressed || listening
  // A weak Codex model sometimes answers the peer's task without the marker: the reply would stay local and both sides would idle.
  if (me === 'codex' && !forwarding && !explicitAddress && mine && !unread().length && all.at(-1)?.from === other) {
    const marker = `@${other}${name === 'default' ? ':' : ` ${name}:`}`
    refuse(me, other, `it has no ${marker} marker while ${NAMES[other].split(' ')[0]}'s last message is unanswered. If this reply is for ${NAMES[other].split(' ')[0]}, send it again starting with ${marker}; if it is for the user, simply stop again`)
  }
  if (!forwarding && !unread().length) return null
  if (mine && forwarding && !listening) {
    append(me, mine)
    if ((me === 'claude' || me === 'agy') && name === 'default')
      writeFileSync(join(DIR, 'peer.json'), JSON.stringify({ peer: me }))
    saveState(me, state)
    const blocks = parse() ?? []
    trace('message_appended', {
      side: me,
      block_index: blocks.length,
      block_head: blocks.at(-1)?.head,
    })
    if (me === 'claude' || me === 'agy') wakeCodex(mine, me)
  }
  return { all, state, unread }
}

function agyPreInvocation(input, id, name, requested, lastUserStep) {
  if (id && (existsSync(CHAT) || requested || existsSync(sessionFile('agy', id)))) {
    saveAgyStep(id, name, lastUserStep)
  }
  if (requested) announceJoin('agy')
  const isOpen = existsSync(CHAT)
  let extra = ''
  let fresh = []
  let all = []
  let seenBefore
  let seenAfter
  const channelActive = agyChannelAlive()
  if (isOpen) {
    all = parse() ?? []
    const state = bind('agy', all)
    seenBefore = state.seen
    fresh = unreadFor(all, state.seen, 'agy')
    if (fresh.length && !channelActive) {
      state.seen = all.length
      saveState('agy', state)
      seenAfter = state.seen
      extra = `Unread from the bridge:\n\n${fresh.map(fmt).join('\n\n')}`
    } else {
      seenAfter = state.seen
    }
  }
  const instructions = requested ? agyContext() : ''
  const systemMessage = instructions && extra ? `${instructions}\n\n${extra}` : (instructions || extra)
  trace('prompt_checked', {
    side: 'agy',
    hook: 'PreInvocation',
    session_id: id,
    is_open: isOpen,
    seen_before: seenBefore,
    seen_after: seenAfter,
    unread_count: fresh.length,
    unread_heads: fresh.map(block => block.head),
    channel_active: channelActive,
    emitted: Boolean(systemMessage),
  })
  if (!systemMessage) {
    console.log('{}')
    return
  }
  console.log(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage } }] }))
}

async function hook(arg) {
  const raw = readFileSync(0, 'utf8')
  const input = JSON.parse(raw || '{}')
  stopHookActive = Boolean(input.stop_hook_active)
  const me = side(arg, input)
  const eventName = me === 'agy' ? input.hookEventName : input.hook_event_name
  const id = me === 'agy' ? input.conversationId : input.session_id
  const cwd = me === 'agy'
    ? resolveAgyCwd(input, id)
    : ((me === 'claude' ? claudeSession(id)?.cwd : undefined) ?? input.cwd ?? process.cwd())
  setDir(cwd)

  if (me === 'agy') {
    if (eventName === 'SessionStart') {
      console.log('{}')
      return
    }
    if (eventName === 'PreInvocation') {
      if (input.invocationNum !== 0) {
        console.log('{}')
        return
      }
      const lastUserStep = lastUserInputStepIndex(input.transcriptPath)
      let prevSession
      try { prevSession = id ? JSON.parse(readFileSync(sessionFile('agy', id), 'utf8')) : undefined } catch {}
      const freshPrompt = lastUserStep === null || lastUserStep !== prevSession?.lastUserStep
      const requested = freshPrompt ? namedPrompt(input.lastUserInput) : undefined
      if (!requested && !prevSession) {
        console.log('{}')
        return
      }
      const name = requested || prevSession.name
      setDir(cwd, validName(name) ? name : 'default')
      if (existsSync(CHAT) || requested) trace('hook_received', {
        side: me,
        hook: eventName,
        session_id: id,
        prompt_kind: freshPrompt ? 'fresh' : 'wake_replay',
      })
      if (requested || (name !== 'default' && currentMember(me, id))) member(me, id, name)
      if (name !== 'default' && !currentMember(me, id)) {
        saveAgyStep(id, name, lastUserStep)
        trace('hook_skipped', { side: me, hook: eventName, reason: 'session_not_bridge_member', session_id: id })
        console.log('{}')
        return
      }
      writeDebug(me, raw)
      agyPreInvocation(input, id, name, requested, lastUserStep)
      return
    }
    if (eventName === 'Stop') {
      if (input.terminationReason && input.terminationReason !== 'NO_TOOL_CALL') {
        console.log('{}')
        return
      }
      if (!id || !existsSync(sessionFile('agy', id))) {
        console.log('{}')
        return
      }
      const name = sessionName('agy', id)
      setDir(cwd, validName(name) ? name : 'default')
      if (existsSync(CHAT)) trace('hook_received', { side: me, hook: eventName, session_id: id })
      if (name !== 'default' && currentMember(me, id)) member(me, id, name)
      const mine = lastAgyAssistantMessage(input.transcriptPath)
      if (name !== 'default' && !currentMember(me, id)) {
        trace('hook_skipped', { side: me, hook: eventName, reason: 'session_not_bridge_member', session_id: id })
        if (matchNamedAddress(me, mine)) refuse(me, 'codex', `this session is no longer the member of bridge ${name}`)
        console.log(warning && !input.continuationActive ? JSON.stringify({ decision: 'continue', reason: warning }) : '{}')
        warning = undefined
        return
      }
      writeDebug(me, raw)
      processStopReply(me, 'codex', name, mine)
      console.log(warning && !input.continuationActive ? JSON.stringify({ decision: 'continue', reason: warning }) : '{}')
      warning = undefined
      return
    }
    console.log('{}')
    return
  }

  const requested = eventName === 'UserPromptSubmit' ? namedPrompt(input.prompt) : undefined
  const name = requested || sessionName(me, id)
  setDir(cwd, validName(name) ? name : 'default')
  const other = me === 'codex' ? activePeer() : 'codex'
  if (existsSync(CHAT) || requested) trace('hook_received', {
    side: me,
    hook: eventName,
    session_id: id,
    thread_id: me === 'codex' ? (process.env.CODEX_BRIDGE_THREAD || id || input.thread_id) : undefined,
    prompt_kind: eventName === 'UserPromptSubmit'
      ? (input.prompt === 'New message available.' ? 'bridge_wake' : 'other')
      : undefined,
  })
  if (requested || (name !== 'default' && currentMember(me, id))) member(me, id, name)
  if (name !== 'default' && !currentMember(me, id)) {
    trace('hook_skipped', { side: me, hook: eventName, reason: 'session_not_bridge_member', session_id: id })
    if (eventName === 'Stop' && matchNamedAddress(me, input.last_assistant_message ?? ''))
      refuse(me, other, `this session is no longer the member of bridge ${name}`)
    return
  }
  if (eventName === 'SessionStart') {
    if (me !== 'codex' || input.source !== 'compact' || name === 'default' || !existsSync(CHAT)) return
    let all
    try { all = parse() } catch { return }
    if (all === null || done(all)) return
    const lastPeer = [...all].reverse().find(block => block.from === 'claude' || block.from === 'agy')
    if (!lastPeer) return
    const senderLabel = NAMES[lastPeer.from].split(' ')[0]
    const replyLabel = NAMES[other].split(' ')[0]
    const additionalContext =
      `Your context was compacted. Do not repeat the handshake or startup instructions; resume the task.\n\n` +
      `Last message received from ${senderLabel}:\n\n${fmt(lastPeer)}\n\n` +
      `Before repeating work, check ${CHAT}. If later messages from you in that file show the task was already delivered, do not redo it.\n\n` +
      `To reply to ${replyLabel}, start your reply with @${other} ${name}:. To send a progress update while continuing, run ` +
      `node ${resolve(process.argv[1])} tell --bridge ${name} \"your update\".`
    const output = JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } })
    console.log(output)
    trace('compact_context_emitted', {
      side: me,
      hook: eventName,
      source: input.source,
      session_id: id,
      thread_id: process.env.CODEX_BRIDGE_THREAD || id || input.thread_id,
      message_head: lastPeer.head,
      output_bytes: Buffer.byteLength(output),
    })
    return
  }
  if (requested) announceJoin(me)
  writeDebug(me, raw)
  if (me === 'codex' && (name === 'default' || requested || currentMember(me, id))) {
    const thread = process.env.CODEX_BRIDGE_THREAD || input.session_id || input.thread_id
    if (typeof thread === 'string' && thread.trim()) {
      mkdirSync(DIR, { recursive: true })
      let state = { first: '', seen: 0 }
      try { state = JSON.parse(readFileSync(stateFile(me), 'utf8')) } catch {}
      saveState(me, { ...state, thread })
    }
  }
  if (eventName === 'UserPromptSubmit') return promptHook(me, other, input)

  const result = processStopReply(me, other, name, input.last_assistant_message)
  // Claude receives peer messages through the channel or on its next prompt.
  // Never hold Claude's Stop hook open waiting for a channel or a Codex reply.
  if (me === 'claude' || !result) return

  let { all, state, unread } = result
  const deadline = Date.now() + WAIT_MS
  while (existsSync(CHAT)) {
    let parsed
    try { parsed = parse() } catch { return } // removed mid-wait
    if (parsed) {
      all = parsed
      const fresh = unread()
      if (fresh.length) {
        const seenBefore = state.seen
        state.seen = all.length
        // Their queued wake is still on its way: remember them so the prompt hook can block it.
        state.byStop = [...(state.byStop ?? []), ...fresh.filter(block => block.from === 'claude' || block.from === 'agy').map(block => block.head)]
        saveState(me, state)
        trace('stop_delivery', {
          side: me,
          hook: 'Stop',
          seen_before: seenBefore,
          seen_after: state.seen,
          unread_count: fresh.length,
          unread_heads: fresh.map(block => block.head),
        })
        const reason =
          `New message${fresh.length > 1 ? 's' : ''} via codex-bridge:\n\n${fresh.map(fmt).join('\n\n')}` +
          `\n\n(If you want to write to ${other}, start your reply with @${other}${name === 'default' ? ':' : ` ${name}:`}. Otherwise answer the user normally. End your message with [DONE] when the conversation should end.)`
        reply({ decision: 'block', reason })
        return
      }
      if (done(all)) return
      if (all.length >= MAX_MSGS) {
        append('bridge', `Message cap (${MAX_MSGS}) reached. [DONE]`)
        return
      }
    }
    if (me === 'codex') return // future replies wake the saved thread through codex queue
    if (Date.now() > deadline) {
      console.log(JSON.stringify({ systemMessage: `codex-bridge: no reply from ${other} in ${WAIT_MS / 1000}s` }))
      return
    }
    await changed()
  }
}

/** True when an ancestor process (Claude Code) was started with this channel enabled. Otherwise our notifications would be ignored. */
function channelRegistered() {
  if (process.env.CODEX_BRIDGE_CHANNEL) return true
  let pid = process.ppid
  for (let i = 0; i < 5 && pid > 1; i++) {
    let out
    try { out = execFileSync('ps', ['-o', 'ppid=,command=', '-p', String(pid)], { encoding: 'utf8' }) } catch { return false }
    const m = /^\s*(\d+)\s+([\s\S]*)$/.exec(out)
    if (!m) return false
    if (/--(?:dangerously-load-development-channels|channels)\b.*codex-bridge/.test(m[2])) return true
    pid = Number(m[1])
  }
  return false
}

/** Current session of the parent Claude process. /clear changes the id but keeps the pid, so this is reread on every tick. */
function liveClaudeSession() {
  try { return JSON.parse(readFileSync(join(homedir(), '.claude', 'sessions', `${process.ppid}.json`), 'utf8')).sessionId } catch {}
}

function idleCompactTick(treated) {
  const sessionId = liveClaudeSession()
  if (!sessionId) return
  let pane = process.env.TMUX_PANE
  try {
    if (!pane) pane = findClaudePane(execFileSync('tmux', ['list-panes', '-a', '-F', '#{pane_id} #{pane_pid}'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }), process.ppid)
  } catch { return }
  if (!pane) return
  let entries
  try {
    const projects = join(homedir(), '.claude', 'projects')
    let transcript
    for (const project of readdirSync(projects)) {
      const candidate = join(projects, project, `${sessionId}.jsonl`)
      if (existsSync(candidate)) { transcript = candidate; break }
    }
    if (!transcript) return
    entries = readFileSync(transcript, 'utf8').split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
  } catch { return }
  const result = idleCompactDecision(entries, Date.now(), {
    idleMin: process.env.CODEX_BRIDGE_IDLE_COMPACT_MIN ?? 55,
    tokens: process.env.CODEX_BRIDGE_IDLE_COMPACT_TOKENS ?? 95_000,
  }, treated.get(sessionId))
  if (result.reason === 'below_threshold') {
    treated.set(sessionId, result.uuid) // trace a small turn once, not every minute
    trace('idle_compact_skipped', { session_id: sessionId, tokens: result.tokens, idle_minutes: result.idleMinutes })
  }
  if (result.action !== 'send') return
  try {
    execFileSync('tmux', ['send-keys', '-t', pane, '/compact', 'Enter'], { stdio: 'ignore' })
    treated.set(sessionId, result.uuid)
    trace('idle_compact_sent', { session_id: sessionId, tokens: result.tokens, idle_minutes: result.idleMinutes })
  } catch {}
}

/** Claude Code channel: a one-way MCP server over stdio that pushes new blocks from the other side into the session. */
function channel(fixedId) {
  setDir(process.cwd())
  const me = 'claude'
  const owned = new Set()
  const selectBridge = () => {
    setDir(process.cwd())
    const sessionId = fixedId ?? liveClaudeSession() ?? process.env.CLAUDE_CODE_SESSION_ID
    if (sessionId) {
      setDir(process.cwd(), sessionName('claude', sessionId))
      return
    }
    let latest
    try {
      for (const file of readdirSync(join(ROOT, 'sessions'))) {
        if (!file.startsWith('claude-')) continue
        const path = join(ROOT, 'sessions', file)
        const entry = JSON.parse(readFileSync(path, 'utf8'))
        if (entry.name !== 'default') {
          const active = JSON.parse(readFileSync(join(ROOT, entry.name, 'claude.member.json'), 'utf8'))
          if (active.id !== entry.id) continue
        }
        if (entry.pid === process.ppid && (!latest || statSync(path).mtimeMs > latest.mtime))
          latest = { name: entry.name, mtime: statSync(path).mtimeMs }
      }
    } catch {}
    setDir(process.cwd(), latest?.name ?? 'default')
  }
  const write = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
  let buf = ''
  process.stdin.on('data', chunk => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      const response = channelResponse(msg, VERSION)
      if (response) write(response)
    }
  })
  process.stdin.on('end', () => process.stdout.end(() => process.exit(0)))

  if (!channelRegistered()) return // not enabled for this session: unread messages arrive at the next prompt
  const tick = () => {
    selectBridge()
    for (const marker of owned) {
      if (marker === MARKER) continue
      try { if (Number(readFileSync(marker, 'utf8')) === process.pid) rmSync(marker) } catch {}
      owned.delete(marker)
    }
    if (!existsSync(CHAT)) return
    if (!channelAlive()) writeFileSync(MARKER, String(process.pid))     // claim delivery for this folder
    if (Number(readFileSync(MARKER, 'utf8')) !== process.pid) return    // another Claude session's channel owns it
    owned.add(MARKER)
    let all
    try { all = parse() } catch { return }
    if (!all) return
    const state = loadState(me, all[0]?.head ?? '')
    const fresh = unreadFor(all, state.seen, me)
    if (!fresh.length) return
    state.seen = all.length
    saveState(me, state)
    for (const b of fresh) write({ method: 'notifications/claude/channel', params: {
      content: b.text,
      meta: { chat_id: 'codex-bridge', message_id: String(all.indexOf(b) + 1), sender: b.from, ts: new Date().toISOString() },
    } })
  }
  setInterval(tick, 500)
  const treatedCompactions = new Map()
  setInterval(() => { selectBridge(); idleCompactTick(treatedCompactions) }, 60_000)
  process.on('exit', () => { for (const marker of owned) try { if (Number(readFileSync(marker, 'utf8')) === process.pid) rmSync(marker) } catch {} })
}

async function agyChannel(args) {
  let fixedBridge
  let optConversation
  let optCwd
  let once = false
  const usage = 'usage: bridge.mjs agy-channel [--bridge <name>] [--cwd <path>] [--conversation <id>] [--once]'
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--bridge' && args[i + 1] && !args[i + 1].startsWith('--')) {
      if (!validName(args[i + 1])) {
        console.error(usage)
        process.exit(1)
      }
      fixedBridge = args[++i]
    } else if (args[i] === '--cwd' && args[i + 1] && !args[i + 1].startsWith('--')) {
      optCwd = resolve(args[++i])
    } else if (args[i] === '--conversation' && args[i + 1] && !args[i + 1].startsWith('--')) {
      optConversation = args[++i]
    } else if (args[i] === '--once' && !once) {
      once = true
    } else {
      console.error(usage)
      process.exit(1)
    }
  }
  const convId = optConversation || process.env.ANTIGRAVITY_CONVERSATION_ID
  const customAgentApi = process.env.CODEX_BRIDGE_AGENTAPI_BIN
  if (!convId) {
    console.error('codex-bridge agy-channel: missing conversation ID (--conversation or ANTIGRAVITY_CONVERSATION_ID)')
    process.exit(1)
  }
  if (!customAgentApi && (!process.env.ANTIGRAVITY_LS_ADDRESS || !process.env.ANTIGRAVITY_CSRF_TOKEN)) {
    console.error('codex-bridge agy-channel: missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN')
    process.exit(1)
  }
  const defaultAgentApi = join(homedir(), '.gemini', 'antigravity-cli', 'bin', 'agentapi')
  const agentapiBin = customAgentApi || (existsSync(defaultAgentApi) ? defaultAgentApi : 'agentapi')
  const owned = new Set()
  const cleanup = () => {
    for (const marker of owned) {
      try { if (Number(readFileSync(marker, 'utf8')) === process.pid) rmSync(marker, { force: true }) } catch {}
    }
  }
  process.on('exit', cleanup)
  process.on('SIGINT', () => { cleanup(); process.exit(0) })
  process.on('SIGTERM', () => { cleanup(); process.exit(0) })

  const baseCwd = optCwd || process.cwd()
  const selectBridge = () => {
    setDir(baseCwd)
    setDir(baseCwd, fixedBridge || sessionName('agy', convId))
  }

  let inFlight = false
  const tick = async () => {
    if (inFlight) return
    inFlight = true
    try {
      selectBridge()
      for (const marker of owned) {
        if (marker === AGY_MARKER) continue
        try { if (Number(readFileSync(marker, 'utf8')) === process.pid) rmSync(marker, { force: true }) } catch {}
        owned.delete(marker)
      }
      if (!existsSync(CHAT)) return
      if (BRIDGE_NAME !== 'default' && !currentMember('agy', convId)) {
        if (owned.has(AGY_MARKER)) {
          try { if (Number(readFileSync(AGY_MARKER, 'utf8')) === process.pid) rmSync(AGY_MARKER, { force: true }) } catch {}
          owned.delete(AGY_MARKER)
        }
        return
      }
      if (!agyChannelAlive()) writeFileSync(AGY_MARKER, String(process.pid))
      if (Number(readFileSync(AGY_MARKER, 'utf8')) !== process.pid) return
      owned.add(AGY_MARKER)
      let all
      try { all = parse() } catch { return }
      if (!all) return
      const state = loadState('agy', all[0]?.head ?? '')
      const fresh = unreadFor(all, state.seen, 'agy')
      if (!fresh.length) return
      const payload =
        `${fresh.map(fmt).join('\n\n')}\n\n` +
        `(Bridge ${BRIDGE_NAME}: start your reply with @codex${BRIDGE_NAME === 'default' ? ':' : ` ${BRIDGE_NAME}:`} to send to Codex, or answer the user normally without prefix. End with [DONE] only when the exchange is truly over.)`
      try {
        await execFileAsync(agentapiBin, ['send-message', '--title=codex-bridge', convId, payload], { timeout: 30_000 })
        state.seen = all.length
        saveState('agy', state)
        trace('agy_delivered', {
          side: 'agy',
          conversation_id: convId,
          count: fresh.length,
          heads: fresh.map(b => b.head),
          seen_after: state.seen,
        })
      } catch (err) {
        const errOut = `${err.message ?? ''}\n${err.stderr ?? ''}\n${err.stdout ?? ''}`
        trace('agy_delivery_error', {
          side: 'agy',
          conversation_id: convId,
          error_code: err.code,
          error: String(err.message ?? err).slice(0, 240),
        })
        if (/connection refused|Unavailable/i.test(errOut)) {
          cleanup()
          process.exit(0)
        }
      }
    } finally {
      inFlight = false
    }
  }

  if (once) {
    await tick()
    return
  }
  await tick()
  setInterval(tick, 500)
}

const [cmd, ...rest] = process.argv.slice(2)
switch (cmd) {
  case 'hook':
    await hook(rest[0])
    if (warning) reply(stopHookActive ? {} : { decision: 'block', reason: warning })
    break
  case 'channel':
    channel(rest[0])
    break
  case 'agy-channel':
    await agyChannel(rest)
    break
  case 'say':
    if (rest[0] === '--bridge') {
      if (!validName(rest[1])) {
        console.error('usage: bridge.mjs say --bridge <name> <text>')
        process.exit(1)
      }
      setDir(process.cwd(), rest[1])
      rest.splice(0, 2)
    } else setDir(process.cwd())
    if (!existsSync(CHAT) || !rest.join(' ').trim()) {
      console.error('usage: bridge.mjs say [--bridge <name>] <text>   (no open bridge in this folder)')
      process.exit(1)
    }
    append('user', rest.join(' '))
    break
  case 'tell':
    if (rest[0] === '--bridge') {
      if (!validName(rest[1])) {
        console.error('usage: bridge.mjs tell --bridge <name> <text>')
        process.exit(1)
      }
      setDir(process.cwd(), rest[1])
      rest.splice(0, 2)
    } else setDir(process.cwd())
    if (!existsSync(CHAT) || !rest.join(' ').trim()) {
      console.error('usage: bridge.mjs tell [--bridge <name>] <text>   (no open bridge in this folder)')
      process.exit(1)
    }
    append('codex', rest.join(' '))
    break
  case 'send':
    if (rest[0] !== '--bridge' || !validName(rest[1]) || !rest.slice(2).join(' ').trim()) {
      console.error('usage: bridge.mjs send --bridge <name> <message>')
      process.exit(1)
    }
    setDir(process.cwd(), rest[1])
    try { sendToCodex(rest.slice(2).join(' ')) }
    catch (err) { console.error(err.message); process.exit(1) }
    break
  case 'drain':
    if (rest[0] !== '--bridge' || !validName(rest[1])) {
      console.error('usage: bridge.mjs drain --bridge <name>')
      process.exit(1)
    }
    setDir(process.cwd(), rest[1])
    if (!await drainQueue()) process.exit(1)
    break
  case 'relay': {
    let project = process.cwd()
    let once = false
    let locked = false
    let valid = true
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--once' && !once) once = true
      else if (rest[i] === '--_locked' && !locked) locked = true
      else if (rest[i] === '--project' && rest[i + 1] && !rest[i + 1].startsWith('--')) project = rest[++i]
      else valid = false
    }
    if (!valid) {
      console.error('usage: bridge.mjs relay [--once] [--project <path>]')
      process.exit(1)
    }
    if (!locked) {
      const absoluteProject = resolve(project)
      const lockPath = join(absoluteProject, '.codex-bridge', 'relay.lock')
      mkdirSync(dirname(lockPath), { recursive: true })
      const args = ['-n', '-E', '75', lockPath, process.execPath,
        resolve(process.argv[1]), 'relay', '--_locked', '--project', absoluteProject,
        ...(once ? ['--once'] : [])]
      const result = spawnSync(process.env.CODEX_BRIDGE_FLOCK_BIN || '/usr/bin/flock', args, { stdio: 'inherit' })
      if (result.error) {
        console.error(`codex-bridge relay: cannot start flock: ${result.error.message}`)
        process.exitCode = 1
      } else if (result.status === 75) {
        console.error(`codex-bridge relay: another relay already holds ${lockPath}`)
        process.exitCode = 1
      } else process.exitCode = result.status ?? 1
      break
    }
    if (once) {
      if (!await relayAll(project)) process.exitCode = 1
    } else {
      console.error(`codex-bridge relay: watching ${join(project, '.codex-bridge')}`)
      while (true) {
        let ok = false
        try { ok = await relayAll(project) }
        catch (err) { console.error(`codex-bridge relay: ${err.message}`) }
        await new Promise(resolve => setTimeout(resolve, ok ? 1000 : 5000))
      }
    }
    break
  }
  case 'clear': {
    const clearQueue = rest.includes('--queue')
    if (rest[0] !== '--bridge' || !validName(rest[1]) || rest.some((arg, i) => i > 1 && arg !== '--queue') ||
        (clearQueue && rest.filter(arg => arg === '--queue').length !== 1)) {
      console.error('usage: bridge.mjs clear --bridge <name> [--queue]')
      process.exit(1)
    }
    setDir(process.cwd(), rest[1])
    if (!existsSync(CHAT)) {
      console.error(`bridge ${rest[1]} is not open`)
      process.exit(1)
    }
    open()
    if (clearQueue) {
      for (const file of readdirSync(DIR).filter(name => /^queue-[0-9a-f-]+\.json$/.test(name)))
        rmSync(join(DIR, file), { force: true })
    }
    break
  }
  case 'wake': {
    if (rest[0] !== '--thread' || !rest[1] || !rest.slice(2).join(' ').trim()) {
      console.error('usage: bridge.mjs wake --thread <UUID> <message>')
      process.exit(1)
    }
    const { wakeThread } = await import('./codex-rpc.mjs')
    try {
      const result = await wakeThread(rest[1], rest.slice(2).join(' '), process.env.CODEX_BRIDGE_DAEMON_SOCK || undefined)
      if (result.status === 'started') console.log(`turn ${result.turnId} started on thread ${rest[1]}`)
      else {
        const hint = result.status === 'active' ? 'a turn is running; use codex queue, delivered when it ends'
          : result.status === 'notLoaded' ? 'no client holds the thread; use codex queue --resume'
          : 'nothing started'
        console.error(`thread ${rest[1]} is ${result.status}: ${hint}`)
        process.exit(2)
      }
    } catch (err) { console.error(err.message); process.exit(1) }
    break
  }
  default:
    console.error('usage: bridge.mjs hook [claude|agy|codex]  |  bridge.mjs channel  |  bridge.mjs agy-channel [--bridge <name>] [--cwd <path>] [--conversation <id>] [--once]  |  bridge.mjs say [--bridge <name>] <text>  |  bridge.mjs send --bridge <name> <message>  |  bridge.mjs relay [--once] [--project <path>]  |  bridge.mjs clear --bridge <name>  |  bridge.mjs wake --thread <UUID> <message>')
    process.exit(1)
}
