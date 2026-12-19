// WEDGE-CASE-20261207 #291/#292 — v2.2.1 Feature G declaration stream
// observability (SEND-SIDE-20261217). Covers:
//   component A — five-silence classifier over assistant-stream attempt records
//                 (pure classifyStreamAttempt + integration through
//                 observeAssistantStreamFrame into lastAttemptByTurn + JSONL log)
//   component B — declaration-tail lint with rate-limited steered continuation
//                 (isDeclarationTail tiers + lintDeclarationTail verdicts)
//   component C — persistent pre-step notice message + marker dedup
//   switches    — apply() seam registration follows observe/declarationLint
// Style mirrors pairing-safety.test.mjs: plain counters, PASS/FAIL lines,
// process.exit(fail > 0 ? 1 : 0).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as pathJoin } from 'node:path'
// Redirect USERPROFILE/HOME to a throwaway home BEFORE apply() runs: the
// always-on operator audit file must never reach the real user home from a
// suite run (see ./suite-home.mjs).
import './suite-home.mjs'
import {
  apply,
  buildDeclarationNoticeMessage,
  buildDeclarationNudgeMessage,
  classifyStreamAttempt,
  createGuardState,
  DECLARATION_NOTICE_MARKER,
  DECLARATION_NOTICE_TEXT,
  DECLARATION_NUDGE_TEXT,
  DECLARATION_NUDGE_WINDOW_MS,
  isDeclarationNoticeMessage,
  isDeclarationTail,
  lintDeclarationTail,
  observeAssistantStreamFrame,
} from '../plugin/index.js'

let pass = 0
let fail = 0
function ok(name, condition, detail = '') {
  if (condition) { pass += 1; console.log(`PASS ${name}`) }
  else { fail += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}

// --- attempt-record factory (mirrors the observer's record shape) -----------
const baseRecord = (over = {}) => ({
  agent: 'a1', attemptId: 'att1', revision: 1, turn: 3, step: 1,
  textChunks: 0, reasoningChunks: 0, toolCallChunks: 0, toolCallIds: [],
  blockStarts: 0, blockEnds: 0, finish: null, end: null, tail: '',
  startedAt: 0, ...over,
})

// --- component A: five-silence classifier (pure) ----------------------------

// A1 — healthy pure-text answer: finish stop, all blocks closed, committed end.
ok('A1 healthy text-only stop/committed',
  classifyStreamAttempt(baseRecord({ textChunks: 5, blockStarts: 1, blockEnds: 1, finish: 'stop', end: 'committed:assistant/message' }))
    === 'healthy:stop:committed:assistant/message')

// A2 — empty shell (SEND-SIDE 2.2, gateway mask): committed end, zero content.
ok('A2 empty-shell committed zero content',
  classifyStreamAttempt(baseRecord({ end: 'committed:assistant/message' })) === 'empty-shell:2.2')

// A3 — stream cut (SEND-SIDE 2.3, the WEDGE shape): text arrived, nothing else.
ok('A3 stream-cut no finish no end',
  classifyStreamAttempt(baseRecord({ textChunks: 6, blockStarts: 1, tail: '我先读取文件：' }))
    === 'stream-cut:no-finish-no-end:2.3')

// A4 — stream cut the harness knew about: chunks seen, end abandoned.
ok('A4 stream-cut abandoned',
  classifyStreamAttempt(baseRecord({ textChunks: 6, end: 'abandoned' })) === 'stream-cut:abandoned:2.3')

// A5 — finish arrived but blocks stayed open (2.3/2.4 boundary).
ok('A5 finish-stop unclosed blocks',
  classifyStreamAttempt(baseRecord({ textChunks: 3, blockStarts: 2, blockEnds: 1, finish: 'stop', end: 'committed:assistant/message' }))
    === 'finish-stop-unclosed-blocks(1):2.3/2.4')

// A6 — closures without openings (2.4 corruption).
ok('A6 orphan block closures',
  classifyStreamAttempt(baseRecord({ textChunks: 2, blockStarts: 0, blockEnds: 1, finish: 'stop', end: 'committed:assistant/message' }))
    === 'finish-stop-orphan-closures(1):2.4')

// A7 — protocol anomaly: finish claims tool-calls, zero tool-call deltas streamed.
ok('A7 finish tool-calls zero deltas',
  classifyStreamAttempt(baseRecord({ textChunks: 4, finish: 'tool-calls', end: 'committed:assistant/message' }))
    === 'finish-tool-calls-no-deltas:protocol-anomaly')

// A8 — healthy tool-calls turn.
ok('A8 healthy tool-calls committed',
  classifyStreamAttempt(baseRecord({ textChunks: 2, toolCallChunks: 4, toolCallIds: ['call_x'], blockStarts: 2, blockEnds: 2, finish: 'tool-calls', end: 'committed:assistant/message' }))
    === 'healthy:tool-calls:committed:assistant/message')

// --- component B: declaration-tail matcher (pure) ---------------------------

// B1 — the canonical 12-17 shape: 中文长文本+尾部冒号 (#290).
ok('B1 colon tail (canonical #290 shape)', isDeclarationTail('按既定打法重试（RETRY-3）：'))
ok('B1b half-width colon tail', isDeclarationTail('先看日志:'))
ok('B1c colon tail with quote dress', isDeclarationTail('我现在去读取该文件：』'))

// B2 — 句号照断 shape (#291): sentence-final punctuation + forward verb.
ok('B2 forward-verb sentence tail', isDeclarationTail('接下来我先读取配置文件。'))

// B3 — plain completed answer must NOT match (rate-limited nudge budget is sacred).
ok('B3 plain answer not declaration', !isDeclarationTail('文件已经读取完成，内容如下。'))
ok('B3b empty text', !isDeclarationTail(''))
ok('B3c whitespace-only text', !isDeclarationTail('   \n'))
ok('B3d non-string input', !isDeclarationTail(null))

// --- component A integration: observer → registry → JSONL log ---------------
{
  const dir = mkdtempSync(pathJoin(tmpdir(), 'tlg-feature-g-'))
  const logPath = pathJoin(dir, 'stream.log')
  const state = createGuardState()
  const logs = []
  const log = (level, message) => logs.push(`${level}: ${message}`)
  const frames = [
    { type: 'start', attemptId: 'att9', revision: 1, turn: 7, step: 1 },
    { type: 'chunk', attemptId: 'att9', revision: 1, index: 0, time: 1, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
    { type: 'chunk', attemptId: 'att9', revision: 1, index: 1, time: 2, chunk: { type: 'text-delta', index: 0, text: '我先读取文件：' } },
    { type: 'chunk', attemptId: 'att9', revision: 1, index: 2, time: 3, chunk: { type: 'block-end', index: 0, block: { type: 'text' } } },
    { type: 'chunk', attemptId: 'att9', revision: 1, index: 3, time: 4, chunk: { type: 'finish', reason: { kind: 'stop' } } },
    { type: 'end', attemptId: 'att9', revision: 1, index: 4, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 42 } },
  ]
  for (const frame of frames) observeAssistantStreamFrame({ id: 'agent-x' }, frame, state.streamAttempts, state.lastAttemptByTurn, log, logPath)
  const record = state.lastAttemptByTurn.get('agent-x|7')
  ok('C1 attempt finalized into registry with healthy class',
    record !== undefined && record.class === 'healthy:stop:committed:assistant/message' && record.tail === '我先读取文件：')
  ok('C2 in-flight map drained', state.streamAttempts.size === 0)
  const lines = readFileSync(logPath, 'utf8').trim().split('\n')
  ok('C3 stream log JSONL written once', lines.length === 1 && JSON.parse(lines[0]).class === 'healthy:stop:committed:assistant/message')
  rmSync(dir, { recursive: true, force: true })
}

// --- component B integration: lint verdicts + rate-limited steer ------------
{
  const state = createGuardState()
  const steered = []
  const agent = { id: 'agent-y', steer: (message) => steered.push(message) }
  state.lastAttemptByTurn.set('agent-y|11', baseRecord({
    agent: 'agent-y', turn: 11, textChunks: 3, finish: 'stop',
    end: 'committed:assistant/message', tail: '我现在就去跑这个脚本：', blockStarts: 1, blockEnds: 1,
  }))
  const v1 = lintDeclarationTail(agent, 11, state, { autoNudge: true, now: 1000000 })
  ok('D1 declaration tail steers once', v1.verdict === 'steered' && steered.length === 1)
  ok('D2 nudge carries recovery wording', (steered[0]?.content?.[0]?.text ?? '') === DECLARATION_NUDGE_TEXT)
  ok('D3 nudge source tagged', steered[0]?.source?.form === 'declaration-nudge')
  const v2 = lintDeclarationTail(agent, 11, state, { autoNudge: true, now: 1000000 + 60000 })
  ok('D4 rate-limited within window', v2.verdict === 'rate-limited' && steered.length === 1)
  const v3 = lintDeclarationTail(agent, 11, state, { autoNudge: true, now: 1000000 + DECLARATION_NUDGE_WINDOW_MS + 1 })
  ok('D5 nudge re-arms after window', v3.verdict === 'steered' && steered.length === 2)
}
{
  const state = createGuardState()
  const steered = []
  const agent = { id: 'agent-z', steer: (message) => steered.push(message) }
  state.lastAttemptByTurn.set('agent-z|5', baseRecord({
    agent: 'agent-z', turn: 5, textChunks: 2, finish: 'stop',
    end: 'committed:assistant/message', tail: '普通回答，没有宣告。', blockStarts: 1, blockEnds: 1,
  }))
  ok('D6 plain answer not nudged',
    lintDeclarationTail(agent, 5, state, { autoNudge: true }).verdict === 'not-declaration' && steered.length === 0)
}
{
  const state = createGuardState()
  const agent = { id: 'agent-w', steer: () => {} }
  state.lastAttemptByTurn.set('agent-w|6', baseRecord({
    agent: 'agent-w', turn: 6, textChunks: 1, toolCallChunks: 2, toolCallIds: ['call_1'],
    finish: 'tool-calls', end: 'committed:assistant/message', tail: '我现在调用：',
  }))
  ok('D7 tool-call turn not nudged',
    lintDeclarationTail(agent, 6, state, { autoNudge: true }).verdict === 'has-tool-calls')
}
{
  const state = createGuardState()
  const agent = { id: 'agent-v', steer: () => {} }
  state.lastAttemptByTurn.set('agent-v|4', baseRecord({
    agent: 'agent-v', turn: 4, textChunks: 1, finish: 'stop', tail: '马上执行：',
  }))
  const verdict = lintDeclarationTail(agent, 4, state, { autoNudge: false, now: 500000 })
  ok('D8 autoNudge off stays observe-only', verdict.verdict === 'would-nudge' && state.declNudgeAt.get(agent) === undefined)
}
{
  const state = createGuardState()
  const agent = { id: 'agent-u' }
  ok('D9 no stream record for the turn',
    lintDeclarationTail(agent, 99, state, { autoNudge: true }).verdict === 'no-stream')
}

// --- component C: notice message + marker dedup ------------------------------
{
  const notice = buildDeclarationNoticeMessage()
  ok('E1 notice builds with marker',
    isDeclarationNoticeMessage(notice) && (notice.content?.[0]?.text ?? '').includes(DECLARATION_NOTICE_MARKER))
  ok('E2 notice text is the discipline line', (notice.content?.[0]?.text ?? '') === DECLARATION_NOTICE_TEXT)
  ok('E3 plain message is not a notice',
    !isDeclarationNoticeMessage({ role: 'user', content: [{ type: 'text', text: '普通消息' }] }))
  ok('E4 nudge message builds', (buildDeclarationNudgeMessage().content?.[0]?.text ?? '').length > 0)
}

// --- switches: apply() seam registration + pre-step injection ----------------
{
  const handlers = new Map()
  const fakeCtx = { on: (event, handler) => handlers.set(event, handler), logger: { info: () => {}, warn: () => {} } }
  apply(fakeCtx, {})
  ok('F1 all three seams registered',
    typeof handlers.get('agent/pre-step') === 'function'
    && typeof handlers.get('agent/assistant-stream') === 'function'
    && typeof handlers.get('agent/turn-stopping') === 'function')
  const preStep = handlers.get('agent/pre-step')
  const userMsg = (text) => ({ role: 'user', id: `u-${text.length}`, content: [{ type: 'text', text }] })
  const decision1 = await preStep(
    { agent: { id: 'a9' }, messages: [userMsg('hi')], signal: undefined },
    async () => ({ kind: 'enter', messages: [userMsg('hi')] }),
  )
  ok('F2 notice injected once into decision.messages',
    Array.isArray(decision1.messages) && decision1.messages.length === 2 && isDeclarationNoticeMessage(decision1.messages[1]))
  const decision2 = await preStep(
    { agent: { id: 'a9' }, messages: decision1.messages, signal: undefined },
    async () => ({ kind: 'enter', messages: decision1.messages }),
  )
  ok('F3 notice dedup mechanism-self-healing', decision2.messages.length === 2)
  ok('F4 basis messages untouched', decision2.messages[0].content[0].text === 'hi')
}
{
  const handlers = new Map()
  const fakeCtx = { on: (event, handler) => handlers.set(event, handler), logger: { info: () => {}, warn: () => {} } }
  // v3.6.0 — the G switches gate their seams LIVE: the turn-stopping seam
  // stays mounted and goes silent while the switch (or the protocol) is off,
  // so flipping the page switch on works without a remount. observe=false at
  // boot still leaves the assistant-stream observer unmounted (boot config,
  // not a settings switch).
  apply(fakeCtx, { observe: false, declarationLint: false, v3Mode: 'off' })
  const offStopping = handlers.get('agent/turn-stopping')
  ok('F5 observe=false leaves no observer seam; the turn-stopping seam stays mounted (live-gated)',
    handlers.get('agent/assistant-stream') === undefined && typeof offStopping === 'function')
  let steered = false
  offStopping({ agent: { id: 'a10', steer: () => { steered = true } }, turn: 1, signal: new AbortController().signal })
  ok('F5b switches off: the mounted seam is a silent no-op (no steer, no throw)', steered === false)
  const preStepOff = handlers.get('agent/pre-step')
  const userMsg = (text) => ({ role: 'user', id: `u-${text.length}`, content: [{ type: 'text', text }] })
  const decision = await preStepOff(
    { agent: { id: 'a10' }, messages: [userMsg('yo')], signal: undefined },
    async () => ({ kind: 'enter', messages: [userMsg('yo')] }),
  )
  ok('F6 declarationLint=off also gates component C', decision.messages.length === 1)
}
{
  // Clean view (docs/CLEAN-VIEW-WATCHDOG.md): the persistent discipline notice
  // is a CONVENTION line (allowed), but it must appear exactly ONCE per
  // session view. The pre-step delta never contains items admitted at earlier
  // steps, so the dedup must scan the FULL view (deriveMessages ∪ delta) —
  // otherwise real sessions re-inject the notice on every step (healthy A/B
  // 2026-12-18: two notices in one two-step session).
  const handlers = new Map()
  const fakeCtx = { on: (event, handler) => handlers.set(event, handler), logger: { info: () => {}, warn: () => {} } }
  apply(fakeCtx, {})
  const preStep = handlers.get('agent/pre-step')
  // A session whose derived history already carries the notice (admitted at
  // an earlier step), while the fresh delta does not.
  const admitted = buildDeclarationNoticeMessage()
  const session = { id: 'sess-c', deriveMessages: () => [admitted] }
  const userMsg = (text) => ({ role: 'user', id: `u-${text.length}`, content: [{ type: 'text', text }] })
  const decision = await preStep(
    { agent: { id: 'a11', session }, messages: [userMsg('next')], signal: undefined },
    async () => ({ kind: 'enter', messages: [userMsg('next')] }),
  )
  ok('F7 notice dedup scans the full view: no re-injection when the session view already has it',
    decision.messages.length === 1 && isDeclarationNoticeMessage(decision.messages[0]) === false)
}

console.log(`\n${pass + fail} checks: ${pass} pass, ${fail} fail`)
process.exit(fail > 0 ? 1 : 0)
