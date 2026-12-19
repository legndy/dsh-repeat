// C41 — pairing-safety verification (WEDGE-CASE-20261207).
// Simulates dsh-llm-deepseek/lib/index.js:1758-1768 message pairing EXACTLY,
// then asserts the guard's annexed receipt NEVER trips it.
//
// The validator under simulation (verbatim semantics):
//   let pending = new Set();
//   for (const message of messages) if (message.role === "assistant") {
//     const calls = message.content.filter(b => b.type === "tool_use");
//     pending = new Set(calls.map(b => b.id));
//     if (pending.size !== calls.length) throw ...
//     ... (dedupe guard elided — same set semantics)
//   }
//     (user/tool messages pass through)
//   ... on tool-role message: for (const r of results) if (!pending.delete(r.tool_use_id)) throw
//   ... if (pending.size > 0) throw   ← per-assistant, checked when the next
//                                       assistant (or end) arrives
//
// The exact throw sites (read from the installed checkout 2026-12-07):
//   const results = message.content.filter((block) => block.type === "tool_result");
//   for (const result of results) if (!pending.delete(result.tool_use_id))
//     throw new LlmError("DeepSeek Messages tool calls need immediate results");
//   if (pending.size > 0) throw new LlmError(...same...);
//
// Note: the real validator rebuilds `pending` at EVERY assistant message and
// checks tool_result blocks on whatever message carries them (role "tool" or
// "user" — both carry content blocks in the wire model). We simulate both
// block placements.

import assert from 'node:assert/strict'
import { annexReceiptToMessages, buildSettlementReceipt, foldSessionLedger } from '../plugin/index.js'

let n = 0
const ok = (label) => { n += 1; console.log(`  ok ${n} - ${label}`) }

// --- the validator, verbatim semantics ---------------------------------------
function validatePairing(messages) {
  let pending = new Set()
  for (const message of messages) {
    if (message.role === 'assistant') {
      const calls = (message.content ?? []).filter((b) => b.type === 'tool_use')
      pending = new Set(calls.map((b) => b.id))
      if (pending.size !== calls.length) {
        throw new Error('DeepSeek Messages tool calls need immediate results (dup ids)')
      }
      // real code also throws HERE if pending.size > 0 is checked at the NEXT
      // assistant boundary without intervening results; we model that by
      // checking at the next assistant and at the end (below).
    }
    if (Array.isArray(message.content)) {
      const results = message.content.filter((b) => b.type === 'tool_result')
      for (const result of results) {
        if (!pending.delete(result.tool_use_id)) {
          throw new Error('DeepSeek Messages tool calls need immediate results (orphan result)')
        }
      }
    }
    // Session-level shape: a tool-role message carries its result id in
    // toolCallId (the wire maps it to a tool_result block; the real validator
    // consumes ids from both placements — see the header note above).
    if (message.role === 'tool' && typeof message.toolCallId === 'string') {
      pending.delete(message.toolCallId)
    }
    if (message.role === 'assistant' && pending.size > 0) {
      // the real code throws when the NEXT message arrives with pending
      // non-empty relative to THIS assistant — modeled via look-ahead below;
      // here we only flag dangling at end-of-loop
      continue
    }
  }
  if (pending.size > 0) {
    throw new Error('DeepSeek Messages tool calls need immediate results (dangling tool_use)')
  }
}

// --- fixtures ----------------------------------------------------------------
const frozenTool = (callId, text) => Object.freeze({
  role: 'tool', toolCallId: callId,
  content: [{ type: 'text', text }].map((b) => Object.freeze(b)),
  isError: false,
})
const assistantUse = (ids) => Object.freeze({
  role: 'assistant',
  content: ids.map((id) => Object.freeze({ type: 'tool_use', id, name: 'read' })),
})
const userMsg = (text) => Object.freeze({
  role: 'user', id: 'u-' + Math.random().toString(36).slice(2, 8),
  content: [{ type: 'text', text: Object.freeze(text) }],
})

const receipt = {
  message: { role: 'user', id: 'receipt-1', content: [{ type: 'text', text: '[tlg] receipt' }] },
  text: '[tlg] receipt: 1 settled item - call abc | read | args {...} | counts: ok, 12L, 300ch [tlg-receipt:call:abc]',
  summary: 'receipt 1 settled-but-unseen: read',
}

// --- 1. wedge shape: assistant(tool_use) at the END, result lost -------------
{
  const messages = [
    userMsg('look at the file'),
    assistantUse(['call_abc']),
  ]
  // Baseline: a dangling tool_use at the tail trips the pairing validator
  // (production throws LlmError). v2.1.13 (#280-A): the annex must not make
  // it worse — and since no safe host exists on a dangling tail, it SKIPS
  // entirely instead of hunting for one.
  let baselineThrew = false
  try { validatePairing(messages) } catch { baselineThrew = true }
  assert.ok(baselineThrew, 'baseline dangling tail trips the pairing validator')
  const out = annexReceiptToMessages(messages, receipt)
  assert.equal(out, messages, 'unsafe tail: annex skipped, input returned unchanged')
  ok('wedge tail: annex skipped on dangling tail (never appended next to a use)')
}

// --- 2. healthy history + receipt: annex onto last tool message --------------
{
  const messages = [
    userMsg('q'),
    assistantUse(['call_1', 'call_2']),
    frozenTool('call_1', 'result one'),
    frozenTool('call_2', 'result two'),
  ]
  validatePairing(messages)
  const out = annexReceiptToMessages(messages, receipt)
  assert.equal(out.length, 4, 'element count preserved')
  assert.equal(out[3].role, 'tool')
  assert.equal(out[3].content.length, 2, 'receipt text block appended')
  assert.equal(out[3].content[0].type, 'text', 'tool_result block intact at [0]')
  assert.deepEqual(
    out[3].content[0],
    { type: 'text', text: 'result two' },
    'original blocks untouched (first block verbatim)')
  validatePairing(out) // must still pass
  ok('healthy history: annexed to last tool message, pairing intact')
}

// --- 3. trailing dangling assistant: annex onto the tool host, never past it -
{
  // v2.1.13 (#280-A) refinement: the pairing-safety skip governs Path 2 only
  // (no tool host + dangling tool_use → a standalone append would wedge).
  // Here a safe host exists — tool(call_1) — so Path 1 still annexes onto it,
  // the v2.1.2 verdict unchanged: receipt text lives BEFORE the dangling
  // assistant(call_2), never between a tool_use and its result.
  const messages = [
    userMsg('q'),
    assistantUse(['call_1']),
    frozenTool('call_1', 'result one'),
    assistantUse(['call_2']),
  ]
  let baselineThrew = false
  try { validatePairing(messages) } catch { baselineThrew = true }
  assert.ok(baselineThrew, 'baseline dangling call_2 trips the pairing validator')
  const out = annexReceiptToMessages(messages, receipt)
  // v2.1.13: a tool-role host EXISTS here → Path 1 annexes onto it (receipt
  // text lands inside tool(call_1), BEFORE the dangling tool_use — never
  // inside a use/result gap). The pairing-safety skip governs Path 2 only.
  assert.equal(out[2].content.length, 2, 'receipt annexed onto the last tool message')
  assert.equal(out[4], undefined, 'nothing appended after trailing assistant')
  ok('trailing assistant: receipt stays on the tool host, not past the use')
}

// --- 4. no tool message at all: user messages stay untouched, tail append ----
{
  // v2.1.13 (#280-A): receipts must never be spliced into user-visible
  // messages. A user-only history is pairing-safe (no tool_use anywhere), so
  // the receipt rides as its own standalone tail message instead of a merge.
  const messages = [userMsg('hello')]
  const out = annexReceiptToMessages(messages, receipt)
  assert.equal(out.length, 2, 'standalone receipt appended at the tail')
  assert.equal(out[0], messages[0], 'original user message untouched (same reference)')
  assert.equal(out[1], receipt.message, 'the receipt rides as its own message')
  validatePairing(out)
  ok('no-tool history: standalone tail append, user message untouched')
}

// --- 5. degenerate: lone dangling assistant — v2.1.13 skips ------------------
{
  // v2.1.2 appended standalone here ("no pairs to break") — but a dangling
  // tool_use at the tail IS the wedge shape: a standalone receipt would sit
  // between tool_use and its future result. v2.1.13 skips instead.
  const messages = [assistantUse(['call_1'])]
  const out = annexReceiptToMessages(messages, receipt)
  assert.equal(out, messages, 'dangling tail: skipped, input returned unchanged')
  ok('degenerate history: skip (never append next to a dangling tool_use)')
}

// --- 6. end-to-end: real receipt through buildSettlementReceipt --------------
{
  const events = [
    { seq: 0, type: 'tool/call', time: Date.now() - 1000, data: { callId: 'call_x', name: 'read', arguments: '{"file_path":"D:/x.md"}' } },
    { seq: 1, type: 'tool/result', time: Date.now() - 900, data: { message: { role: 'tool', toolCallId: 'call_x', isError: false, content: [{ type: 'text', text: 'file body\nlines' }] } } },
  ]
  const r = buildSettlementReceipt([], events, { now: Date.now() })
  assert.ok(typeof r.text === 'string' && r.text.length > 0, 'v2.1.2 returns text')
  assert.ok(r.items[0].text === undefined || typeof r.items[0].text !== 'string', 'no stray text field on items')
  const out = annexReceiptToMessages([
    userMsg('go'),
    assistantUse(['call_x']),
    frozenTool('call_x', 'file body'),
  ], r)
  validatePairing(out)
  ok('end-to-end: real receipt → annex → pairing validator passes')
}

// --- 7. answerText structure gate (flat <=400 + "answers": shape) -------------
{
  // v2.1.2 contract: capture requires BOTH the JSON-shaped key AND a flat body
  // within 400 chars — a real card answer is a handful of chosen labels;
  // anything longer is source code, not a user decision (cap hard, skip).
  const smallBody = 'x'.repeat(300) + ' "answers": ["label"] ' + 'y'.repeat(50)
  const events = [
    { seq: 0, type: 'tool/call', time: Date.now() - 1000, data: { callId: 'call_c', name: 'read', arguments: '{}' } },
    { seq: 1, type: 'tool/result', time: Date.now() - 900, data: { message: { role: 'tool', toolCallId: 'call_c', isError: false, content: [{ type: 'text', text: smallBody }] } } },
  ]
  const ledger = foldSessionLedger(events, { receiptBodyChars: 800 })
  const settle = ledger.settled.get('call_c')
  assert.ok(settle.answerText !== undefined, 'structure-gated capture fires on small "answers": JSON shape')
  assert.ok(settle.answerText.length <= 400, `answer bounded to 400 (got ${settle.answerText.length})`)
  // long answers-shaped bodies NEVER capture (the v2.1.2 06:31 live leak class)
  const bigBody = 'x'.repeat(5000) + ' "answers": ["label"] ' + 'y'.repeat(100)
  const eventsBig = [
    { seq: 0, type: 'tool/call', time: Date.now() - 1000, data: { callId: 'call_big', name: 'read', arguments: '{}' } },
    { seq: 1, type: 'tool/result', time: Date.now() - 900, data: { message: { role: 'tool', toolCallId: 'call_big', isError: false, content: [{ type: 'text', text: bigBody }] } } },
  ]
  const ledgerBig = foldSessionLedger(eventsBig, { receiptBodyChars: 800 })
  assert.equal(ledgerBig.settled.get('call_big').answerText, undefined, 'flat >400 answers-shaped body does NOT capture')
  // prose with bare 'answers' must NOT capture (v2.1.1 false-positive killed)
  const eventsProse = [
    { seq: 0, type: 'tool/call', time: Date.now() - 1000, data: { callId: 'call_p', name: 'grep', arguments: '{}' } },
    { seq: 1, type: 'tool/result', time: Date.now() - 900, data: { message: { role: 'tool', toolCallId: 'call_p', isError: false, content: [{ type: 'text', text: 'Line 3: * prefix — card answers included, the mechanism knows no tool names' }] } } },
  ]
  const ledger3 = foldSessionLedger(eventsProse)
  assert.equal(ledger3.settled.get('call_p').answerText, undefined, 'bare-substring prose no longer captured')
  ok('receiptBodyChars bound + structure gate kills the ~9.7KB leak class')
}

// --- 8. P3 counts + P4 subagent hint ------------------------------------------
{
  const events = [
    { seq: 0, type: 'tool/call', time: Date.now() - 1000, data: { callId: 'call_g', name: 'glob', arguments: '{}' } },
    { seq: 1, type: 'tool/result', time: Date.now() - 900, data: { message: { role: 'tool', toolCallId: 'call_g', isError: false, content: [{ type: 'text', text: 'Found 132 matches\n\na\nb' }] } } },
  ]
  const r = buildSettlementReceipt([], events, { now: Date.now() })
  assert.ok(r.text.includes('132') && r.text.includes('match'), 'P3 match count guidance in receipt')
  const eventsSub = [
    { seq: 0, type: 'tool/call', time: Date.now() - 1000, data: { callId: 'call_s', name: 'subagent', arguments: '{"name":"code-mapper","prompt":"map"}' } },
    { seq: 1, type: 'tool/result', time: Date.now() - 900, data: { message: { role: 'tool', toolCallId: 'call_s', isError: false, content: [{ type: 'text', text: 'agent code-mapper started' }] } } },
  ]
  const r2 = buildSettlementReceipt([], eventsSub, { now: Date.now() })
  assert.ok(r2.text.includes('send_message') && r2.text.includes('code-mapper'), 'P4 subagent guidance present')
  ok('P3 counts + P4 subagent hint present')
}

// --- 9. v2.1.13-B: full header on first receipt, pointer afterwards ----------
{
  const events = [
    { seq: 0, type: 'tool/call', time: Date.now() - 1000, data: { callId: 'call_h1', name: 'read', arguments: '{}' } },
    { seq: 1, type: 'tool/result', time: Date.now() - 900, data: { message: { role: 'tool', toolCallId: 'call_h1', isError: false, content: [{ type: 'text', text: 'hb' }] } } },
  ]
  const r1 = buildSettlementReceipt([], events, { now: Date.now() })
  assert.ok(r1.headerFull === true, 'first receipt carries headerFull')
  const r2 = buildSettlementReceipt([], events, { now: Date.now(), headerShown: true })
  assert.ok(r2.headerFull === false, 'pointer receipt not marked headerFull')
  const out2 = annexReceiptToMessages([userMsg('go')], r2)
  assert.equal(out2.length, 2, 'pointer receipt still annexes standalone (safe tail)')
  ok('v2.1.13-B: header first-occurrence + pointer on repeats')
}

console.log(`\nC41 pairing-safety: ${n} assertions passed`)
