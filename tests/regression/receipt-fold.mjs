// v2.0.0 Feature A — foldSessionLedger / buildSettlementReceipt pure checks.
import { guard, check, section } from './harness.mjs'
import { fakeUserMessage, fakeToolResult } from './fixtures.mjs'

section('Tier A: v2.0.0 Feature A pure helpers (foldSessionLedger, buildSettlementReceipt)')
{
  const events = [
    { type: 'tool/call', seq: 1, time: 1000, data: { turn: 0, step: 0, callId: 'cA', name: 'read', arguments: '{"file_path":"a"}' } },
    { type: 'tool/result', seq: 2, time: 1100, data: { turn: 0, step: 0, message: fakeToolResult('cA', 'body') } },
    { type: 'tool/call', seq: 3, time: 1150, data: { turn: 0, step: 0, callId: 'cB', name: 'bash', arguments: '{}' } },
    { type: 'tool/result', seq: 4, time: 1200, data: { turn: 0, step: 0, message: fakeToolResult('cB', 'boom', true) } },
  ]
  const ledger = guard.foldSessionLedger(events)
  check('fold pairs tool/call with tool/result via the result message toolCallId',
    ledger.calls.get('cA')?.name === 'read' && ledger.settled.get('cA')?.seq === 2)
  check('fold records the settlement error flag', ledger.settled.get('cB')?.isError === true)
  check('fold skips events with no usable data', guard.foldSessionLedger([{ type: 'tool/call', seq: 9 }, null]).calls.size === 0)
}

{
  const receiptMessage = {
    id: 'r1', role: 'user',
    content: [{ type: 'text', text: 'body [tlg-receipt:call:cA] [tlg-receipt:msg:m7]' }],
    source: { kind: 'tool-ledger-guard', form: 'notice', summary: 's' },
  }
  const ledger = guard.foldSessionLedger([{ type: 'user/message', seq: 5, time: 2000, data: receiptMessage }])
  check('fold harvests receipt markers as the persisted dedup ledger',
    ledger.receiptedCallIds.has('cA') && ledger.receiptedMessageIds.has('m7'))
  check('fold scopes the steer table to source kind user only', ledger.userMessages.size === 0)
}

{
  const settledRead = [
    { type: 'tool/call', seq: 1, time: 1000, data: { turn: 0, step: 0, callId: 'cA', name: 'read', arguments: '{"file_path":"a"}' } },
    { type: 'tool/result', seq: 2, time: 1100, data: { turn: 0, step: 0, message: fakeToolResult('cA', 'body') } },
  ]
  check('buildSettlementReceipt: complete prefix yields zero noise',
    guard.buildSettlementReceipt([fakeUserMessage('u1', 'hi'), fakeToolResult('cA', 'body')], settledRead, {}) === undefined)
  const built = guard.buildSettlementReceipt([fakeUserMessage('u1', 'hi')], settledRead, {})
  check('missing settled call yields receipt items',
    built !== undefined && built.items.length === 1 && built.items[0].callId === 'cA')
  const text = built.message.content[0].text
  check('receipt body names callId, tool, arguments preview and the dedup marker',
    text.includes('call cA') && text.includes('| read |') && text.includes('file_path')
      && text.includes('[tlg-receipt:call:cA]'))
  check('receipt message is a notice-form user message with summary within the 120 bound',
    built.message.role === 'user' && built.message.source?.kind === 'tool-ledger-guard'
      && built.message.source?.form === 'notice' && built.message.source.summary.length <= 120)
}

{
  const three = []
  let seq = 1
  for (const callId of ['c1', 'c2', 'c3']) {
    three.push({ type: 'tool/call', seq: seq++, time: 1000, data: { turn: 0, step: 0, callId, name: 'read', arguments: '{}' } })
    three.push({ type: 'tool/result', seq: seq++, time: 1100, data: { turn: 0, step: 0, message: fakeToolResult(callId, 'x') } })
  }
  const capped = guard.buildSettlementReceipt([], three, { maxItems: 2 })
  check('receipt cap keeps the most recent items in log order',
    capped.items.map(item => item.callId).join(',') === 'c2,c3')
  check('receipt cap keeps the complete allItems list for operator-side aging',
    Array.isArray(capped.allItems) && capped.allItems.map(item => item.callId).join(',') === 'c1,c2,c3')
}

{
  const now = 100000
  const windowed = [
    { type: 'tool/call', seq: 1, time: now - 60000, data: { turn: 0, step: 0, callId: 'cOld', name: 'read', arguments: '{}' } },
    { type: 'tool/result', seq: 2, time: now - 59000, data: { turn: 0, step: 0, message: fakeToolResult('cOld', 'x') } },
    { type: 'tool/call', seq: 3, time: now - 1000, data: { turn: 0, step: 0, callId: 'cNew', name: 'read', arguments: '{}' } },
    { type: 'tool/result', seq: 4, time: now - 900, data: { turn: 0, step: 0, message: fakeToolResult('cNew', 'x') } },
  ]
  const built = guard.buildSettlementReceipt([], windowed, { windowMs: 10000, now })
  check('receipt lookback window filters settlements older than the window',
    built !== undefined && built.items.map(item => item.callId).join(',') === 'cNew')
}

{
  const shadowed = [
    { type: 'tool/call', seq: 1, time: 1000, data: { turn: 0, step: 0, callId: 'cS', name: 'read', arguments: '{}' } },
    {
      type: 'tool/result', seq: 2, time: 1100,
      data: { turn: 0, step: 0, message: fakeToolResult('cS', 'x') },
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
    },
  ]
  check('compaction-shadowed settlements are never reported',
    guard.buildSettlementReceipt([], shadowed, {}) === undefined)
}

{
  const steer = [{ type: 'user/message', seq: 1, time: 1000, data: fakeUserMessage('u_steer', 'stop, run tests first') }]
  const built = guard.buildSettlementReceipt([], steer, {})
  check('missing persisted user steer is receipted without any tool-name knowledge',
    built !== undefined && built.items[0].id === 'u_steer'
      && built.message.content[0].text.includes('[tlg-receipt:msg:u_steer]'))
}
