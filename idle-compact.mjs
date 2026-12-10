/** Decide whether the latest useful Claude transcript entry is ready for idle compaction. */
export function idleCompactDecision(entries, now, settings = {}, treatedUuid = null) {
  const idleMin = Number(settings.idleMin ?? 55)
  const threshold = Number(settings.tokens ?? 100_000)
  if (threshold === 0) return { action: 'skip', reason: 'disabled' }
  // Claude writes system and attachment entries after an ended turn; only user and assistant entries mark the turn state.
  const latest = [...entries].reverse().find(entry => entry?.timestamp && (entry.type === 'user' || entry.type === 'assistant'))
  if (!latest || latest.type !== 'assistant' || latest.message?.stop_reason !== 'end_turn')
    return { action: 'skip', reason: 'turn_incomplete' }
  if (latest.uuid === treatedUuid) return { action: 'skip', reason: 'already_treated' }
  const idleMinutes = (now - Date.parse(latest.timestamp)) / 60_000
  if (idleMinutes < idleMin) return { action: 'skip', reason: 'too_recent' }
  if (idleMinutes >= 60) return { action: 'skip', reason: 'cache_cold' }
  const usage = latest.message?.usage ?? {}
  const tokens = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)
  if (tokens < threshold) return { action: 'skip', reason: 'below_threshold', uuid: latest.uuid, tokens, idleMinutes }
  return { action: 'send', uuid: latest.uuid, tokens, idleMinutes }
}

export function findClaudePane(listPanes, parentPid) {
  for (const line of String(listPanes).split(/\r?\n/)) {
    const [pane, pid] = line.trim().split(/\s+/)
    if (pane && Number(pid) === Number(parentPid)) return pane
  }
}
