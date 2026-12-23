#!/usr/bin/env node
// Per-adjacent-transition raw data table (NO skipping replay steps).
// For each step: content block types, rea/txt/args/result byte counts,
// inputTokens, cacheReadTokens, outputTokens, delta(input+cacheRead),
// next-step-is-chain-replay flag. Readministra per infraredsqy's request.
import { readFileSync } from 'node:fs'

const file = process.argv[2]
const lines = readFileSync(file, 'utf8').split('\n').filter(l => l.trim())
const events = lines.map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)

const steps = new Map()
const order = []
for (const ev of events) {
  const d = ev.data
  if (!d || d.turn === undefined || d.step === undefined) continue
  const key = `${d.turn}:${d.step}`
  if (!steps.has(key)) { steps.set(key, { blocks: [], rea: 0, txt: 0, args: 0, result: 0, usage: null, replay: false, replayBlocks: null, prefixDigest: null }); order.push(key) }
  const s = steps.get(key)
  if (ev.type === 'assistant/message') {
    const m = d.message
    s.blocks = (m.content ?? []).map(b => b.type)
    for (const b of m.content ?? []) {
      if (b.type === 'reasoning') s.rea += (b.text ?? '').length
      if (b.type === 'text') s.txt += (b.text ?? '').length
    }
    const rs = m.source?.replayState
    s.replay = rs !== undefined && rs !== null
    if (rs) { s.replayBlocks = (rs.blocks ?? []).map(b => b.type).join('|'); s.prefixDigest = (rs.response?.prefixDigest ?? '').slice(0, 8) }
    if (d.usage) s.usage = d.usage
    s.usage ??= m.usage ?? null
  } else if (ev.type === 'tool/call') {
    s.args += (d.arguments ?? '').length + (d.name ?? '').length
    if (!s.blocks.includes('tool-call')) s.blocks.push('tool-call(from tool/call event)')
  } else if (ev.type === 'tool/result') {
    s.result += JSON.stringify(d.message?.content ?? []).length
  }
}

// classify: which non-tool_use block kinds ride beside tool_use in history
const cls = (s) => {
  const hasTool = s.blocks.some(b => b.startsWith('tool-call'))
  const hasR = s.rea > 0
  const hasT = s.txt > 0
  if (!hasTool) return hasR && hasT ? 'RT(no-tool)' : hasR ? 'R(no-tool)' : hasT ? 'T(no-tool)' : 'empty'
  return (hasR ? 'R' : '-') + (hasT ? 'T' : '-') + '+tool'
}

const rows = order.map(k => {
  const s = steps.get(k)
  const pin = s.usage?.inputTokens ?? null
  const cre = s.usage?.cacheReadTokens ?? null
  const out = s.usage?.outputTokens ?? null
  return { k, cls: cls(s), blocks: s.blocks.join(','), rea: s.rea, txt: s.txt, args: s.args, result: s.result, pin, cre, out, replay: s.replay, replayBlocks: s.replayBlocks, prefix: s.prefixDigest }
})

console.log('step | class | blocks | rea_B | txt_B | args_B | result_B | inputTok | cacheRead | outputTok | d(input+cache) | nextIsChainReplay')
let prev = null
for (let i = 0; i < rows.length; i++) {
  const r = rows[i]
  const dIn = (prev && prev.pin != null && r.pin != null) ? (r.pin + (r.cre ?? 0)) - (prev.pin + (prev.cre ?? 0)) : null
  const nextIsReplay = i + 1 < rows.length ? rows[i + 1].replay : null
  console.log(`${r.k} | ${r.cls} | ${r.blocks} | ${r.rea} | ${r.txt} | ${r.args} | ${r.result} | ${r.pin} | ${r.cre} | ${r.out} | ${dIn} | ${nextIsReplay}`)
  prev = r
}
