#!/usr/bin/env node
// Adjacent-step tool-call identity: same callId (true chain replay) vs same
// args different id (id-rewrite resend) vs different args (new call).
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
  if (!steps.has(key)) { steps.set(key, { calls: [], replay: false, hasR: false, hasT: false }); order.push(key) }
  const s = steps.get(key)
  if (ev.type === 'assistant/message') {
    const m = d.message
    for (const b of m.content ?? []) {
      if (b.type === 'reasoning') s.hasR = true
      if (b.type === 'text') s.hasT = true
      if (b.type === 'tool-call') s.calls.push({ id: b.id, name: b.name, args: b.arguments })
    }
    s.replay = m.source?.replayState !== undefined
    // tool/call events may carry the canonical call record
  } else if (ev.type === 'tool/call') {
    s.calls.push({ id: d.callId, name: d.name, args: d.arguments })
  }
}

console.log('step | R/T | replay | calls (id@8, name, argsHash@12)')
for (let i = 0; i < order.length; i++) {
  const k = order[i]
  const s = steps.get(k)
  const rt = (s.hasR ? 'R' : '-') + (s.hasT ? 'T' : '-')
  const desc = s.calls.map(c => `${(c.id ?? '?').slice(-8)} ${c.name} ${c.args ?? ''}`.slice(0, 90)).join(' || ')
  // compare with previous step
  let rel = ''
  if (i > 0) {
    const p = steps.get(order[i - 1])
    for (const c of s.calls) {
      const sameId = p.calls.some(x => x.id === c.id)
      const sameArgs = p.calls.some(x => x.name === c.name && x.args === c.args)
      rel += sameId ? '[same-id]' : sameArgs ? '[SAME-ARGS-NEW-ID]' : '[new-call]'
    }
  }
  console.log(`${k} | ${rt} | ${s.replay} | ${desc} ${rel}`)
}
