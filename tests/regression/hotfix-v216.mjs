// v2.1.6 — hotfix field detection probe + receipt line refinements.
import { guard, check, section } from './harness.mjs'
import { fakeUserMessage, fakeToolResult } from './fixtures.mjs'
// ---------------------------------------------------------------------------
// v2.1.6 — hotfix field detection probe + receipt line refinements
// ② covered non-error lines carry `| ok`; ③ msg items say content is not
// carried; ④ escalation items name "missing again — do NOT resend".
// ---------------------------------------------------------------------------
section('v2.1.6: hotfix field detection + receipt line refinements')
{
  const resolve = guard.resolveHotfixPresent
  check('v2.1.6 resolveHotfixPresent: resolved probe wins (present)', resolve({ present: true, resolved: true }, {}) === true)
  check('v2.1.6 resolveHotfixPresent: resolved probe wins (absent)', resolve({ present: false, resolved: true }, {}) === false)
  check('v2.1.6 resolveHotfixPresent: unresolved probe falls back to config true', resolve({ present: false, resolved: false }, { hotfixPresent: true }) === true)
  check('v2.1.6 resolveHotfixPresent: unresolved probe falls back to config false', resolve({ present: false, resolved: false }, { hotfixPresent: false }) === false)
  check('v2.1.6 resolveHotfixPresent: missing probe falls back to config', resolve(undefined, { hotfixPresent: false }) === false && resolve(null, {}) === true)
}
{
  const covered = [
    { type: 'tool/call', seq: 1, time: 1000, data: { turn: 0, step: 0, callId: 'cV', name: 'read', arguments: '{"file_path":"a"}' } },
    { type: 'tool/result', seq: 2, time: 1100, data: { turn: 0, step: 0, message: fakeToolResult('cV', 'file body') } },
  ]
  const built = guard.buildSettlementReceipt([fakeUserMessage('u1', 'hi')], covered, { hotfixPresent: true })
  const line = built.text.split('\n').find((l) => l.includes('- call cV'))
  check('v2.1.6 covered non-error line carries the ok marker',
    line !== undefined && line.includes(' | ok | coveredByHotfix') && !line.includes('counts:'))
  const errorEvents = [
    { type: 'tool/call', seq: 1, time: 1000, data: { turn: 0, step: 0, callId: 'cE', name: 'read', arguments: '{"file_path":"a"}' } },
    { type: 'tool/result', seq: 2, time: 1100, data: { turn: 0, step: 0, message: fakeToolResult('cE', 'boom', true) } },
  ]
  const builtErr = guard.buildSettlementReceipt([fakeUserMessage('u1', 'hi')], errorEvents, { hotfixPresent: true })
  const errLine = builtErr.text.split('\n').find((l) => l.includes('- call cE'))
  check('v2.1.6 covered error line keeps outcome:error without ok',
    errLine !== undefined && errLine.includes(' | outcome: error') && !errLine.includes(' | ok |'))
}
{
  const events = [
    { type: 'user/message', seq: 1, time: 1000, data: fakeUserMessage('uLost', 'steer: prefer the blue barrel') },
  ]
  const built = guard.buildSettlementReceipt([fakeUserMessage('u1', 'hi')], events, {})
  const line = built.text.split('\n').find((l) => l.includes('- user message uLost'))
  // v2.1.11: when the fold captured the message text, the line carries the
  // bounded body inline; the content-not-carried wording is for entries the
  // fold could not extract text from (checked separately below).
  check('v2.1.11 msg item carries the ledgered body text',
    line !== undefined && line.includes('body: steer: prefer the blue barrel') && line.includes('[tlg-receipt:msg:uLost]'))
}
{
  // content-less message (no text blocks in the event) → id/time-only line
  // still says content is not carried, per the v2.1.6 contract.
  const events = [
    { type: 'user/message', seq: 1, time: 1000, data: { id: 'uEmpty', role: 'user', content: [] } },
  ]
  const built = guard.buildSettlementReceipt([fakeUserMessage('u1', 'hi')], events, {})
  const line = built.text.split('\n').find((l) => l.includes('- user message uEmpty'))
  check('v2.1.6 msg item states content is not carried by receipts (no-text case)',
    line !== undefined && line.includes('content not carried by receipts') && line.includes('ask the user to restate'))
}
{
  const events = [
    { type: 'tool/call', seq: 1, time: 1000, data: { turn: 0, step: 0, callId: 'cX', name: 'read', arguments: '{"file_path":"a"}' } },
    { type: 'tool/result', seq: 2, time: 1100, data: { turn: 0, step: 0, message: fakeToolResult('cX', 'payload text') } },
    { type: 'user/message', seq: 3, time: 1200, data: fakeUserMessage('rPrior', 'settlement receipt [tlg-receipt:call:cX] earlier notice') },
  ]
  const built = guard.buildSettlementReceipt([fakeUserMessage('u1', 'hi')], events, { hotfixPresent: true })
  const line = built.text.split('\n').find((l) => l.includes('- call cX'))
  // v2.1.12 three-state escalation suffix: the FIRST re-fire delivers the
  // bounded body inline ("body delivered this receipt"); repeat renders are
  // repeat-capped; only never-delivered bodies forbid the blind resend.
  check('v2.1.12 escalation: first re-fire carries the bounded body preview inline',
    line !== undefined && line.includes('body: payload text') && line.includes('body delivered this receipt'))
}
{
  // v2.1.8 aging exit — prior escalated renders are counted from receipt-
  // shaped prefix messages (original_call_id field, at most once per callId
  // per receipt); at >=3 renders the item stops being re-rendered, while
  // below the limit rendering is unchanged. Ledger/covered semantics untouched.
  const priorEscalation = (n, callId) => fakeUserMessage('rPrior' + n + '-' + callId,
    `[tool-ledger-guard] settlement receipt (回执): escalated render ${n} — [tool-ledger-guard] replayed: NOT re-executed. first_executed_at: T | original_call_id: ${callId} | replayed_at: T >> outcome: body [tlg-receipt:call:${callId}]`)
  const mkEvents = (callId, priorCount) => {
    const evts = [
      { type: 'tool/call', seq: 1, time: 1000, data: { turn: 0, step: 0, callId, name: 'read', arguments: '{"file_path":"a"}' } },
      { type: 'tool/result', seq: 2, time: 1100, data: { turn: 0, step: 0, message: fakeToolResult(callId, 'aging payload ' + callId) } },
    ]
    for (let i = 1; i <= priorCount; i += 1) {
      evts.push({ type: 'user/message', seq: 2 + i, time: 1100 + i, data: priorEscalation(i, callId) })
    }
    return evts
  }
  const below = guard.buildSettlementReceipt(
    [fakeUserMessage('u1', 'hi'), priorEscalation(1, 'ag1'), priorEscalation(2, 'ag1')],
    mkEvents('ag1', 2), { hotfixPresent: true })
  check('v2.1.8 aging exit: item still rendered below the limit (2 prior escalated renders)',
    below !== undefined && below.text.includes('[tlg-receipt:call:ag1]'))
  const at = guard.buildSettlementReceipt(
    [fakeUserMessage('u1', 'hi'), priorEscalation(1, 'ag2'), priorEscalation(2, 'ag2'), priorEscalation(3, 'ag2')],
    mkEvents('ag2', 3), { hotfixPresent: true })
  check('v2.1.8 aging exit: item aged out at >=3 prior escalated renders',
    at === undefined || (!at.text.includes('[tlg-receipt:call:ag2]') && !at.text.includes('original_call_id: ag2')))
}
{
  // v2.1.8 P2-A residual-exit fix — answered-replay banner text is stripped
  // from folded body previews at the >> outcome: terminal marker (dual-prefix
  // stripReplayBanner), mirroring the replayed: banner contract (§5).
  const events = [
    { type: 'tool/call', seq: 1, time: 1000, data: { turn: 0, step: 0, callId: 'p2s', name: 'ask_user_question', arguments: '{"question":"x"}' } },
    { type: 'tool/result', seq: 2, time: 1100, data: { turn: 0, step: 0, message: fakeToolResult('p2s', '[tool-ledger-guard] answered-replay: NOT re-asked. first_answered_at: T | original_call_id: p2s | replayed_at: T label_mapping: none — labels matched verbatim >> outcome: THE_ANSWER') } },
  ]
  const ledger = guard.foldSessionLedger(events, {})
  const settle = ledger.settled.get('p2s')
  check('v2.1.8 bodyPreview strips answered-replay banner at the terminal marker',
    settle !== undefined && settle.bodyPreview === 'THE_ANSWER')
}
