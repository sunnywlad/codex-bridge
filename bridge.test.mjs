import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { channelResponse } from './channel-protocol.mjs'
import { findClaudePane, idleCompactDecision } from './idle-compact.mjs'
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DIR = mkdtempSync(join(tmpdir(), 'codex-bridge-'))
const BDIR = join(DIR, '.codex-bridge')
const CHAT = join(BDIR, 'chat.md')
const BRIDGE = new URL('./bridge.mjs', import.meta.url).pathname
const ISOLATED_BIN = join(DIR, 'isolated-bin')
const FAKE_CODEX = join(DIR, 'fake-codex')
const WAKE_LOG = join(DIR, 'wake-log')
const SESSION_ROOT = join(DIR, 'sessions')
writeFileSync(FAKE_CODEX, '#!/usr/bin/env node\nrequire("node:fs").appendFileSync(process.env.CODEX_BRIDGE_WAKE_LOG, JSON.stringify(process.argv.slice(2)) + "\\n")\n')
chmodSync(FAKE_CODEX, 0o755)
mkdirSync(ISOLATED_BIN)
const FAKE_PS = join(ISOLATED_BIN, 'ps')
writeFileSync(FAKE_PS, "#!/bin/sh\nprintf '1 isolated-parent\\n'\n")
chmodSync(FAKE_PS, 0o755)
const env = { ...process.env, CODEX_BRIDGE_WAIT_MS: '3000', CODEX_BRIDGE_SESSIONS: SESSION_ROOT,
  CODEX_BRIDGE_CODEX_BIN: FAKE_CODEX, CODEX_BRIDGE_WAKE_LOG: WAKE_LOG }
delete env.PLUGIN_DATA
delete env.CODEX_BRIDGE_CHANNEL
delete env.CODEX_BRIDGE_THREAD
delete env.CODEX_BRIDGE_DEBUG
delete env.CODEX_BRIDGE_AGY_CWD
delete env.NODE_TEST_CONTEXT
const sleep = ms => new Promise(r => setTimeout(r, ms))
const chat = () => readFileSync(CHAT, 'utf8')
const reset = () => {
  rmSync(BDIR, { recursive: true, force: true })
  rmSync(SESSION_ROOT, { recursive: true, force: true })
}

let outputSerial = 0
function run(args, stdin = '', extraEnv = {}) {
  return new Promise(resolve => {
    const file = join(DIR, `hook-output-${outputSerial++}`)
    const fd = openSync(file, 'w')
    const p = spawn(process.execPath, [BRIDGE, ...args], { cwd: DIR, env: { ...env, ...extraEnv }, stdio: ['pipe', fd, 'inherit'] })
    p.on('close', () => {
      closeSync(fd)
      const out = readFileSync(file, 'utf8').trim()
      rmSync(file)
      resolve(out)
    })
    p.stdin.end(stdin)
  })
}

/** Stop hook for one side; resolves with its JSON output (or null). */
async function stop(side, msg, session = `${side}-1`, extra = {}, extraEnv = {}) {
  const out = await run(['hook', side], JSON.stringify({ hook_event_name: 'Stop', cwd: DIR, session_id: session, last_assistant_message: msg, ...extra }), extraEnv)
  return out ? JSON.parse(out) : null
}
/** UserPromptSubmit hook for one side; resolves with additionalContext (or null). */
async function prompt(side, text, session = `${side}-1`, extraEnv = {}) {
  const out = await run(['hook', side], JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: DIR, session_id: session, prompt: text }), extraEnv)
  return out ? JSON.parse(out).hookSpecificOutput.additionalContext : null
}
const sessionStart = (source, session = 'codex-beta') => run(['hook', 'codex'], JSON.stringify({
  hook_event_name: 'SessionStart', cwd: DIR, session_id: session, source,
}))

test('idle compaction decision requires an ended, idle, warm, large turn and tracks its uuid', () => {
  const now = Date.parse('2026-12-10T12:00:00Z')
  const entry = (minutes, tokens = 130_000, stopReason = 'end_turn', type = 'assistant', uuid = 'turn-a') => ({
    type, timestamp: new Date(now - minutes * 60_000).toISOString(), uuid,
    message: { stop_reason: stopReason, usage: { input_tokens: tokens } },
  })
  const decide = (entries, settings = {}, treated = null) => idleCompactDecision(entries, now, settings, treated)
  assert.equal(decide([entry(56)]).action, 'send')
  const after = { timestamp: new Date(now - 55.9 * 60_000).toISOString() }
  assert.equal(decide([entry(56), { ...after, type: 'attachment' }, { ...after, type: 'system', subtype: 'turn_duration' }]).action, 'send')
  assert.equal(decide([entry(56, 130_000, 'tool_use')]).reason, 'turn_incomplete')
  assert.equal(decide([entry(56), { type: 'user', timestamp: new Date(now - 55 * 60_000).toISOString() }]).reason, 'turn_incomplete')
  assert.equal(decide([entry(50)]).reason, 'too_recent')
  assert.equal(decide([entry(61)]).reason, 'cache_cold')
  assert.equal(decide([entry(56, 94_999)]).reason, 'below_threshold')
  assert.equal(decide([entry(56)], { tokens: 0 }).reason, 'disabled')
  assert.equal(decide([entry(56)], {}, 'turn-a').reason, 'already_treated')
  assert.equal(decide([entry(56, 130_000, 'end_turn', 'assistant', 'turn-b')], {}, 'turn-a').action, 'send')
})

test('findClaudePane matches the parent pid in simulated tmux output', () => {
  assert.equal(findClaudePane('%4 123\n%8 456\n', 456), '%8')
  assert.equal(findClaudePane('%4 123\n', 456), undefined)
})
/** An addressed reply that opens the bridge. Both Stop hooks return; the channel delivers to Claude. */
const openWith = (side, msg) => stop(side, `@${side === 'codex' ? 'claude' : 'codex'} ${msg}`)
const wakeEnv = { CODEX_BRIDGE_CODEX_BIN: FAKE_CODEX, CODEX_BRIDGE_WAKE_LOG: WAKE_LOG }
const rawWakeCalls = () => existsSync(WAKE_LOG) ? readFileSync(WAKE_LOG, 'utf8').trim().split('\n').map(JSON.parse) : []
const wakeCalls = () => rawWakeCalls().map(args => args[0] === 'queue' && args[4]?.startsWith('New message from Claude via codex-bridge ')
  ? [...args.slice(0, 4), 'New message available.'] : args)
function readyToWake() {
  reset()
  rmSync(WAKE_LOG, { force: true })
  mkdirSync(BDIR, { recursive: true })
  writeFileSync(CHAT, '')
  writeFileSync(join(BDIR, 'claude.channel'), String(process.pid))
}
function rollout(name, payload, modified, daysAgo = 0) {
  const date = new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10).replaceAll('-', '/')
  const folder = join(SESSION_ROOT, date)
  mkdirSync(folder, { recursive: true })
  const file = join(folder, `rollout-${name}.jsonl`)
  writeFileSync(file, JSON.stringify({ type: 'session_meta', payload }) + '\nnot JSON on line two\n')
  utimesSync(file, modified, modified)
}

test('SessionStart emits the latest Claude block only after compact for a named bridge member', async () => {
  reset()
  await prompt('codex', 'B-beta: join', 'codex-beta')
  const betaChat = join(BDIR, 'beta', 'chat.md')
  appendFileSync(betaChat, '## claude @ 2026-10-25T10:00:00.000Z\nEarlier reply\n\n')
  appendFileSync(betaChat, '## claude @ 2026-10-25T10:01:00.000Z\nLatest reply\n\n')

  const compact = JSON.parse(await sessionStart('compact'))
  assert.match(compact.hookSpecificOutput.additionalContext, /\[claude\] Latest reply/)
  assert.doesNotMatch(compact.hookSpecificOutput.additionalContext, /Earlier reply/)
  assert.equal(await sessionStart('startup'), '')
  assert.equal(await sessionStart('resume'), '')

  reset()
  await prompt('codex', 'B-beta: join', 'codex-beta')
  assert.equal(await sessionStart('compact'), '') // the chat contains no Claude message

  appendFileSync(betaChat, '## claude @ 2026-10-25T10:02:00.000Z\nMember reply\n\n')
  const member = JSON.parse(readFileSync(join(BDIR, 'beta', 'codex.member.json'), 'utf8'))
  assert.equal(member.id, 'codex-beta')
  const strangerSession = join(BDIR, 'sessions', `codex-${createHash('sha256').update('codex-stranger').digest('hex')}.json`)
  writeFileSync(strangerSession, JSON.stringify({ id: 'codex-stranger', name: 'beta', pid: process.pid }))
  assert.equal(await sessionStart('compact', 'codex-stranger'), '')
})

test('no bridge and no @-address: hooks are no-ops', async () => {
  reset()
  assert.equal(await stop('claude', 'hello'), null)
  assert.equal(await prompt('claude', 'fix the tests'), null)
  assert.ok(!existsSync(CHAT))
})

test('Codex returns idle after sending and Claude wakes its named session for the next reply', async () => {
  reset()
  rmSync(WAKE_LOG, { force: true })
  await prompt('codex', 'B-beta: join', 'codex-beta')
  await prompt('claude', 'B-beta: join', 'claude-beta')
  const beta = join(BDIR, 'beta')
  writeFileSync(join(beta, 'claude.channel'), String(process.pid))

  const started = Date.now()
  const result = await stop('codex', '@claude beta: question', 'codex-beta')
  assert.ok(Date.now() - started < 1000, 'Codex must return before its wait budget expires')
  assert.equal(result, null)
  assert.ok(!existsSync(join(beta, 'codex.waiting')), 'an idle Codex must remain available for queue delivery')
  assert.match(readFileSync(join(beta, 'chat.md'), 'utf8'), /question/)

  const listeningAt = Date.now()
  assert.equal(await stop('codex', '[WAITING]', 'codex-beta'), null)
  assert.ok(Date.now() - listeningAt < 1000, 'listening must not keep Codex working')
  assert.equal(await stop('claude', '@codex beta: answer', 'claude-beta', {}, wakeEnv), null)
  assert.deepEqual(wakeCalls(), [['queue', '--thread', 'codex-beta', '--message', 'New message available.']])
  const queuedPrompt = rawWakeCalls()[0][4]
  assert.match(queuedPrompt, /New message from Claude via codex-bridge \(wake_id=[0-9a-f-]+\):\n\n\[claude\] answer/)
  assert.equal(await prompt('codex', queuedPrompt, 'codex-beta'), null)
  assert.equal(await prompt('codex', 'continue', 'codex-beta'), null, 'the reply must be delivered only once')
})

test('a named marker that opens a later line still reaches the peer, without the preamble', async () => {
  reset()
  await prompt('codex', 'B-beta: join', 'codex-beta')
  await prompt('claude', 'B-beta: join', 'claude-beta')
  const beta = join(BDIR, 'beta')
  writeFileSync(join(beta, 'claude.channel'), String(process.pid))
  assert.equal(await stop('claude', 'Je transmets la tâche à Codex.\n\n@codex beta: build it', 'claude-beta', {}, wakeEnv), null)
  const written = readFileSync(join(beta, 'chat.md'), 'utf8')
  assert.match(written, /build it/)
  assert.doesNotMatch(written, /Je transmets/)
  reset()
  await prompt('codex', 'B-beta: join', 'codex-beta')
  await prompt('claude', 'B-beta: join', 'claude-beta')
  assert.equal(await stop('claude', 'cite: @codex beta: not a marker', 'claude-beta', {}, wakeEnv), null)
  assert.ok(!/not a marker/.test(readFileSync(join(BDIR, 'beta', 'chat.md'), 'utf8')), 'a mid-line marker stays ignored')
})

test('@claude at the start of a Codex reply opens the bridge, strips the prefix', async () => {
  reset()
  assert.equal(await openWith('codex', 'Redis or Memcached for caching?'), null)
  assert.ok(!existsSync(join(BDIR, 'codex.waiting')))
  assert.equal(chat(), chat().match(/^## codex @ [^\n]+\nRedis or Memcached for caching\?\n\n$/)?.[0])
  assert.equal(readFileSync(join(BDIR, '.gitignore'), 'utf8'), '*\n')
  assert.match(await prompt('claude', 'hi'), /Unread from the bridge:\n\n\[codex\] Redis or Memcached for caching\?/) // idle Claude, no channel: a prompt catches it up
  assert.equal(await stop('claude', '@codex Redis, it has persistence. [DONE]'), null)
  assert.match((await stop('codex', 'Thanks.'))?.reason ?? '', /\[claude\] Redis, it has persistence\. \[DONE\]/)
  assert.ok(!existsSync(join(BDIR, 'codex.waiting')))
  assert.ok(!chat().includes('Thanks.'))
})

test('a new @-addressed reply after [DONE] starts a fresh conversation', async () => {
  assert.equal(await openWith('codex', 'Next topic: sharding?'), null)
  assert.match(chat(), /^## codex @ [^\n]+\nNext topic: sharding\?\n\n$/) // old conversation gone
  assert.match(await prompt('claude', 'continue'), /\[codex\] Next topic: sharding\?/)
  assert.equal(await stop('claude', '@codex By tenant. [DONE]'), null)
  assert.match(await prompt('codex', 'New message available.'), /\[claude\] By tenant\./)
})

test('prompt context: an open bridge adds instructions only when the prompt names it', async () => {
  reset()
  assert.equal(await prompt('codex', 'refactor the parser with claude'), null) // bare name is not a trigger
  assert.equal(await prompt('codex', 'Discuss caching with claude bridge'), null) // the colon-terminated B-<name>: is the only trigger
  assert.equal(await prompt('codex', 'Explain a B-tree and its depth'), null)
  assert.equal(await prompt('codex', 'Explain a B-tree: how deep is it?'), null) // mid-prompt, so no join
  assert.ok(!existsSync(CHAT)) // no trigger opens nothing
  const ctx = await prompt('codex', 'B-default: discuss caching')
  assert.match(ctx, /Claude Bridge: .*start your reply with @claude/i)
  assert.match(ctx, /If you are replying to the user, answer normally without that prefix/i)
  assert.doesNotMatch(ctx, /a reply to a bridge message is forwarded/i)
  assert.match(ctx, /Do not use the `claude` CLI or any MCP tool/)
  const codexWaiting = openWith('codex', 'Q')
  await sleep(300)
  const plain = await prompt('claude', 'anything')
  assert.doesNotMatch(plain ?? '', /Claude Bridge:/)
  const claudeContext = await prompt('claude', 'B-alpha:')
  assert.match(claudeContext, /Codex Bridge: .*start your reply with @codex alpha:/i)
  assert.match(claudeContext, /never use bare \[WAITING\] instead of a human-facing response/i)
  assert.match(claudeContext, /A received \[DONE\] closes the peer exchange, but does not suppress a needed response to the human/i)
  const codexContext = await prompt('codex', 'B-alpha:')
  assert.match(codexContext, /does not carry Codex-to-Codex messages.*codex queue --thread/i)
  assert.match(codexContext, /Never include @claude, \[WAITING\], or \[DONE\] in a user-facing reply/i)
  reset()
  await codexWaiting
})

test('prompt hook hands over unread messages, so a plain prompt to an idle Codex catches it up', async () => {
  reset()
  assert.equal(await openWith('claude', 'Should we shard by tenant?'), null)
  const ctx = await prompt('codex', 'go')
  assert.match(ctx, /Unread from the bridge:\n\n\[claude\] Should we shard by tenant\?/)
  assert.match((await stop('codex', '@claude Yes, by tenant.'))?.reason ?? '', /\[claude\] Should we shard by tenant\?/)
  assert.match(await prompt('claude', 'continue'), /\[codex\] Yes, by tenant\./)
  reset()
})

test('queued wake includes the bridge content and its exact prompt hook acknowledges it', async () => {
  reset()
  rmSync(WAKE_LOG, { force: true })
  await prompt('codex', 'go', 'codex-1', { CODEX_BRIDGE_THREAD: 'codex-1' })
  const stateFile = join(BDIR, 'codex.json')
  assert.equal(await stop('claude', '@codex Reliable delivery', 'claude-1', {}, wakeEnv), null)
  const queuedPrompt = rawWakeCalls()[0][4]
  assert.match(queuedPrompt, /\[claude\] Reliable delivery/)
  assert.equal(await prompt('codex', queuedPrompt, 'codex-1'), null)
  const state = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.equal(state.seen, 1)
  assert.equal(await prompt('codex', 'continue'), null, 'acknowledged context is not repeated')
  reset()
})

test('[WAITING] listens without sending; the listener gets the question at once', async () => {
  reset()
  assert.equal(await openWith('claude', 'Should we shard by tenant?'), null)
  const codexGot = await stop('codex', '[WAITING]')
  assert.match(codexGot.reason, /\[claude\] Should we shard by tenant\?/)
  assert.ok(!chat().includes('[WAITING]'))
  reset()
})

test('a message that lands while Claude is away is delivered on its next prompt', async () => {
  reset()
  assert.equal(await openWith('claude', 'A1'), null)
  await stop('codex', '[WAITING]')                        // codex has A1 and is "thinking"
  await run(['say', 'U1'])                                // human interjects
  assert.match((await stop('codex', '@claude C1')).reason, /\[user\] U1/) // codex replies to A1 and also sees U1
  assert.equal(await stop('claude', '@codex A2'), null)
  const claudeGot = await prompt('claude', 'continue')
  assert.match(claudeGot, /\[user\] U1/)
  assert.match(claudeGot, /\[codex\] C1/)
  assert.match((await stop('codex', '@claude Noted.')).reason, /\[claude\] A2/)
})

test('[WAITING] on a later Codex turn returns idle without re-delivering the last message', async () => {
  reset()
  assert.equal(await openWith('claude', 'Q'), null)
  assert.match((await stop('codex', '[WAITING]')).reason, /\[claude\] Q/)
  const again = await stop('codex', '[WAITING] I need a moment.')
  assert.equal(again, null)
  reset()
})

test('side is detected from the Codex payload when no side is given', async () => {
  reset()
  assert.equal(await openWith('claude', 'Who are you?'), null)
  const out = JSON.parse(await run(['hook'], JSON.stringify({ hook_event_name: 'Stop', cwd: DIR, session_id: 'x', turn_id: 't1', last_assistant_message: '@claude Codex here.' })))
  assert.match(out.reason, /\[claude\] Who are you\?/)
  assert.match(await prompt('claude', 'continue'), /\[codex\] Codex here\./)
  assert.match(chat(), /## codex @ [^\n]+\nCodex here\./)
})

test('quoted markers: mid-sentence [DONE] does not end, a quoted header line does not split a block', async () => {
  reset()
  assert.equal(await openWith('codex', 'I will say [DONE] when we agree. Your last block was:\n## codex @ 2026-01-01T00:00:00.000Z\nhello'), null)
  const claudeGot = await prompt('claude', 'continue')
  assert.ok(claudeGot.includes('[codex] I will say [DONE] when we agree. Your last block was:\n ## codex @ 2026-01-01T00:00:00.000Z\nhello'))
  assert.ok(!claudeGot.includes('[codex] hello'))
  writeFileSync(join(BDIR, 'claude.channel'), String(process.pid))
  assert.equal(await stop('claude', '@codex Fine.'), null)
  assert.match(await prompt('codex', 'New message available.'), /\[claude\] Fine\./) // still open
  reset()
})

test('a half-written block is not delivered until it is complete', async () => {
  reset()
  assert.equal(await openWith('codex', 'Q'), null)
  appendFileSync(CHAT, '## claude @ 2026-01-01T00:00:00.000Z\nHalf')
  assert.equal(await stop('codex', '[WAITING]'), null)
  appendFileSync(CHAT, ' and whole.\n\n')
  assert.match((await stop('codex', '[WAITING]')).reason, /\[claude\] Half and whole\./)
})

test('message cap closes the conversation', async () => {
  reset()
  mkdirSync(BDIR, { recursive: true }); writeFileSync(CHAT, '')
  for (let i = 0; i < 40; i++) await run(['say', `m${i}`])
  assert.match((await stop('codex', '[WAITING]')).reason, /\[user\] m39/) // backlog is delivered first
  assert.equal(await stop('codex', '[WAITING]'), null)
  assert.match(chat(), /## bridge @ [^\n]+\nMessage cap \(40\) reached\. \[DONE\]/)
})

test('Claude Stop returns immediately when no Codex reply or channel is available', async () => {
  reset()
  const started = Date.now()
  const out = await openWith('claude', 'Anyone there?')
  assert.equal(out, null)
  assert.ok(Date.now() - started < 250)
})

test('removing the folder unblocks Codex waiting for Claude', async () => {
  reset()
  const codexWaiting = openWith('codex', 'Waiting…')
  await sleep(300)
  reset()
  assert.equal(await codexWaiting, null)
})

test('Claude Stop hook does not wait while a live channel owns delivery', async () => {
  reset()
  assert.equal(await openWith('codex', 'Q'), null)
  writeFileSync(join(BDIR, 'claude.channel'), String(process.pid)) // a live channel
  const t = Date.now()
  assert.equal(await stop('claude', '@codex A'), null)
  assert.ok(Date.now() - t < 1500, 'returned without waiting')
  assert.match(await prompt('codex', 'New message available.'), /\[claude\] A/)
  reset()
})

test('Claude Stop hook returns immediately when the channel is already alive', async () => {
  reset()
  mkdirSync(BDIR, { recursive: true })
  writeFileSync(CHAT, '## codex @ 2026-10-06T12:00:00.000Z\nQuestion?\n\n')
  writeFileSync(join(BDIR, 'claude.channel'), String(process.pid))
  const started = Date.now()
  assert.equal(await stop('claude', '@codex Answer'), null)
  assert.ok(Date.now() - started < 250, 'live channel should make Stop return without polling delay')
  assert.match(chat(), /Answer/)
  reset()
})

test('Claude beta Stop returns promptly when its session channel is live', async () => {
  reset()
  const id = 'claude-beta-live-session'
  const home = join(DIR, 'claude-beta-home')
  const sessions = join(home, '.claude', 'sessions')
  mkdirSync(sessions, { recursive: true })
  writeFileSync(join(sessions, '424242.json'), JSON.stringify({ pid: 424242, sessionId: id, cwd: DIR }))
  await prompt('claude', 'B-beta: join', id, { HOME: home })
  mkdirSync(join(BDIR, 'beta'), { recursive: true })
  writeFileSync(CHAT, '')
  writeFileSync(join(BDIR, 'beta', 'chat.md'), '')

  const output = join(DIR, 'beta-channel.out')
  const fd = openSync(output, 'w')
  const channelProcess = spawn('sh', ['-c', 'sleep 10 | CODEX_BRIDGE_CHANNEL=1 CLAUDE_CODE_SESSION_ID="$1" HOME="$2" exec "$3" "$4" channel', 'bridge-test', id, home, process.execPath, BRIDGE], {
    cwd: DIR,
    env,
    stdio: ['pipe', fd, 'inherit'],
    detached: true,
  })
  try {
    const deadline = Date.now() + 2000
    while (!existsSync(join(BDIR, 'claude.channel')) && !existsSync(join(BDIR, 'beta', 'claude.channel')) && Date.now() < deadline)
      await sleep(20)
    assert.equal(channelProcess.exitCode, null, 'channel process should remain live')
    const started = Date.now()
    const result = await stop('claude', '@codex beta: live reply', id, {}, { HOME: home, CODEX_BRIDGE_WAIT_MS: '100' })
    assert.ok(Date.now() - started < 250, 'beta Stop should return while its channel is active')
    assert.equal(result, null)
    assert.ok(existsSync(join(BDIR, 'beta', 'claude.channel')), 'session-scoped channel should claim beta marker')
  } finally {
    try { process.kill(-channelProcess.pid, 'SIGTERM') } catch {}
    if (channelProcess.exitCode === null) await new Promise(resolve => channelProcess.once('exit', resolve))
    closeSync(fd)
    reset()
  }
})

test('channel follows its parent Claude to the new session id after /clear', async () => {
  reset()
  const stale = 'claude-before-clear'
  const live = 'claude-after-clear'
  const home = join(DIR, 'claude-clear-home')
  const sessions = join(home, '.claude', 'sessions')
  mkdirSync(sessions, { recursive: true })
  // The channel wrapper keeps stdin open and exposes the post-/clear session under its PID.
  writeFileSync(join(sessions, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: live, cwd: DIR }))
  await prompt('claude', 'B-beta: join', live, { HOME: home })
  writeFileSync(join(BDIR, 'beta', 'chat.md'), '')

  const channelProcess = spawn('sh', ['-c',
    'printf \'{"pid":%s,"sessionId":"claude-after-clear","cwd":"%s"}\\n\' "$$" "$PWD" > "$HOME/.claude/sessions/$$.json"; sleep 10 | exec "$1" "$2" channel',
    'bridge-test', process.execPath, BRIDGE,
  ], {
    cwd: DIR,
    env: { ...env, HOME: home, CODEX_BRIDGE_CHANNEL: '1', CLAUDE_CODE_SESSION_ID: stale },
    stdio: ['ignore', 'ignore', 'inherit'],
    detached: true,
  })
  try {
    const deadline = Date.now() + 2000
    while (!existsSync(join(BDIR, 'beta', 'claude.channel')) && Date.now() < deadline) await sleep(20)
    const channelPid = Number(readFileSync(join(BDIR, 'beta', 'claude.channel'), 'utf8'))
    assert.ok(channelPid > 0 && process.kill(channelPid, 0), 'channel should claim the live session bridge, not the stale one')
  } finally {
    try { process.kill(-channelProcess.pid, 'SIGTERM') } catch { channelProcess.kill('SIGTERM') }
    if (channelProcess.exitCode === null) await new Promise(resolve => channelProcess.once('exit', resolve))
    reset()
  }
})

test('Claude Stop hook that opens the bridge returns once the channel claims the folder a moment later', async () => {
  reset()
  const claudeStop = stop('claude', '@codex Redis or Memcached?')
  await sleep(700)
  const claimedAt = Date.now()
  writeFileSync(join(BDIR, 'claude.channel'), String(process.pid)) // channel claims the new bridge
  assert.equal(await claudeStop, null)
  assert.ok(Date.now() - claimedAt < 250, 'returned promptly after the channel became active')
  assert.match(chat(), /## claude @ [^\n]+\nRedis or Memcached\?/)
  reset()
})

test('Claude wakes idle Codex with the saved configured thread and a short queue message', async () => {
  readyToWake()
  const thread = '01a11151-0f06-70b1-949b-f1a3be4513b2'
  await prompt('codex', 'go', 'codex-1', { CODEX_BRIDGE_THREAD: thread })
  assert.equal(JSON.parse(readFileSync(join(BDIR, 'codex.json'), 'utf8')).thread, thread)
  assert.equal(await stop('claude', '@codex A', 'claude-1', {}, wakeEnv), null)
  assert.deepEqual(wakeCalls(), [['queue', '--thread', thread, '--message', 'New message available.']])
})

test('opening a new bridge keeps the Codex thread learned before chat exists', async () => {
  reset()
  rmSync(WAKE_LOG, { force: true })
  const thread = 'configured-before-chat'
  await prompt('codex', 'ordinary prompt', 'codex-1', { CODEX_BRIDGE_THREAD: thread })
  assert.ok(!existsSync(CHAT))
  writeFileSync(join(BDIR, 'claude.channel'), String(process.pid))
  assert.equal(await stop('claude', '@codex A', 'claude-1', {}, wakeEnv), null)
  assert.deepEqual(wakeCalls(), [['queue', '--thread', thread, '--message', 'New message available.']])
})

test('Claude does not queue while the Codex Stop hook is waiting', async () => {
  readyToWake()
  await prompt('codex', 'go', 'codex-1', { CODEX_BRIDGE_THREAD: 'codex-thread' })
  writeFileSync(join(BDIR, 'codex.waiting'), String(process.pid))
  assert.equal(await stop('claude', '@codex A', 'claude-1', {}, wakeEnv), null)
  assert.deepEqual(wakeCalls(), [])
})

test('a stale waiting marker does not prevent the wake', async () => {
  readyToWake()
  await prompt('codex', 'go', 'codex-1', { CODEX_BRIDGE_THREAD: 'codex-thread' })
  writeFileSync(join(BDIR, 'codex.waiting'), '999999999')
  assert.equal(await stop('claude', '@codex A', 'claude-1', {}, wakeEnv), null)
  assert.equal(wakeCalls().length, 1)
})

test('without a Codex thread Claude does not queue or crash', async () => {
  readyToWake()
  assert.equal(await stop('claude', '@codex A', 'claude-1', {}, wakeEnv), null)
  assert.deepEqual(wakeCalls(), [])
})

test('CODEX_BRIDGE_THREAD supplies the thread when the hook payload has no ID', async () => {
  readyToWake()
  const thread = 'configured-thread'
  assert.equal(await stop('claude', '@codex A', 'claude-1', {}, { ...wakeEnv, CODEX_BRIDGE_THREAD: thread }), null)
  assert.deepEqual(wakeCalls(), [['queue', '--thread', thread, '--message', 'New message available.']])
})

test('hook session_id is saved for waking Codex when no configured thread exists', async () => {
  readyToWake()
  await run(['hook', 'codex'], JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: DIR, session_id: 'hook-session', thread_id: 'hook-thread', prompt: 'go' }))
  assert.equal(JSON.parse(readFileSync(join(BDIR, 'codex.json'), 'utf8')).thread, 'hook-session')
  assert.equal(await stop('claude', '@codex A', 'claude-1', {}, wakeEnv), null)
  assert.deepEqual(wakeCalls(), [['queue', '--thread', 'hook-session', '--message', 'New message available.']])
})

test('configured thread takes priority over the ID saved from a Codex hook', async () => {
  readyToWake()
  await run(['hook', 'codex'], JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: DIR, session_id: 'hook-session', prompt: 'go' }))
  assert.equal(await stop('claude', '@codex A', 'claude-1', {}, { ...wakeEnv, CODEX_BRIDGE_THREAD: 'configured-thread' }), null)
  assert.deepEqual(wakeCalls(), [['queue', '--thread', 'configured-thread', '--message', 'New message available.']])
})

test('discovery picks the newest codex-tui rollout in the bridge cwd', async () => {
  readyToWake()
  const now = Date.now()
  rollout('older-good', { originator: 'codex-tui', cwd: DIR, id: 'older-good' }, new Date(now - 4000))
  rollout('newer-good', { originator: 'codex-tui', cwd: DIR, id: 'newer-good' }, new Date(now - 3000))
  rollout('exec', { originator: 'codex_exec', cwd: DIR, id: 'exec' }, new Date(now - 2000))
  rollout('other-cwd', { originator: 'codex-tui', cwd: '/somewhere-else', id: 'other-cwd' }, new Date(now - 1000))
  assert.equal(await stop('claude', '@codex A', 'claude-1', {}, wakeEnv), null)
  assert.deepEqual(wakeCalls(), [['queue', '--thread', 'newer-good', '--message', 'New message available.']])
})

test('discovery searches only three days and twenty newest rollouts', async () => {
  readyToWake()
  const now = Date.now()
  rollout('old-day', { originator: 'codex-tui', cwd: DIR, id: 'old-day' }, new Date(now), 3)
  rollout('twenty-first', { originator: 'codex-tui', cwd: DIR, id: 'twenty-first' }, new Date(now - 30_000))
  for (let i = 0; i < 20; i++) rollout(`exec-${i}`, { originator: 'codex_exec', cwd: DIR, id: `exec-${i}` }, new Date(now - i * 1000))
  assert.equal(await stop('claude', '@codex A', 'claude-1', {}, wakeEnv), null)
  assert.deepEqual(wakeCalls(), [])
})

test('debug file captures hook input and environment names for each side', async () => {
  reset()
  mkdirSync(BDIR, { recursive: true })
  writeFileSync(join(BDIR, 'debug'), '')
  const claudeInput = '{ "hook_event_name": "UserPromptSubmit", "cwd": ' + JSON.stringify(DIR) + ', "prompt": "go" }'
  const codexInput = '{ "hook_event_name": "UserPromptSubmit", "cwd": ' + JSON.stringify(DIR) + ', "prompt": "go", "session_id": "id" }'
  for (const [side, input] of [['claude', claudeInput], ['codex', codexInput]]) {
    await run(['hook', side], input, { OTHER_SECRET_MARKER: 'never-write-this-value' })
    const raw = readFileSync(join(BDIR, `debug-${side}.json`), 'utf8')
    const debug = JSON.parse(raw)
    assert.equal(debug.input, input)
    assert.equal(debug.cwd, DIR)
    assert.ok(Number.isInteger(debug.ppid) && debug.ppid > 0)
    assert.ok(debug.envKeys.includes('OTHER_SECRET_MARKER'))
    assert.ok(!('CODEX_BRIDGE_DEBUG' in debug.bridgeEnv))
    assert.equal(debug.bridgeEnv.CODEX_BRIDGE_WAIT_MS, '3000')
    assert.ok(!raw.includes('never-write-this-value'))
  }
})

test('debug environment variable and home fallback each enable capture', async () => {
  reset()
  const input = JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: DIR, prompt: 'go' })
  await run(['hook', 'claude'], input, { CODEX_BRIDGE_DEBUG: '' })
  assert.equal(JSON.parse(readFileSync(join(BDIR, 'debug-claude.json'), 'utf8')).bridgeEnv.CODEX_BRIDGE_DEBUG, '')
  reset()
  const home = join(DIR, 'home')
  mkdirSync(join(home, '.codex-bridge'), { recursive: true })
  writeFileSync(join(home, '.codex-bridge', 'debug'), '')
  await run(['hook', 'codex'], input, { HOME: home })
  assert.equal(JSON.parse(readFileSync(join(BDIR, 'debug-codex.json'), 'utf8')).input, input)
})

test('named alpha and beta keep messages and Codex wake targets separate', async () => {
  reset()
  rmSync(WAKE_LOG, { force: true })
  for (const name of ['alpha', 'beta']) {
    const ctx = await prompt('claude', `B-${name}: hello`, `claude-${name}`)
    assert.match(ctx, new RegExp(`bridge ${name}`))
    await prompt('codex', `B-${name}: hello`, `codex-${name}`)
    writeFileSync(join(BDIR, name, 'claude.channel'), String(process.pid))
  }
  assert.equal(await stop('codex', '@claude alpha: alpha question', 'codex-alpha'), null)
  assert.equal(await stop('codex', '@claude beta: beta question', 'codex-beta'), null)
  assert.equal(await stop('claude', '@codex alpha: alpha answer', 'claude-alpha', {}, wakeEnv), null)
  assert.equal(await stop('claude', '@codex beta: beta answer', 'claude-beta', {}, wakeEnv), null)
  const alpha = readFileSync(join(BDIR, 'alpha', 'chat.md'), 'utf8')
  const beta = readFileSync(join(BDIR, 'beta', 'chat.md'), 'utf8')
  assert.match(alpha, /alpha question[\s\S]*alpha answer/)
  assert.doesNotMatch(alpha, /beta (question|answer)/)
  assert.match(beta, /beta question[\s\S]*beta answer/)
  assert.doesNotMatch(beta, /alpha (question|answer)/)
  assert.deepEqual(wakeCalls().map(c => c[2]), ['codex-alpha', 'codex-beta'])
})

test('named bridge ignores unrelated replies and forwards a reply to a delivered message', async () => {
  reset()
  await prompt('claude', 'B-alpha: test', 'claude-alpha')
  await prompt('codex', 'B-alpha: test', 'codex-alpha')
  writeFileSync(join(BDIR, 'alpha', 'claude.channel'), String(process.pid))
  assert.equal(await stop('claude', 'Progress update for the user.', 'claude-alpha'), null)
  assert.doesNotMatch(readFileSync(join(BDIR, 'alpha', 'chat.md'), 'utf8'), /Progress update/)
  await stop('codex', '@claude alpha: question', 'codex-alpha', {}, { CODEX_BRIDGE_WAIT_MS: '0' })
  rmSync(join(BDIR, 'alpha', 'claude.channel'))
  assert.match(await prompt('claude', 'continue', 'claude-alpha'), /\[codex\] question/)
  writeFileSync(join(BDIR, 'alpha', 'claude.channel'), String(process.pid))
  assert.equal(await stop('claude', '@codex alpha: Answer.', 'claude-alpha', {}, wakeEnv), null)
  assert.match(readFileSync(join(BDIR, 'alpha', 'chat.md'), 'utf8'), /## claude @ [^\n]+\nAnswer\./)
  assert.equal(await stop('claude', 'Another status.', 'claude-alpha'), null)
  assert.doesNotMatch(readFileSync(join(BDIR, 'alpha', 'chat.md'), 'utf8'), /Another status/)
})

test('Stop forwards a bridge response only when it is explicitly addressed', async () => {
  reset()
  await prompt('claude', 'B-alpha: test', 'claude-alpha')
  await prompt('codex', 'B-alpha: test', 'codex-alpha')
  const file = join(BDIR, 'alpha', 'chat.md')
  writeFileSync(join(BDIR, 'alpha', 'claude.channel'), String(process.pid))
  await stop('codex', '@claude alpha: What is your UID?', 'codex-alpha', {}, { CODEX_BRIDGE_WAIT_MS: '0' })
  rmSync(join(BDIR, 'alpha', 'claude.channel'))
  await prompt('claude', 'continue', 'claude-alpha')
  writeFileSync(join(BDIR, 'alpha', 'claude.channel'), String(process.pid))

  await stop('claude', 'My UID is 12345.', 'claude-alpha')
  assert.doesNotMatch(readFileSync(file, 'utf8'), /My UID is 12345/)

  await stop('claude', '@codex alpha: My UID is 12345.', 'claude-alpha')
  assert.match(readFileSync(file, 'utf8'), /My UID is 12345/)

  await stop('codex', '[WAITING]', 'codex-alpha')
  await stop('codex', 'My answer to the user.', 'codex-alpha')
  assert.doesNotMatch(readFileSync(file, 'utf8'), /My answer to the user/)
  await stop('codex', '@claude alpha: My answer to the user.', 'codex-alpha')
  assert.match(readFileSync(file, 'utf8'), /My answer to the user/)
})

test('default bridge also leaves unrelated status replies local', async () => {
  reset()
  mkdirSync(BDIR, { recursive: true })
  writeFileSync(CHAT, '')
  assert.equal(await stop('claude', 'Working on the tests.'), null)
  assert.equal(chat(), '')
})

test('an addressed WAITING reply after DONE preserves the named transcript', async () => {
  reset()
  await prompt('codex', 'B-alpha: test', 'codex-alpha')
  const file = join(BDIR, 'alpha', 'chat.md')
  writeFileSync(file, '## claude @ 2026-10-06T00:00:00.000Z\nfinished [DONE]\n\n')
  const before = readFileSync(file, 'utf8')
  assert.match(await prompt('codex', 'continue', 'codex-alpha'), /finished \[DONE\]/)
  assert.match((await stop('codex', '@claude alpha: [WAITING]', 'codex-alpha'))?.reason ?? '', /finished \[DONE\]/)
  assert.equal(readFileSync(file, 'utf8'), before)
})

test('say can address one named bridge without touching another', async () => {
  reset()
  for (const name of ['alpha', 'beta']) {
    mkdirSync(join(BDIR, name), { recursive: true })
    writeFileSync(join(BDIR, name, 'chat.md'), '')
  }
  assert.equal(await run(['say', '--bridge', 'alpha', 'test message']), '')
  assert.match(readFileSync(join(BDIR, 'alpha', 'chat.md'), 'utf8'), /test message/)
  assert.equal(readFileSync(join(BDIR, 'beta', 'chat.md'), 'utf8'), '')
})

test('an explicit attach writes a visible join notice that the peer is not forced to read', async () => {
  reset()
  await prompt('codex', 'B-alpha:', 'codex-alpha')
  assert.match(readFileSync(join(BDIR, 'alpha', 'chat.md'), 'utf8'), /## bridge @ [^\n]+\nCodex CLI joined bridge alpha\./)
  await prompt('claude', 'B-alpha:', 'claude-alpha')
  assert.match(readFileSync(join(BDIR, 'alpha', 'chat.md'), 'utf8'), /Claude Code joined bridge alpha\./)
  writeFileSync(join(BDIR, 'alpha', 'claude.channel'), String(process.pid))
  assert.equal(await stop('claude', '@codex alpha: [WAITING]', 'claude-alpha'), null)
  assert.equal(await prompt('codex', 'continue', 'codex-alpha'), null)
})

test('an attach reopens a chat closed by [DONE] and keeps the Codex thread', async () => {
  reset()
  mkdirSync(join(BDIR, 'alpha'), { recursive: true })
  writeFileSync(join(BDIR, 'alpha', 'chat.md'), '## claude @ 2026-10-18T22:46:35.260Z\nTermine. [DONE]\n\n')
  writeFileSync(join(BDIR, 'alpha', 'codex.json'), JSON.stringify({ first: '', seen: 0, thread: 'T-1' }))
  await prompt('claude', 'B-alpha:', 'claude-alpha')
  const text = readFileSync(join(BDIR, 'alpha', 'chat.md'), 'utf8')
  assert.doesNotMatch(text, /DONE/)
  assert.match(text, /Claude Code joined bridge alpha\./)
  assert.equal(JSON.parse(readFileSync(join(BDIR, 'alpha', 'codex.json'), 'utf8')).thread, 'T-1')
})

test('an attach-only prompt tells the agent to ask nothing and answer [WAITING]', async () => {
  reset()
  assert.match(await prompt('claude', 'B-alpha:', 'claude-alpha'), /ask no question[\s\S]*\[WAITING\]/)
})

test('a replaced named member cannot add messages to the old bridge', async () => {
  reset()
  await prompt('codex', 'B-alpha: old', 'codex-old')
  await prompt('codex', 'B-alpha: new', 'codex-new')
  assert.match((await stop('codex', '@claude alpha: stale', 'codex-old')).systemMessage, /NOT sent.*no longer the member/)
  assert.doesNotMatch(readFileSync(join(BDIR, 'alpha', 'chat.md'), 'utf8'), /stale/)
})

test('a Claude session binds to a named bridge only after explicitly joining it', async () => {
  reset()
  const id = 'claude-beta-session'
  await stop('claude', '@codex initial default message', id, {}, { CODEX_BRIDGE_WAIT_MS: '0' })
  assert.match(readFileSync(CHAT, 'utf8'), /initial default message/)

  await prompt('claude', 'B-beta: join', id)
  const key = createHash('sha256').update(id).digest('hex')
  const session = JSON.parse(readFileSync(join(BDIR, 'sessions', `claude-${key}.json`), 'utf8'))
  assert.equal(session.name, 'beta')
  assert.equal(JSON.parse(readFileSync(join(BDIR, 'beta', 'claude.member.json'), 'utf8')).id, id)

  await stop('claude', '@codex beta: named message', id, {}, { CODEX_BRIDGE_WAIT_MS: '0' })
  assert.match(readFileSync(join(BDIR, 'beta', 'chat.md'), 'utf8'), /named message/)
  assert.doesNotMatch(readFileSync(CHAT, 'utf8'), /named message/)
})

test('two named Claude channels deliver only their own chat', async () => {
  reset()
  const channels = []
  for (const name of ['alpha', 'beta']) {
    await prompt('claude', `B-${name}: test`, `claude-${name}`)
    writeFileSync(join(BDIR, name, 'chat.md'), '')
    const file = join(DIR, `channel-${name}.out`)
    const fd = openSync(file, 'w')
    const proc = spawn('sh', ['-c', `sleep 2 | "${process.execPath}" "${BRIDGE}" channel claude-${name}`], {
      cwd: DIR, env: { ...env, CODEX_BRIDGE_CHANNEL: '1' }, stdio: ['ignore', fd, 'inherit'],
    })
    channels.push({ name, file, fd, proc })
  }
  try {
    for (const { name } of channels)
      appendFileSync(join(BDIR, name, 'chat.md'), `## codex @ 2026-10-06T00:00:00.000Z\n${name} only\n\n`)
    await sleep(1200)
    for (const { name, file } of channels) {
      const output = readFileSync(file, 'utf8')
      assert.match(output, new RegExp(`${name} only`))
      assert.doesNotMatch(output, new RegExp(`${name === 'alpha' ? 'beta' : 'alpha'} only`))
    }
  } finally {
    for (const { proc } of channels) if (proc.exitCode === null) await new Promise(resolve => proc.on('exit', resolve))
    for (const { fd } of channels) closeSync(fd)
  }
})

test('Claude membership keeps the stable CLI PID across prompt and Stop hooks', async () => {
  reset()
  const home = join(DIR, 'claude-home')
  const sessions = join(home, '.claude', 'sessions')
  mkdirSync(sessions, { recursive: true })
  writeFileSync(join(sessions, '424242.json'), JSON.stringify({ pid: 424242, sessionId: 'claude-alpha', cwd: DIR }))
  await prompt('claude', 'B-alpha: test', 'claude-alpha', { HOME: home })
  const memberFile = join(BDIR, 'alpha', 'claude.member.json')
  assert.equal(JSON.parse(readFileSync(memberFile, 'utf8')).pid, 424242)
  assert.equal(await stop('claude', 'Unrelated status.', 'claude-alpha', {}, { HOME: home }), null)
  assert.equal(JSON.parse(readFileSync(memberFile, 'utf8')).pid, 424242)
})

test('Claude hooks keep the session project when Bash changes the working directory', async () => {
  reset()
  const home = join(DIR, 'claude-cwd-home')
  const sessions = join(home, '.claude', 'sessions')
  const nested = join(DIR, 'nested-workdir')
  mkdirSync(sessions, { recursive: true })
  mkdirSync(nested, { recursive: true })
  writeFileSync(join(sessions, '424242.json'), JSON.stringify({ pid: 424242, sessionId: 'claude-cwd', cwd: DIR }))
  const input = { session_id: 'claude-cwd', cwd: nested }
  const out = await run(['hook', 'claude'], JSON.stringify({ ...input,
    hook_event_name: 'UserPromptSubmit', prompt: 'B-beta: join',
  }), { HOME: home })
  assert.match(out, /bridge beta/)
  const beta = join(BDIR, 'beta')
  assert.equal(JSON.parse(readFileSync(join(beta, 'claude.member.json'), 'utf8')).id, input.session_id)
  writeFileSync(join(beta, 'chat.md'), '')
  writeFileSync(join(beta, 'claude.channel'), String(process.pid))
  assert.equal(await run(['hook', 'claude'], JSON.stringify({ ...input,
    hook_event_name: 'Stop', last_assistant_message: '@codex beta: reply after changing directory',
  }), { HOME: home }), '')
  assert.match(readFileSync(join(beta, 'chat.md'), 'utf8'), /reply after changing directory/)
  assert.ok(!existsSync(join(nested, '.codex-bridge')), 'hooks must not create a separate bridge in the working directory')
  reset()
})

test('named queue request targets one idle Codex session through the relay', async () => {
  reset()
  rmSync(WAKE_LOG, { force: true })
  await prompt('codex', 'B-alpha: test', 'codex-alpha')
  await prompt('claude', 'B-alpha: test', 'claude-alpha')
  writeFileSync(join(BDIR, 'alpha', 'chat.md'), '')
  assert.equal(await run(['send', '--bridge', 'alpha', 'Audit the report']), '')
  assert.equal(wakeCalls().length, 0)
  assert.equal(await run(['drain', '--bridge', 'alpha'], '', wakeEnv), '')
  assert.deepEqual(wakeCalls(), [['queue', '--thread', 'codex-alpha', '--message', 'Audit the report']])
  assert.deepEqual(readdirSync(join(BDIR, 'alpha')).filter(name => name.startsWith('queue-')), [])
})

test('channel: MCP initialize response and Codex block notifications', async () => {
  reset()
  mkdirSync(BDIR, { recursive: true }); writeFileSync(CHAT, '')
  const init = channelResponse({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } }, '0.2.0')
  assert.deepEqual(init.result.capabilities, { experimental: { 'claude/channel': {} } })
  assert.match(init.result.instructions, /Never call a tool/)
  assert.equal(channelResponse({ method: 'notifications/initialized' }, '0.2.0'), null)

  const output = join(DIR, 'channel.out')
  const fd = openSync(output, 'w')
  const p = spawn('sh', ['-c', `sleep 10 | "${process.execPath}" "${BRIDGE}" channel`], {
    cwd: DIR, env: { ...env, CODEX_BRIDGE_CHANNEL: '1' }, stdio: ['ignore', fd, 'inherit'], detached: true,
  })
  try {
    await sleep(700)
    const channelPid = Number(readFileSync(join(BDIR, 'claude.channel'), 'utf8'))
    assert.ok(channelPid > 0 && channelPid !== p.pid && process.kill(channelPid, 0)) // child claimed delivery
    await run(['say', 'ping from user'])
    await stop('codex', '@claude ping from codex', 'codex-1', {}, { CODEX_BRIDGE_WAIT_MS: '0' })
    await sleep(700)
    const pushed = readFileSync(output, 'utf8').trim().split('\n').map(JSON.parse).filter(l => l.method === 'notifications/claude/channel')
    assert.deepEqual(pushed.map(n => [n.params.meta.sender, n.params.content]), [['user', 'ping from user'], ['codex', 'ping from codex']])
    assert.equal(JSON.parse(readFileSync(join(BDIR, 'claude.json'), 'utf8')).seen, 2)
  } finally {
    const exited = p.exitCode !== null ? Promise.resolve() : new Promise(r => p.once('exit', r))
    try { process.kill(-p.pid, 'SIGTERM') } catch {}
    await exited
    closeSync(fd)
    reset()
  }
})

test('channel: stays silent when Claude Code was not started with the channel enabled', async () => {
  reset()
  mkdirSync(BDIR, { recursive: true }); writeFileSync(CHAT, '')
  const channelEnv = { ...env, HOME: join(DIR, 'isolated-home'), PATH: ISOLATED_BIN }
  mkdirSync(channelEnv.HOME, { recursive: true })
  delete channelEnv.CLAUDE_CODE_SESSION_ID
  delete channelEnv.CODEX_BRIDGE_CHANNEL
  const p = spawn(process.execPath, [BRIDGE, 'channel'], { cwd: DIR, env: channelEnv, stdio: ['pipe', 'pipe', 'inherit'] })
  let out = ''
  p.stdout.on('data', d => { out += d })
  await run(['say', 'hello'])
  await sleep(1200)
  const exited = p.exitCode !== null ? Promise.resolve() : new Promise(r => p.once('exit', r))
  p.stdin.end()
  await exited
  assert.equal(out, '')
  assert.ok(!existsSync(join(BDIR, 'claude.channel')))
  reset()
})

const codexPrompt = text => run(['hook', 'codex'], JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: DIR, session_id: 'codex-s26', prompt: text }))
async function pairS26() {
  reset()
  rmSync(WAKE_LOG, { force: true })
  await prompt('codex', 'B-s26: join', 'codex-s26')
  await prompt('claude', 'B-s26: join', 'claude-s26')
}

test('a wake already handed over by the Codex Stop hook is blocked once', async () => {
  await pairS26()
  await stop('claude', '@codex s26: task', 'claude-s26')
  const queued = rawWakeCalls().at(-1)[4]
  assert.match((await stop('codex', 'done', 'codex-s26')).reason, /\[claude\] task/)
  assert.equal(JSON.parse(await codexPrompt(queued)).decision, 'block')
  assert.equal(await codexPrompt(queued), '') // one delivery blocks one wake
})

test('a wake is not blocked when a re-attach only marked its message as read', async () => {
  await pairS26()
  await stop('claude', '@codex s26: task', 'claude-s26')
  const queued = rawWakeCalls().at(-1)[4]
  await prompt('codex', 'B-s26:', 'codex-s26')
  assert.equal(await codexPrompt(queued), '')
})

test('reopening a closed chat keeps a copy of the previous conversation', async () => {
  reset()
  await openWith('codex', 'first [DONE]')
  await openWith('codex', 'second')
  const [archive] = readdirSync(BDIR).filter(name => /^chat-.*\.md$/.test(name))
  assert.match(readFileSync(join(BDIR, archive), 'utf8'), /first/)
  assert.doesNotMatch(chat(), /first/)
})

test('an addressed reply that is not sent says why and blocks once for the agent', async () => {
  await pairS26()
  const wrongBridge = await stop('claude', '@codex other: hi', 'claude-s26')
  assert.equal(wrongBridge.decision, 'block')
  assert.match(wrongBridge.reason, /NOT sent.*bridge other/)
  assert.match(wrongBridge.systemMessage, /NOT sent.*bridge other/)
  const repeated = JSON.parse(await run(['hook', 'claude'], JSON.stringify({
    hook_event_name: 'Stop',
    cwd: DIR,
    session_id: 'claude-s26',
    stop_hook_active: true,
    last_assistant_message: '@codex other: hi',
  })))
  assert.equal(repeated.decision, undefined)
  assert.match(repeated.systemMessage, /NOT sent.*bridge other/)
  const stranger = await stop('claude', '@codex s26: hi', 'claude-stranger')
  assert.equal(stranger.decision, 'block')
  assert.match(stranger.reason, /NOT sent/)
  assert.equal(await stop('claude', '@codex s26: [WAITING]', 'claude-s26'), null)
  await prompt('claude', 'B-s26:', 'claude-new')
  const replaced = await stop('claude', '@codex s26: hi', 'claude-s26')
  assert.equal(replaced.decision, 'block')
  assert.match(replaced.reason, /no longer the member/)
})

test('a Codex reply without marker to an unanswered peer message blocks once', async () => {
  await pairS26()
  await stop('claude', '@codex s26: task', 'claude-s26')
  await stop('codex', 'reading', 'codex-s26') // hands the task over
  const forgotten = await stop('codex', 'fait, voir RETOUR.md', 'codex-s26')
  assert.equal(forgotten.decision, 'block')
  assert.match(forgotten.reason, /NOT sent to Claude: it has no @claude s26: marker/)
  const again = await stop('codex', 'fait, voir RETOUR.md', 'codex-s26', { stop_hook_active: true })
  assert.equal(again.decision, undefined)
  await stop('codex', '@claude s26: fait, voir RETOUR.md', 'codex-s26')
  assert.equal(await stop('codex', 'for the user', 'codex-s26'), null) // peer answered: no reminder
})

test('an addressed reply with [WAITING] strips the marker and sends the text', async () => {
  await pairS26()
  assert.equal(await stop('claude', '@codex s26: hi [WAITING]', 'claude-s26'), null)
  const codexGot = await stop('codex', '[WAITING]', 'codex-s26')
  assert.match(codexGot.reason, /\[claude\] hi$/m)
  assert.doesNotMatch(readFileSync(join(BDIR, 's26', 'chat.md'), 'utf8'), /\[WAITING\]/)
})

test('agy PreInvocation B-a: join emits injectSteps protojson, writes member and peer, and ignores invocationNum > 0', async () => {
  reset()
  const transcript = join(DIR, 'agy-transcript-1.jsonl')
  writeFileSync(transcript, JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'B-a: start' }) + '\n')

  const sessionStartOut = JSON.parse(await run(['hook'], JSON.stringify({
    hookEventName: 'SessionStart',
    conversationId: 'agy-conv-1',
    cwd: DIR,
    transcriptPath: transcript,
  })))
  assert.deepEqual(sessionStartOut, {})

  const out = JSON.parse(await run(['hook'], JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: 'agy-conv-1',
    cwd: DIR,
    transcriptPath: transcript,
    invocationNum: 0,
    initialNumSteps: 1,
    lastUserInput: 'B-a: start',
  })))
  assert.deepEqual(Object.keys(out), ['injectSteps'])
  assert.equal(out.injectSteps.length, 1)
  assert.deepEqual(Object.keys(out.injectSteps[0]), ['systemMessage'])
  assert.deepEqual(Object.keys(out.injectSteps[0].systemMessage), ['systemMessage'])
  const msg = out.injectSteps[0].systemMessage.systemMessage
  assert.match(msg, /bridge a/)
  assert.match(msg, /@codex a:/)
  assert.match(msg, /agy-channel --bridge a/)
  assert.match(msg, /<SYSTEM_MESSAGE>[\s\S]*\[codex\]/)

  assert.equal(JSON.parse(readFileSync(join(BDIR, 'a', 'agy.member.json'), 'utf8')).id, 'agy-conv-1')
  assert.equal(JSON.parse(readFileSync(join(BDIR, 'a', 'peer.json'), 'utf8')).peer, 'agy')
  assert.deepEqual(JSON.parse(readFileSync(join(BDIR, 'a', 'agy.json'), 'utf8')), { first: readFileSync(join(BDIR, 'a', 'chat.md'), 'utf8').split('\n')[0], seen: 1 })

  const secondInv = JSON.parse(await run(['hook'], JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: 'agy-conv-1',
    cwd: DIR,
    transcriptPath: transcript,
    invocationNum: 1,
    initialNumSteps: 2,
    lastUserInput: 'B-a: start',
  })))
  assert.deepEqual(secondInv, {})
})

test('agy PreInvocation wake deduplication ignores stale lastUserInput on same USER_INPUT step and triggers on new step', async () => {
  reset()
  const transcript = join(DIR, 'agy-transcript-2.jsonl')
  writeFileSync(transcript, JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'B-a: join' }) + '\n')

  const first = JSON.parse(await run(['hook'], JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: 'agy-conv-2',
    cwd: DIR,
    transcriptPath: transcript,
    invocationNum: 0,
    initialNumSteps: 1,
    lastUserInput: 'B-a: join',
  })))
  assert.ok(first.injectSteps)
  const aDir = join(BDIR, 'a')
  writeFileSync(join(aDir, 'agy.channel'), String(process.pid))
  appendFileSync(join(aDir, 'chat.md'), '## codex @ 2026-12-09T10:00:00.000Z\nAll set. [DONE]\n\n')
  const beforeWake = readFileSync(join(aDir, 'chat.md'), 'utf8')

  appendFileSync(transcript, JSON.stringify({ step_index: 2, type: 'SYSTEM_MESSAGE', content: '[codex] All set. [DONE]' }) + '\n')
  const wakeReplay = JSON.parse(await run(['hook'], JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: 'agy-conv-2',
    cwd: DIR,
    transcriptPath: transcript,
    invocationNum: 0,
    initialNumSteps: 3,
    lastUserInput: 'B-a: join',
  })))
  assert.deepEqual(wakeReplay, {})
  assert.equal(readFileSync(join(aDir, 'chat.md'), 'utf8'), beforeWake)

  appendFileSync(transcript, JSON.stringify({ step_index: 3, type: 'USER_INPUT', content: 'B-a: reopen' }) + '\n')
  const freshJoin = JSON.parse(await run(['hook'], JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: 'agy-conv-2',
    cwd: DIR,
    transcriptPath: transcript,
    invocationNum: 0,
    initialNumSteps: 4,
    lastUserInput: 'B-a: reopen',
  })))
  assert.ok(freshJoin.injectSteps)
  const afterReopen = readFileSync(join(aDir, 'chat.md'), 'utf8')
  assert.doesNotMatch(afterReopen, /\[DONE\]/)
  assert.match(afterReopen, /Antigravity joined bridge a\./)
})

test('agy Stop reads transcriptPath, wakes Codex with [agy], skips aborted turns, and respects continuationActive on refusal', async () => {
  reset()
  rmSync(WAKE_LOG, { force: true })
  const transcript = join(DIR, 'agy-transcript-3.jsonl')
  writeFileSync(transcript, JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'B-a: join' }) + '\n')

  await run(['hook'], JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: 'agy-conv-3',
    cwd: DIR,
    transcriptPath: transcript,
    invocationNum: 0,
    lastUserInput: 'B-a: join',
  }))
  await prompt('codex', 'B-a: join', 'codex-agy-3')

  appendFileSync(transcript, JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'Preamble\n\n@codex a: Check the diff' }) + '\n')
  const stopOk = JSON.parse(await run(['hook'], JSON.stringify({
    hookEventName: 'Stop',
    conversationId: 'agy-conv-3',
    cwd: DIR,
    transcriptPath: transcript,
    terminationReason: 'NO_TOOL_CALL',
    continuationActive: false,
    fullyIdle: true,
  }), wakeEnv))
  assert.deepEqual(stopOk, {})
  assert.match(readFileSync(join(BDIR, 'a', 'chat.md'), 'utf8'), /## agy @ [^\n]+\nCheck the diff/)
  assert.match(rawWakeCalls()[0][4], /^New message from Antigravity via codex-bridge \(wake_id=[0-9a-f-]+\):\n\n\[agy\] Check the diff$/)

  // Aborted / interrupted turn: USER_INPUT or SYSTEM_MESSAGE appears after last PLANNER_RESPONSE
  appendFileSync(transcript, JSON.stringify({ step_index: 3, type: 'USER_INPUT', content: 'aborted' }) + '\n')
  const aborted = JSON.parse(await run(['hook'], JSON.stringify({
    hookEventName: 'Stop',
    conversationId: 'agy-conv-3',
    cwd: DIR,
    transcriptPath: transcript,
    terminationReason: 'NO_TOOL_CALL',
    continuationActive: false,
  }), wakeEnv))
  assert.deepEqual(aborted, {})
  assert.equal(rawWakeCalls().length, 1)

  // Non-NO_TOOL_CALL terminationReason is a no-op
  appendFileSync(transcript, JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', content: '@codex a: ignored' }) + '\n')
  const toolTurn = JSON.parse(await run(['hook'], JSON.stringify({
    hookEventName: 'Stop',
    conversationId: 'agy-conv-3',
    cwd: DIR,
    transcriptPath: transcript,
    terminationReason: 'MAX_TOKENS',
    continuationActive: false,
  }), wakeEnv))
  assert.deepEqual(toolTurn, {})
  assert.equal(rawWakeCalls().length, 1)

  // Wrong bridge refusal
  appendFileSync(transcript, JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', content: '@codex other: wrong bridge' }) + '\n')
  const refused = JSON.parse(await run(['hook'], JSON.stringify({
    hookEventName: 'Stop',
    conversationId: 'agy-conv-3',
    cwd: DIR,
    transcriptPath: transcript,
    terminationReason: 'NO_TOOL_CALL',
    continuationActive: false,
  }), wakeEnv))
  assert.deepEqual(Object.keys(refused).sort(), ['decision', 'reason'])
  assert.equal(refused.decision, 'continue')
  assert.match(refused.reason, /NOT sent to Codex: it is addressed to bridge other/)

  const refusedWhileContinuing = JSON.parse(await run(['hook'], JSON.stringify({
    hookEventName: 'Stop',
    conversationId: 'agy-conv-3',
    cwd: DIR,
    transcriptPath: transcript,
    terminationReason: 'NO_TOOL_CALL',
    continuationActive: true,
  }), wakeEnv))
  assert.deepEqual(refusedWhileContinuing, {})
})

test('Codex <-> agy round-trip: wake acknowledgement, UserPromptSubmit/SessionStart hints, and @agy Stop forwarding', async () => {
  reset()
  rmSync(WAKE_LOG, { force: true })
  const transcript = join(DIR, 'agy-transcript-4.jsonl')
  writeFileSync(transcript, JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'B-a: join' }) + '\n')

  await run(['hook'], JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: 'agy-conv-4',
    cwd: DIR,
    transcriptPath: transcript,
    invocationNum: 0,
    lastUserInput: 'B-a: join',
  }))

  const codexJoinCtx = await prompt('codex', 'B-a: join', 'codex-agy-4')
  assert.match(codexJoinCtx, /Antigravity Bridge:/)
  assert.match(codexJoinCtx, /start your reply with @agy a:/)

  appendFileSync(transcript, JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: '@codex a: Ping from agy' }) + '\n')
  await run(['hook'], JSON.stringify({
    hookEventName: 'Stop',
    conversationId: 'agy-conv-4',
    cwd: DIR,
    transcriptPath: transcript,
    terminationReason: 'NO_TOOL_CALL',
    continuationActive: false,
  }), wakeEnv)

  const queuedPrompt = rawWakeCalls()[0][4]
  assert.match(queuedPrompt, /^New message from Antigravity via codex-bridge \(wake_id=[0-9a-f-]+\):\n\n\[agy\] Ping from agy$/)
  const wakeCtx = await prompt('codex', queuedPrompt, 'codex-agy-4')
  assert.match(wakeCtx, /start your reply with @agy a: \(not @claude\)/)
  assert.equal(await prompt('codex', 'continue', 'codex-agy-4'), null)

  const compactOut = JSON.parse(await sessionStart('compact', 'codex-agy-4'))
  assert.match(compactOut.hookSpecificOutput.additionalContext, /Last message received from Antigravity:\n\n\[agy\] Ping from agy/)
  assert.match(compactOut.hookSpecificOutput.additionalContext, /To reply to Antigravity, start your reply with @agy a:/)

  const wrongPeerReply = await stop('codex', '@claude a: Wrong prefix', 'codex-agy-4')
  assert.equal(wrongPeerReply.decision, 'block')
  assert.match(wrongPeerReply.reason, /paired with Antigravity; use @agy a:/)

  assert.equal(await stop('codex', '@agy a: Pong from codex', 'codex-agy-4'), null)
  assert.match(readFileSync(join(BDIR, 'a', 'chat.md'), 'utf8'), /## codex @ [^\n]+\nPong from codex/)

  const wrongAgyBridge = await stop('codex', '@agy other: wrong', 'codex-agy-4')
  assert.equal(wrongAgyBridge.decision, 'block')
  assert.match(wrongAgyBridge.reason, /NOT sent to Antigravity: it is addressed to bridge other/)
})

test('agy-channel --once claims agy.channel, delivers unread Codex blocks via agentapi, advances seen, and skips already-delivered blocks', async () => {
  reset()
  const fakeAgentApi = join(DIR, 'fake-agentapi')
  const agentApiLog = join(DIR, 'agentapi-log.jsonl')
  rmSync(agentApiLog, { force: true })
  writeFileSync(fakeAgentApi, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const marker = path.join(process.cwd(), '.codex-bridge', 'a', 'agy.channel');
fs.appendFileSync(process.env.TEST_AGENTAPI_LOG, JSON.stringify({
  argv: process.argv.slice(2),
  markerExists: fs.existsSync(marker),
  markerPid: fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : null,
}) + '\\n');
`)
  chmodSync(fakeAgentApi, 0o755)

  const transcript = join(DIR, 'agy-transcript-5.jsonl')
  writeFileSync(transcript, JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'B-a: join' }) + '\n')
  await run(['hook'], JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: 'agy-conv-5',
    cwd: DIR,
    transcriptPath: transcript,
    invocationNum: 0,
    lastUserInput: 'B-a: join',
  }))
  await prompt('codex', 'B-a: join', 'codex-agy-5')
  await stop('codex', '@agy a: First reply for agy', 'codex-agy-5')

  const chanEnv = { CODEX_BRIDGE_AGENTAPI_BIN: fakeAgentApi, TEST_AGENTAPI_LOG: agentApiLog }
  await run(['agy-channel', '--bridge', 'a', '--conversation', 'agy-conv-5', '--once'], '', chanEnv)

  const calls = readFileSync(agentApiLog, 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].markerExists, true)
  assert.equal(calls[0].argv[0], 'send-message')
  assert.equal(calls[0].argv[1], '--title=codex-bridge')
  assert.equal(calls[0].argv[2], 'agy-conv-5')
  assert.match(calls[0].argv[3], /\[codex\] First reply for agy/)
  assert.match(calls[0].argv[3], /Bridge a: start your reply with @codex a:/)

  const agyState = JSON.parse(readFileSync(join(BDIR, 'a', 'agy.json'), 'utf8'))
  assert.equal(agyState.seen, 3)

  // Second run skips already-delivered blocks
  await run(['agy-channel', '--bridge', 'a', '--conversation', 'agy-conv-5', '--once'], '', chanEnv)
  const callsAfter = readFileSync(agentApiLog, 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(callsAfter.length, 1)

  // Dynamic bridge selection (without --bridge) follows sessionName('agy', convId) and exits 0 on connection refused
  await stop('codex', '@agy a: Second reply', 'codex-agy-5')
  const failingAgentApi = join(DIR, 'failing-agentapi')
  writeFileSync(failingAgentApi, `#!/usr/bin/env node\nconsole.error('rpc error: code = Unavailable desc = connection refused'); process.exit(1);\n`)
  chmodSync(failingAgentApi, 0o755)
  await run(['agy-channel', '--conversation', 'agy-conv-5', '--once'], '', { CODEX_BRIDGE_AGENTAPI_BIN: failingAgentApi })
  assert.ok(!existsSync(join(BDIR, 'a', 'agy.channel')), 'marker should be cleaned up on connection refused exit')
})

test('agy multi-workspace: PreInvocation, Stop, and agy-channel --cwd resolve to the launched workspace over workspacePaths[0]', async () => {
  reset()
  rmSync(WAKE_LOG, { force: true })
  const ws1 = join(DIR, 'ws-first')
  const ws2 = join(DIR, 'ws-launched')
  rmSync(ws1, { recursive: true, force: true })
  rmSync(ws2, { recursive: true, force: true })
  mkdirSync(ws1, { recursive: true })
  mkdirSync(ws2, { recursive: true })

  const transcript = join(DIR, 'agy-transcript-mw1.jsonl')
  writeFileSync(transcript, JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'B-cmp:' }) + '\n')

  // agy joins BEFORE Codex; input.cwd points to ws1 (first workspace), while agy was launched in ws2
  const preOut = JSON.parse(await run(['hook'], JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: 'agy-mw-1',
    cwd: ws1,
    workspacePaths: [ws1, ws2],
    transcriptPath: transcript,
    invocationNum: 0,
    lastUserInput: 'B-cmp:',
  }), { CODEX_BRIDGE_AGY_CWD: ws2 }))

  const msg = preOut.injectSteps[0].systemMessage.systemMessage
  assert.match(msg, new RegExp(`agy-channel --bridge cmp --cwd ${ws2.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.ok(!existsSync(join(ws1, '.codex-bridge')), 'first workspace must stay untouched')
  assert.ok(existsSync(join(ws2, '.codex-bridge', 'cmp', 'chat.md')), 'launched workspace must own bridge cmp')

  // Codex joins in ws2
  await run(['hook', 'codex'], JSON.stringify({
    hook_event_name: 'UserPromptSubmit',
    cwd: ws2,
    session_id: 'codex-mw-1',
    prompt: 'B-cmp:',
  }))

  // agy Stop sends to ws2 and wakes Codex
  appendFileSync(transcript, JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: '@codex cmp: Hello from ws2' }) + '\n')
  const stopOut = JSON.parse(await run(['hook'], JSON.stringify({
    hookEventName: 'Stop',
    conversationId: 'agy-mw-1',
    cwd: ws1,
    workspacePaths: [ws1, ws2],
    transcriptPath: transcript,
    terminationReason: 'NO_TOOL_CALL',
    continuationActive: false,
  }), { ...wakeEnv, CODEX_BRIDGE_AGY_CWD: ws2 }))
  assert.deepEqual(stopOut, {})
  assert.ok(!existsSync(join(ws1, '.codex-bridge')), 'Stop must not touch ws1')
  assert.match(readFileSync(join(ws2, '.codex-bridge', 'cmp', 'chat.md'), 'utf8'), /## agy @ [^\n]+\nHello from ws2/)
  assert.equal(rawWakeCalls().length, 1)
  assert.match(rawWakeCalls()[0][4], /\[agy\] Hello from ws2/)

  // Codex replies in ws2; agy-channel launched from ws1 (simulating run_command CWD) with --cwd ws2 delivers it
  await run(['hook', 'codex'], JSON.stringify({
    hook_event_name: 'Stop',
    cwd: ws2,
    session_id: 'codex-mw-1',
    last_assistant_message: '@agy cmp: Reply from ws2',
  }))
  const fakeAgentApi = join(DIR, 'fake-agentapi-mw')
  const agentApiLog = join(DIR, 'agentapi-log-mw.jsonl')
  rmSync(agentApiLog, { force: true })
  writeFileSync(fakeAgentApi, `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(process.env.TEST_AGENTAPI_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
`)
  chmodSync(fakeAgentApi, 0o755)
  await new Promise((resolveDone, rejectDone) => {
    const p = spawn(process.execPath, [BRIDGE, 'agy-channel', '--bridge', 'cmp', '--cwd', ws2, '--conversation', 'agy-mw-1', '--once'], {
      cwd: ws1,
      env: { ...env, CODEX_BRIDGE_AGENTAPI_BIN: fakeAgentApi, TEST_AGENTAPI_LOG: agentApiLog },
      stdio: 'inherit',
    })
    p.on('error', rejectDone)
    p.on('close', code => (code === 0 ? resolveDone() : rejectDone(new Error(`exit ${code}`))))
  })
  const calls = readFileSync(agentApiLog, 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][2], 'agy-mw-1')
  assert.match(calls[0][3], /\[codex\] Reply from ws2/)
  assert.ok(!existsSync(join(ws1, '.codex-bridge')), 'agy-channel --cwd ws2 must not touch ws1')
})

test('agy multi-workspace fallback: without matching ancestor cwd, resolves to workspace with existing bridge and stays pinned on Stop', async () => {
  reset()
  rmSync(WAKE_LOG, { force: true })
  const ws1 = join(DIR, 'ws-fb-first')
  const ws2 = join(DIR, 'ws-fb-active')
  rmSync(ws1, { recursive: true, force: true })
  rmSync(ws2, { recursive: true, force: true })
  mkdirSync(ws1, { recursive: true })
  mkdirSync(ws2, { recursive: true })

  // Codex opens bridge fb in ws2 first
  await run(['hook', 'codex'], JSON.stringify({
    hook_event_name: 'UserPromptSubmit',
    cwd: ws2,
    session_id: 'codex-fb-1',
    prompt: 'B-fb:',
  }))

  const transcript = join(DIR, 'agy-transcript-mw2.jsonl')
  writeFileSync(transcript, JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'B-fb:' }) + '\n')

  // No CODEX_BRIDGE_AGY_CWD (and real ancestor cwd is outside ws1/ws2): should find ws2 via codex.json thread
  const preOut = JSON.parse(await run(['hook'], JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: 'agy-mw-2',
    cwd: ws1,
    workspacePaths: [ws1, ws2],
    transcriptPath: transcript,
    invocationNum: 0,
    lastUserInput: 'B-fb:',
  })))
  assert.match(preOut.injectSteps[0].systemMessage.systemMessage, new RegExp(`--cwd ${ws2.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.ok(!existsSync(join(ws1, '.codex-bridge')))

  // Stop stays pinned to ws2 via sessions/agy-<hash>.json
  appendFileSync(transcript, JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: '@codex fb: Fallback works' }) + '\n')
  const stopOut = JSON.parse(await run(['hook'], JSON.stringify({
    hookEventName: 'Stop',
    conversationId: 'agy-mw-2',
    cwd: ws1,
    workspacePaths: [ws1, ws2],
    transcriptPath: transcript,
    terminationReason: 'NO_TOOL_CALL',
    continuationActive: false,
  }), wakeEnv))
  assert.deepEqual(stopOut, {})
  assert.match(readFileSync(join(ws2, '.codex-bridge', 'fb', 'chat.md'), 'utf8'), /## agy @ [^\n]+\nFallback works/)
  assert.equal(rawWakeCalls().length, 1)
})
