// WEDGE-CASE-20261207 — pairing-safety verification for v2.1.2 receipt annexing.
// Reimplements the EXACT validator semantics found at
// dsh-llm-deepseek/lib/index.js:1758-1768 and asserts that guard-annexed
// receipts never trip it, across the history shapes seen in the wild.
import { annexReceiptToMessages } from '../plugin/index.js'

const WIRE = 'DeepSeek Messages tool calls need immediate results'

// --- exact reimplementation of the production validator (1758-1768) ---
// Production semantics (read at 06:08-06:09 from the bundle):
//   let pending = new Set()
//   for (const message of messages) if (role === "assistant") {
//     const calls = content.filter(b => b.type === "tool_use")
//     pending = new Set(calls.map(b => b.id))
//     ... (per-assistant) ...
//     const results = <the tool message(s) following this assistant>
//     for (const result of results)
//       if (!pending.delete(result.tool_use_id)) throw new LlmError(WIRE)
//     if (pending.size > 0) throw new LlmError(WIRE)
//   }
// I.e. EVERY assistant message must be followed (before the next assistant)
// by tool messages consuming EXACTLY its own tool_use ids — a dangling
// tool_use at the tail (the wedge shape) throws too, even with no tool msg.
function deepseekPairingValidate(messages) {
  const WIRE = 'DeepSeek Messages tool calls need immediate results'
  let pending = new Set()
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]
    if (message.role !== 'assistant') continue
    const calls = (Array.isArray(message.content) ? message.content : [])
      .filter((block) => block.type === 'tool_use')
    pending = new Set(calls.map((block) => block.id))
    // Consume all following tool messages until the next non-tool message.
    let j = i + 1
    while (j < messages.length && messages[j].role === 'tool') {
      const blocks = Array.isArray(messages[j].content) ? messages[j].content : []
      for (const block of blocks) {
        if (block.type === 'tool_result' && !pending.delete(block.tool_use_id)) {
          return { ok: false, reason: `${WIRE} (orphan result ${block.tool_use_id})` }
        }
      }
      j += 1
    }
    if (pending.size > 0) {
      return { ok: false, reason: `${WIRE} (unconsumed tool_use: ${[...pending].join(',')})` }
    }
    i = j - 1
  }
  return { ok: true }
}

// --- message factories mirroring dsh-llm createMessage shapes ---
const assistantWithToolUse = (id) => ({
  role: 'assistant', id: `a-${id}`,
  content: [{ type: 'tool_use', id, name: 'pwsh', input: {} }],
})
const toolResult = (id, text = 'result body') => ({
  role: 'tool', id: `t-${id}`, toolCallId: id,
  content: [{ type: 'tool_result', tool_use_id: id }, { type: 'text', text }],
})
const userMsg = (text, id = `u-${Math.random().toString(36).slice(2, 8)}`) => ({
  role: 'user', id, content: [{ type: 'text', text }],
})

const RECEIPT = {
  message: userMsg('[tool-ledger-guard] settlement receipt ... (legacy standalone shape)'),
  text: '[tool-ledger-guard] settlement receipt (回执): ... TO RECOVER: re-send THIS call unchanged ...',
  summary: 'receipt 1 settled-but-unseen: pwsh',
}

let pass = 0
let fail = 0
function check(name, messages) {
  const out = annexReceiptToMessages(messages, RECEIPT)
  const verdict = deepseekPairingValidate(out)
  const before = deepseekPairingValidate(messages)
  // The annex must NEVER WORSEN the verdict:
  //  - before ok  → after MUST be ok (the real regression guard), and
  //  - before bad → after must stay bad for the SAME input reason
  //    (annex cannot resurrect already-lost results — but it must not add
  //     NEW violations like an orphan receipt message).
  const sameOrBetter = verdict.ok || (!before.ok && verdict.reason === before.reason)
  if (before.ok && verdict.ok) { pass += 1; console.log(`PASS ${name}`) }
  else if (!before.ok && sameOrBetter) { pass += 1; console.log(`PASS ${name} (input already invalid; annex made it no worse — same reason)`) }
  else { fail += 1; console.log(`FAIL ${name}: annexed=${JSON.stringify(verdict)} before=${JSON.stringify(before)}`) }
  return out
}

// Shape 1 — healthy tail: tool result last, receipt annexes onto it.
{
  const out = check('healthy: tool result at tail', [
    userMsg('look'),
    assistantWithToolUse('call_a'),
    toolResult('call_a'),
  ])
  const last = out[out.length - 1]
  const stillTool = last.role === 'tool'
  const hasResultBlock = last.content.some((b) => b.type === 'tool_result')
  const hasAnnex = last.content.some((b) => b.type === 'text' && b.text.includes('settlement receipt'))
  if (stillTool && hasResultBlock && hasAnnex) { pass += 1; console.log('PASS annex landed on tool message (role kept, tool_result intact, receipt appended)') }
  else { fail += 1; console.log(`FAIL annex shape: ${JSON.stringify(last).slice(0, 220)}`) }
}

// Shape 2 — frozen-message safety: annex must not mutate the original.
{
  const msgs = [userMsg('look'), assistantWithToolUse('call_b'), toolResult('call_b')]
  const beforeJson = JSON.stringify(msgs)
  annexReceiptToMessages(msgs, RECEIPT)
  if (JSON.stringify(msgs) === beforeJson) { pass += 1; console.log('PASS originals untouched (deep-frozen respected)') }
  else { fail += 1; console.log('FAIL originals mutated') }
}

// Shape 3 — mid-history receipt annex (older tool message earlier in history).
check('mid-history tool message', [
  userMsg('step 1'),
  assistantWithToolUse('call_c'),
  toolResult('call_c'),
  userMsg('step 2'),
  assistantWithToolUse('call_d'),
  toolResult('call_d'),
])

// Shape 4 — user-message-only history: v2.1.13 standalone tail append
// (#280-A: receipts must never be spliced into user-visible messages).
{
  const msgs = [userMsg('hello'), userMsg('second')]
  const out = annexReceiptToMessages(msgs, RECEIPT)
  const v = deepseekPairingValidate(out)
  const last = out[out.length - 1]
  if (v.ok && out.length === msgs.length + 1 && last === RECEIPT.message && out[0] === msgs[0] && out[1] === msgs[1]) {
    pass += 1; console.log('PASS path 2: standalone tail append, user messages untouched')
  } else { fail += 1; console.log(`FAIL path 2: ${JSON.stringify(v)} ${JSON.stringify(last).slice(0, 200)}`) }
}

// Shape 5 — degenerate empty history: path 3 standalone fallback.
{
  const out = annexReceiptToMessages([], RECEIPT)
  const v = deepseekPairingValidate(out)
  if (v.ok && out.length === 1 && out[0].role === 'user') { pass += 1; console.log('PASS path 3: standalone fallback on empty history') }
  else { fail += 1; console.log(`FAIL path 3: ${JSON.stringify(v)}`) }
}

// Shape 6 — regression: v2.1.1 standalone-append shape MUST fail the validator
// (proves the validator is the real discriminator and our fix is what changed).
{
  const msgs = [userMsg('请看下这个文件'), assistantWithToolUse('call_9a9ef5e0')]
  const v2_1_1 = deepseekPairingValidate([...msgs, RECEIPT.message])
  if (!v2_1_1.ok) { pass += 1; console.log('PASS regression: v2.1.1 standalone receipt trips the validator (expected)') }
  else { fail += 1; console.log('FAIL regression: validator did NOT trip on standalone receipt — validator model wrong') }
}

console.log(`\n${pass + fail} checks: ${pass} pass, ${fail} fail`)
process.exit(fail > 0 ? 1 : 0)
