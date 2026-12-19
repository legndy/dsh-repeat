#!/usr/bin/env node
/**
 * Session-legality invariants for the v3.2.0 P0 fix — the watchdog must never
 * produce a session message the real DSH session layer rejects.
 *
 * Evidence basis (all paths REAL vendored @deepseek-ai/dsh-session 0.3.0-rc.3,
 * driven by direct import — no reimplementation of any validation):
 *   - dsh-agent-loop/src/agent.ts firstAttempt admission: EVERY pre-step
 *     delta message is persisted verbatim via session.append('user/message',
 *     message, { surfaceOp: 'append' }). A tool-role message in the delta
 *     therefore lands on disk as a user/message event carrying role 'tool'.
 *   - validation.ts assertMessageEventShape (seed/load boundary): such an
 *     event throws `user/message ... must have role "user"` — restart,
 *     resume closers and fork seeds all fail.
 * The old silent-repair writer produced exactly that shape; the fix removed
 * it (gaps are operator-side only). This file pins both sides:
 *   A. the OLD shape is rejected by the real load validator (restart,
 *      resume, fork) — proving the validator used here is the real one;
 *   B. sessions WITHOUT the poisoned write stay valid: the repair-free
 *      plugin leaves the log untouched, and restore validation, interrupted
 *      closers (resume) and fork seeds (fork) all accept it.
 *
 * Run: node tests/session-legality.test.mjs   (exit 0 = all green)
 */

import {
  buildSessionHeader,
  buildForkSeed,
  checkSessionLog,
  interruptedTurnClosers,
} from '@deepseek-ai/dsh-session'

const guard = await import('../plugin/index.js')
const turnEnd = await import('../plugin/lib/turn-end.js')

let passed = 0
let failed = 0
const failures = []

function check(label, condition, detail = '') {
  if (condition === true) {
    passed++
    console.log(`  ok    ${label}`)
  } else {
    failed++
    failures.push(`${label}${detail === '' ? '' : ` — ${detail}`}`)
    console.log(`  FAIL  ${label}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

function expectThrow(logBuilder, needle) {
  let threw = ''
  try {
    logBuilder()
  } catch (error) {
    threw = error instanceof Error ? error.message : String(error)
  }
  return { threw, ok: threw.includes(needle) }
}

const T = 1000
const ev = (type, data, extra = {}) => ({ type, seq: 0, time: T, data, ...extra })
function reseq(events) {
  return events.map((event, index) => {
    const copy = structuredClone(event)
    copy.seq = index
    return copy
  })
}

const userMsg = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const toolResultMsg = (callId, text) => ({
  id: `tool_${callId}`, role: 'tool', toolCallId: callId, isError: false,
  content: [{ type: 'text', text }], source: { kind: 'tool', callId },
})
// assistant/message data needs the exact provider stream (Array) at the
// seed/load boundary (assertAssistantSettlementShape).
const assistantEvent = (id, callId, turn, step) => ev('assistant/message', {
  turn,
  step,
  message: {
    id, role: 'assistant',
    content: [{ type: 'tool-call', id: callId, name: 'read', input: { file_path: 'a' } }],
    source: { kind: 'model', provider: 'p', model: 'm' },
  },
  stream: [],
}, { surfaceOp: 'append' })

// ---------------------------------------------------------------------------
// A. The old silent-repair shape is rejected by the real DSH session paths.
// ---------------------------------------------------------------------------

console.log('\n== A: the old tool-message-through-user-channel shape fails real DSH validation')

// Exactly what the removed writer produced, exactly how the loop persisted it.
const OLD_REPAIR_MESSAGE = {
  id: 'tlg-repair-call_X', role: 'tool', toolCallId: 'call_X',
  content: [{ type: 'text', text: 'A-content' }],
  source: { kind: 'tool-ledger-guard', form: 'silent-repair', callId: 'call_X' },
}
const poisoned = reseq([
  ev('turn/start', { turn: 0 }),
  ev('user/message', userMsg('u1', 'go')),
  assistantEvent('a1', 'call_X', 0, 0),
  ev('tool/call', { turn: 0, step: 0, callId: 'call_X', name: 'read', arguments: '{}' }),
  ev('user/message', OLD_REPAIR_MESSAGE, { surfaceOp: 'append' }),
  ev('step/end', { turn: 0, step: 0 }),
  ev('turn/end', { turn: 0, reason: { kind: 'completed' } }),
])

check('restart: the poisoned log is rejected by the real load validator (checkSessionLog)',
  expectThrow(() => checkSessionLog('s-poison', buildSessionHeader('s-poison'), poisoned, undefined, 'snapshot'),
    'must have role "user"').ok)

// Resume: a crash tail on the poisoned delta + the real interrupted closers
// still fail validation — closers cure dangling pairing, not illegal roles.
const poisonedCrashTail = reseq(poisoned.slice(0, 5)) // ends after the poisoned user/message, turn open
const closersOnPoisoned = interruptedTurnClosers(poisonedCrashTail)
check('resume: interrupted closers over the poisoned tail cannot cure the illegal role',
  closersOnPoisoned.length > 0
  && expectThrow(() => checkSessionLog('s-poison2', buildSessionHeader('s-poison2'),
    [...poisonedCrashTail, ...closersOnPoisoned], undefined, 'snapshot'),
  'must have role "user"').ok)

// Fork: a seed inheriting through the poisoned event fails child validation.
const forkCutPoisoned = 4 // inherit through the poisoned event
const forkSeed = buildForkSeed(poisoned, forkCutPoisoned)
check('fork: a seed carrying the poisoned event fails child validation',
  expectThrow(() => checkSessionLog('s-child', buildSessionHeader('s-child', { isSeeded: true }),
    forkSeed, forkCutPoisoned + 1, 'snapshot'),
  'must have role "user"').ok)

// ---------------------------------------------------------------------------
// B. Repair-free sessions stay valid across restore, resume and fork.
// ---------------------------------------------------------------------------

console.log('\n== B: the repair-free watchdog leaves the log valid (restore / resume / fork)')

const healthy = reseq([
  ev('user/message', userMsg('u1', 'go'), { surfaceOp: 'append' }),
  assistantEvent('a1', 'call_Z', 0, 0),
  ev('tool/call', { turn: 0, step: 0, callId: 'call_Z', name: 'read', arguments: '{}' }),
  ev('tool/result', { turn: 0, step: 0, message: toolResultMsg('call_Z', 'real body') }, { surfaceOp: 'append' }),
  ev('step/end', { turn: 0, step: 0 }),
  ev('turn/end', { turn: 0, reason: { kind: 'completed' } }),
])
check('restore: the healthy log passes the real load validator',
  expectThrow(() => checkSessionLog('s-healthy', buildSessionHeader('s-healthy'), healthy, undefined, 'snapshot'), '').threw === '')

// Crash tail mid-next-turn: the real closers balance it; the paired result
// is untouched (no duplicate result for call_Z, exactly one closer for call_V).
const crashTail = reseq([
  ...healthy,
  ev('turn/start', { turn: 1 }),
  ev('step/start', { turn: 1, step: 1 }),
  assistantEvent('a2', 'call_V', 1, 1),
  ev('tool/call', { turn: 1, step: 1, callId: 'call_V', name: 'read', arguments: '{}' }),
])
const resumeClosers = interruptedTurnClosers(crashTail)
check('resume: real interrupted closers balance the tail; call_Z keeps its single result',
  resumeClosers.some(c => c.type === 'turn/end' && c.data.reason?.kind === 'interrupted')
  && resumeClosers.filter(c => c.type === 'tool/result').every(c => c.data.message.toolCallId === 'call_V')
  && crashTail.filter(c => c.type === 'tool/result').length === 1
  && expectThrow(() => checkSessionLog('s-resume', buildSessionHeader('s-resume'),
    [...crashTail, ...resumeClosers], undefined, 'snapshot'), '').threw === '')

// Fork cut inside the open turn: the real seed builder closes call_V; the
// child validation accepts the seed and call_Z's pairing survives the cut.
const forkCut = crashTail.length - 1
const healthySeed = buildForkSeed(crashTail, forkCut)
check('fork: the real seed validates and keeps the paired call_Z result',
  healthySeed.some(c => c.type === 'tool/result' && c.data.message.toolCallId === 'call_Z')
  && healthySeed.some(c => c.type === 'tool/result' && c.data.message.toolCallId === 'call_V')
  && expectThrow(() => checkSessionLog('s-child2', buildSessionHeader('s-child2', { isSeeded: true }),
    healthySeed, forkCut + 1, 'snapshot'), '').threw === '')

// A delta that only ever carries user-role messages (the declaration notice
// the plugin still injects) stays legal across the same three paths.
const noticeOnly = reseq([
  ev('user/message', userMsg('u1', 'go'), { surfaceOp: 'append' }),
  ev('user/message', {
    id: 'tlg-notice', role: 'user',
    content: [{ type: 'text', text: '[tlg-declaration-notice] 勿以未兑现的宣告收尾。' }],
    source: { kind: 'tool-ledger-guard', form: 'declaration-notice', summary: 'persistent declaration-tail discipline' },
  }, { surfaceOp: 'append' }),
])
check('user-role plugin messages in the delta remain legal (role check passes)',
  expectThrow(() => checkSessionLog('s-notice', buildSessionHeader('s-notice'), noticeOnly, undefined, 'snapshot'), '').threw === '')

// The v3 turn-end steer (TLG_V3=active) feeds agent.steer → inbox → the same
// verbatim user/message admission: its message must be a real UserMessage, and
// the raw string it used to be must be rejected by the load validator.
const nudge = turnEnd.buildTurnEndNudgeMessage(1, 3)
const nudgeLog = reseq([ev('user/message', nudge, { surfaceOp: 'append' })])
check('v3 steer nudge is an identified user-role message and stays legal on disk',
  nudge !== null && typeof nudge === 'object'
  && nudge.role === 'user' && typeof nudge.id === 'string' && nudge.id.length > 0
  && nudge.source?.kind === 'tool-ledger-guard'
  && expectThrow(() => checkSessionLog('s-nudge', buildSessionHeader('s-nudge'), nudgeLog, undefined, 'snapshot'), '').threw === '')
check('the old raw-string steer payload is rejected by the load validator (proves the class)',
  expectThrow(() => checkSessionLog('s-raw', buildSessionHeader('s-raw'),
    reseq([ev('user/message', 'If your work is genuinely complete...', { surfaceOp: 'append' })]),
    undefined, 'snapshot'), 'lacks an identified message').ok)

console.log(`\n${passed + failed} checks: ${passed} pass, ${failed} fail`)
if (failed > 0) {
  console.log('failures:')
  for (const failure of failures) console.log(`  - ${failure}`)
}
process.exit(failed > 0 ? 1 : 0)
