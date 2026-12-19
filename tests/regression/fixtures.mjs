// Shared message/session fixtures and clean-view tripwires used by the
// watchdog and receipt suites.
// Every helper below is exported for the suite parts.
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'

/** Fake user-role message shaped like dsh-llm's persisted UserMessage. */
export function fakeUserMessage(id, text) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

/** Fake tool-role result message; the toolCallId is what receipt pairing reads. */
export function fakeToolResult(callId, text, isError = false) {
  return {
    id: `tool_${callId}`, role: 'tool', toolCallId: callId,
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text }], source: { kind: 'tool', callId },
  }
}

/** Fake assistant message carrying arbitrary blocks (tool_use included). */
export function fakeAssistantMessage(id, blocks) {
  return { id, role: 'assistant', content: blocks, source: { provider: 'test', model: 'test-model' } }
}

/** A plausible tool_use content block. */
export function fakeToolUseBlock(callId, name, args) {
  return { type: 'tool_use', id: callId, name, input: args }
}

/**
 * v2.1.2 contract — receipts are ANNEXED text blocks inside existing messages
 * (last tool message → last user message → standalone fallback), never a
 * standalone injected message. Collect every receipt-bearing text block plus
 * its host message from a decision's outgoing array.
 */
export function findReceiptBlocks(decision) {
  const found = []
  for (const m of decision?.messages ?? []) {
    if (!Array.isArray(m?.content)) continue
    for (const block of m.content) {
      if (block?.type === 'text' && typeof block.text === 'string'
        && block.text.includes('[tlg-receipt:')) {
        found.push({ message: m, block })
      }
    }
  }
  return found
}

/**
 * Clean-view contract (docs/CLEAN-VIEW-WATCHDOG.md): none of the watchdog
 * infrastructure narratives may ever reach the model context — receipts,
 * missing-item lists, resend coaching, retry counters, protocol-check or
 * transport-fault wording, unavailable-seam notices. Scans every outgoing
 * message's text blocks; returns the list of hits (empty = clean).
 */
const WATCHDOG_NARRATIVE_NEEDLES = [
  'settled-but-unseen', '[tlg-receipt:', 'settlement receipt', 'TO RECOVER',
  're-send THIS call', 'reconcile with', 'missing from the history',
  'UNAVAILABLE', 'protocol check', 'delivery loss',
]
export function findWatchdogNarratives(decision) {
  const hits = []
  for (const m of decision?.messages ?? []) {
    const text = Array.isArray(m?.content)
      ? m.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
      : (typeof m?.text === 'string' ? m.text : '')
    for (const needle of WATCHDOG_NARRATIVE_NEEDLES) {
      if (text.includes(needle)) hits.push(`${needle} @ ${m?.source?.form ?? m?.role}`)
    }
  }
  return hits
}

/**
 * Tripwire — collect any tool-role silent-repair message in a decision's
 * delta. The v3.2.0 P0 fix removed the repair writer (the loop persists delta
 * messages verbatim as user/message events, so a tool-role message there breaks
 * restart/resume/fork validation); every surviving assertion using this helper
 * is a negative one: the count must stay 0 forever.
 */
export function findSilentRepairs(decision) {
  const found = []
  for (const m of decision?.messages ?? []) {
    if (m?.role === 'tool' && m?.source?.form === 'silent-repair') found.push(m)
  }
  return found
}

/**
 * Decision messages ADDED beyond the input delta — the seam's own fresh
 * output (repairs, notices). Persisted history riding the delta (e.g. an
 * earlier repair already admitted to the session) is excluded by identity.
 */
export function freshMessages(decision, inputMessages) {
  const input = new Set(inputMessages)
  return (decision?.messages ?? []).filter(m => !input.has(m))
}

/**
 * A minimal in-memory session faithful to the two APIs the receipt check
 * reads: deriveMessages() (what the model sees, from the surface node list)
 * and snapshotEvents() (what really happened, the committed log). `surface:
 * false` on append persists the event WITHOUT a surface node — the lost-turn
 * gap Feature A targets. replace(start, end) mirrors a compaction replace:
 * one user/message event carrying surfaceOp {op:'replace',startSeq,endSeq},
 * both shadowing the range in the fold AND dropping the nodes from derive.
 */
export function makeFakeSession() {
  const events = []
  const nodes = []
  let nextSeq = 0
  const SURFACE_TYPES = new Set(['user/message', 'assistant/message', 'system/message', 'developer/message', 'tool/result'])
  const deriveOne = (event) => {
    if (!event) return null
    // Real DSH shapes: user/message event data IS the UserMessage; tool/result
    // and assistant/message wrap the message ({turn, step, message}).
    switch (event.type) {
      case 'user/message': return event.data
      case 'tool/result': return event.data?.message ?? null
      case 'assistant/message': {
        const message = event.data?.message
        return message !== undefined && message !== null && message.content?.length > 0 ? message : null
      }
      default: return null
    }
  }
  return {
    id: 'fake-session',
    events,
    nodes,
    append(type, data, extra = {}) {
      const seq = nextSeq++
      events.push({ type, seq, time: Date.now(), data, ...extra })
      if (SURFACE_TYPES.has(type) && extra.surface !== false) nodes.push(seq)
      return seq
    },
    replace(startSeq, endSeq, summaryText) {
      const seq = nextSeq++
      events.push({
        type: 'user/message', seq, time: Date.now(),
        data: fakeUserMessage(`summary_${seq}`, summaryText ?? '(compacted summary)'),
        surfaceOp: { op: 'replace', startSeq, endSeq },
      })
      for (let i = nodes.length - 1; i >= 0; i--) {
        if (nodes[i] >= startSeq && nodes[i] <= endSeq) nodes.splice(i, 1)
      }
      nodes.push(seq)
      return seq
    },
    deriveMessages() {
      const out = []
      for (const seq of nodes) {
        const event = events.find(candidate => candidate.seq === seq)
        const message = deriveOne(event)
        if (message) out.push(message)
      }
      return out
    },
    snapshotEvents() { return [...events] },
  }
}

/** Run the registered agent/pre-step listeners as a faithful cordis waterfall. */
export async function runPreStep(ctx, payload, defaultDecision) {
  const listeners = ctx.listeners.get('agent/pre-step') ?? []
  const call = async (index) => {
    if (index >= listeners.length) return defaultDecision
    return listeners[index](payload, async () => call(index + 1))
  }
  return call(0)
}

/**
 * v3.6.1 — drive the plugin's llm/stream entry exactly as the loop does once
 * it has assembled the final request. The outer listener is the marker
 * stripper (always mounted), which runs the final-request watchdog before
 * wrapping the stream; only the invocation is needed to observe gaps.
 */
export function triggerFinalWatch(ctx, messages, sessionId = 'fake-session') {
  const listeners = ctx.listeners?.get('llm/stream') ?? []
  if (listeners.length === 0) return
  const options = markAgentLoopRequest({
    provider: 'test', model: 'test-model', messages, sessionId,
  })
  listeners[0](options, async function* () {})
}
