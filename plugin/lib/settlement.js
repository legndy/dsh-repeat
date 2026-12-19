import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { canonicalizeArguments } from './signature.js'

/** Preview head of canonical arguments for notices. */
export function previewArguments(canonical, cap) {
  if (canonical.length <= cap) return canonical
  return `${canonical.slice(0, cap)}… (+${canonical.length - cap} more chars)`
}

/**
 * v2.1.1 — flatten a persisted tool result message into one text string
 * (content blocks joined with \n). Used to detect card-answer payloads in a
 * settlement so the receipt can carry the USER'S ACTUAL CHOICE when a card's
 * result was lost (the whole point of a card is a handful of chosen labels —
 * summary-only would leave the model knowing a card HAD been answered but not
 * what the user chose). Never throws: an unreadable result flattens to ''.
 */
function flattenResultText(message) {
  try {
    const blocks = Array.isArray(message?.content) ? message.content : []
    return blocks
      .map(block => block !== null && typeof block === 'object' && typeof block.text === 'string'
        ? block.text
        : '')
      .join('\n')
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------
// Feature A (v2.0.0) — universal settlement receipt (通用结算回执)
// Pure fold + receipt builder, exported for the regression tests.
// ---------------------------------------------------------------------------

/**
 * Fold the persisted session event stream into the settlement ledger the
 * receipt check reads. Pure and stateless: every final request re-derives this
 * from `session.snapshotEvents()` (the watchdog checks it at llm/stream),
 * so the fold is restart-safe and needs no in-memory bookkeeping. The fold
 * answers five questions:
 *   calls          — every `tool/call` (callId → {name, arguments, seq, time});
 *   settled        — every settled outcome (callId → {seq, time, isError}),
 *                    paired via the result message's `toolCallId`, the same
 *                    pairing the native P0 guarantee uses; card answers are
 *                    settled tool results like any other — the mechanism
 *                    hardcodes no tool names (the genericity acceptance point);
 *   userMessages   — persisted USER steer messages (id → {seq, time}); the
 *                    plugin's own receipts and other producer-injected user
 *                    messages are out of scope;
 *   receiptedCallIds / receiptedMessageIds — ids already named by an earlier
 *                    receipt, parsed from the [tlg-receipt:*] markers any
 *                    persisted message carries (legacy sessions persist
 *                    receipts as user messages; the current clean-view
 *                    plugin logs receipts operator-side only, so fresh
 *                    sessions fold empty sets here and the wedge-escalation
 *                    path stays dormant — retained for the pure builder's
 *                    contract and old-session monitoring);
 *   shadowedSeqs   — event seqs removed from the model surface by a
 *                    compaction `replace` op. A settlement shadowed by
 *                    compaction is intentionally absent from the prefix —
 *                    history management, not a lost result — and must never
 *                    be reported.
 */
/**
 * v2.1.2 (P3) — one-line pure-count summary of a settled result, for receipt
 * items. Answers verification-class questions ("did it run? how big?") with
 * zero content leakage. Heuristics over the flattened result text: exit-code
 * markers, line counts, byte counts, match counts. Bounded to ~48 chars.
 */
function resultCountSummary(flat, isError) {
  const text = typeof flat === 'string' ? flat : ''
  const parts = []
  const exit = text.match(/\[exit code:\s*(-?\d+)\]/)
  parts.push(exit !== null ? `exit ${exit[1]}` : (isError ? 'exit ?' : 'ok'))
  const matches = text.match(/Found (\d+) matches/)
  if (matches !== null) parts.push(`${matches[1]} matches`)
  const lines = text.length > 0 ? text.split('\n').length : 0
  parts.push(`${lines}L`)
  const chars = text.length
  if (chars > 0) parts.push(`${chars}ch`)
  return parts.join(', ').slice(0, 48)
}

/**
 * v2.1.2 (P3) — format the counts as a receipt-item suffix (" | counts: ...").
 */
function resultCountSuffix(counts) {
  return typeof counts === 'string' && counts.length > 0 ? ` | counts: ${counts}` : ''
}

/**
 * v2.1.2 (P4) — receipts naming a subagent launch gain a one-line hint: the
 * completion notice rides the MESSAGE channel (which survives result-loss
 * wedges), and a runaway subagent is stopped via send_message — job_kill
 * needs a job_id the launch result (eaten) would have carried.
 */
function subagentHintSuffix(name) {
  return typeof name === 'string' && name.length > 0
    ? ` | hint: completion notice arrives via message channel; stop it via send_message(${name})`
    : ' | hint: completion notice arrives via message channel; stop via send_message'
}

/**
 * v2.1.2 (P5) — replay banner freshness note. C34 already breaks cached
 * replay when the target mtime changed; the banner just never SAID so.
 */
export function freshnessNote(entry) {
  if (entry?.targetPath === undefined) return ''
  return ` freshness verified: ${entry.targetPath} unchanged since capture.`
}

// v2.1.7 — replay-banner strip for escalation bodies. Replay-served outcomes
// are recorded as tool/result events with the banner stamped in front, so
// the fold's bodyPreview would otherwise spend its ~730-char budget on
// banner text (WEDGE-EVIDENCE-20261208). The slim v2.1.7 banner ends with
// the terminal marker ">> outcome:"; strip it here so escalation bodies
// carry outcome content only. Bannerless text passes through unchanged.
function stripReplayBanner(text) {
  const marker = '>> outcome: '
  if (typeof text === 'string' && (text.startsWith('[tool-ledger-guard] replayed:') || text.startsWith('[tool-ledger-guard] answered-replay:'))) {
    const at = text.indexOf(marker)
    if (at !== -1) return text.slice(at + marker.length)
  }
  return text
}
function bodyPreviewOf(rawText, receiptBodyChars) {
  const body = stripReplayBanner(rawText)
  if (body.length === 0) return undefined
  return body.length > receiptBodyChars
    ? body.slice(0, receiptBodyChars - 70) + ' …[truncated: ' + (receiptBodyChars - 70) + '/' + body.length + ' chars — re-issue compressed or targeted]'
    : body
}

// v2.1.8 — escalation aging exit: count how many PRIOR settlement receipts
// in the prefix already escalated this callId into a receipt render.
// Escalated renders are the only receipt items carrying the replay
// banner's original_call_id field, so a receipt-shaped prefix message
// counts at most once per callId no matter how often the same receipt
// lists the item. Pure prefix derivation — no new persistent state
// (design locks §4/§7).
export const ESCALATION_AGING_LIMIT = 3
function countPriorEscalationRenders(prefix, callId) {
  if (!Array.isArray(prefix)) return 0
  const needle = `original_call_id: ${callId}`
  let count = 0
  for (const message of prefix) {
    if (message === null || typeof message !== 'object') continue
    let text = ''
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part !== null && typeof part === 'object' && typeof part.text === 'string') text += part.text + '\n'
      }
    } else if (typeof message.text === 'string') {
      text = message.text
    }
    if (text.length === 0) continue
    if (!text.includes('[tool-ledger-guard] settlement receipt')) continue
    if (text.includes(needle)) count += 1
  }
  return count
}
// v2.1.9 — wire-loss result recovery: bounded full-body lookup by callId
// for the dsh-llm-deepseek pairing-failure hook (P2). Derived from the
// event stream at lookup time — zero new persistent state (same derivation
// philosophy as the v2.1.8 aging counter). Bounded: single body capped at
// BODY_FULL_LIMIT chars with a truncation marker; never enters receipts
// (recovery-path only). Newest matching result wins (idempotent resends).
const BODY_FULL_LIMIT = 32768
function flattenResultContent(content) {
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const part of content) {
    if (part !== null && typeof part === 'object' && typeof part.text === 'string') {
      text += (text === '' ? '' : '\n') + part.text
    }
  }
  return text
}
export function publishSessionToRecoverySlot(session) {
  const slot = globalThis.__dshWireResultRecovery
  if (slot !== undefined && typeof slot === 'object') slot.session = session
}
export function lookupRecoveredResult(session, callId) {
  const miss = { found: false }
  if (typeof callId !== 'string' || callId === '') return miss
  let events
  try {
    events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : undefined
  } catch {
    return miss
  }
  if (!Array.isArray(events)) return miss
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event === null || typeof event !== 'object' || event.type !== 'tool/result') continue
    const message = event.data?.message
    const id = message?.toolCallId ?? message?.tool_call_id
    if (id !== callId) continue
    const body = flattenResultContent(message.content)
    if (body.length === 0) return miss
    const capped = body.length > BODY_FULL_LIMIT
    return {
      found: true,
      kind: 'result',
      isError: message.isError === true,
      bodyFull: capped ? body.slice(0, BODY_FULL_LIMIT) + ' …[recovery-truncated at ' + BODY_FULL_LIMIT + '/' + body.length + ' chars]' : body,
      capped,
    }
  }
  return miss
}
export function foldSessionLedger(events, options = {}) {
  // v2.1.2 — receiptBodyChars bounds card-answer bodies carried in receipts
  // (default 800; the fold stays a pure function — knob passed by the caller).
  const receiptBodyChars = Number.isInteger(options.receiptBodyChars)
    ? options.receiptBodyChars
    : 4096
  const calls = new Map()
  const settled = new Map()
  const userMessages = new Map()
  const receiptedCallIds = new Set()
  const receiptedMessageIds = new Set()
  const shadowedSeqs = new Set()
  // v2.1.12 — per-callId count of BODY carriages already present in history
  // (receipt lines tagged "body delivered this receipt"). The builder's
  // repeat-cap gate reads this: past two carriages, stop re-embedding.
  const bodyCarriedCounts = new Map()
  if (!Array.isArray(events)) {
    return { calls, settled, userMessages, receiptedCallIds, receiptedMessageIds, shadowedSeqs, bodyCarriedCounts }
  }
  const markerPattern = /\[tlg-receipt:(call|msg):([^\]]+)\]/g
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    const op = event.surfaceOp
    if (op !== undefined && op !== null && typeof op === 'object' && op.op === 'replace') {
      const start = Number(op.startSeq)
      const end = Number(op.endSeq)
      if (Number.isInteger(start) && Number.isInteger(end)) {
        for (let seq = start; seq <= end; seq++) shadowedSeqs.add(seq)
      }
    }
    const data = event.data
    if (data === null || typeof data !== 'object') continue
    if (event.type === 'tool/call') {
      if (typeof data.callId === 'string' && data.callId.length > 0 && typeof data.name === 'string') {
        calls.set(data.callId, {
          callId: data.callId,
          name: data.name,
          arguments: typeof data.arguments === 'string' ? data.arguments : '',
          seq: event.seq,
          time: event.time,
        })
      }
    } else if (event.type === 'tool/result') {
      const message = data.message
      const callId = message !== null && typeof message === 'object'
        ? (message.toolCallId ?? message.tool_call_id)
        : undefined
      if (typeof callId === 'string' && callId.length > 0) {
        const flat = flattenResultText(message)
        settled.set(callId, {
          seq: event.seq, time: event.time, isError: message.isError === true,
          // v2.1.2 (P3, replay-guard-ux-feedback-20261207): receipts used to
          // carry zero result information ("funeral notice without the body"),
          // forcing a resend for every verification-class call. A one-line
          // count summary (exit/lines/bytes) answers most of those without
          // any resend. Pure counts — no content leakage, keeps the
          // summary-only promise.
          resultCounts: resultCountSummary(flat, message.isError === true),
          // v2.1.2 — the v2.1.1 sniff (`flat.includes('answers')`) was too
          // loose: ANY result containing the bare substring "answers" (e.g. a
          // grep over source that mentions card answers) dragged its FULL body
          // into the receipt — up to ~9.7KB of accidental leakage
          // (WEDGE-CASE-20261207 05:40). v2.1.2 first gate: the JSON-shaped
          // `"answers":` KEY. v2.1.2 second gate (the 06:31 live leak: a READ
          // of regression.mjs itself matched the key — test code IS JSON-shaped
          // prose): a REAL card answer is a handful of chosen labels — never
          // more than a few hundred chars. Anything longer is a source file,
          // not a user's decision: cap hard and skip capture above the bound.
          answerText: flat.length <= 400 && /"answers"\s*:/.test(flat)
            ? flat.slice(0, receiptBodyChars)
            : undefined,
          // v2.1.4 (blind-test lesson, damo-trial/minesweeper-dev): during a
          // wedge, NON-card results (reads, greps) carry counts only, so the
          // model must play recovery games (resend gymnastics) to get content
          // back — cognitive load the feedback doc asked us to remove. When
          // the wedge signal fires (the same call was ALREADY receipted once
          // and is missing AGAIN — i.e. the model re-sent per the receipt and
          // the resend was eaten too), escalate: annex a bounded body preview
          // so the content arrives through the message channel directly.
          // Store the truncated preview now; the ESCALATION decision happens
          // at receipt-build time (buildSettlementReceipt checks
          // receiptedCallIds), keeping the fold pure.
          // v2.1.7 — strip the replay banner (if any) before capping, so
          // escalation bodies spend their budget on outcome content.
          bodyPreview: bodyPreviewOf(flat, receiptBodyChars),
        })
      }
    } else if (event.type === 'user/message') {
      const source = data.source
      const kind = source !== null && typeof source === 'object' ? source.kind : undefined
      // v2.1.2 — marker harvest is NO LONGER source-gated. Receipts used to
      // be standalone tool-ledger-guard messages; v2.1.2 annexes them into
      // the host user/tool message, whose source is the ORIGINAL producer
      // ('user'/'tool'). Harvest marker text blocks from EVERY user/message
      // event regardless of source — the [tlg-receipt:*] marker string is
      // unforgeable-enough (a randomUUID call id) and dedup only skips
      // re-reporting, so a forged marker at worst silences a receipt.
      const blocks = Array.isArray(data.content) ? data.content : []
      for (const block of blocks) {
        if (block === null || typeof block !== 'object' || block.type !== 'text'
          || typeof block.text !== 'string' || !block.text.includes('[tlg-receipt:')) continue
        for (const match of block.text.matchAll(markerPattern)) {
          if (match[1] === 'call') receiptedCallIds.add(match[2])
          else receiptedMessageIds.add(match[2])
        }
        // v2.1.12 — repeat-cap carriage counting: the "body delivered this
        // receipt" tag shares the line with the call marker it belongs to,
        // so count delivered-body lines per callId. Fold-time counting sees
        // ALL history (compaction-proof), unlike prefix-text scans. A stray
        // identical tag inside a carried body would at worst cap an
        // unrelated callId's future carriages — same acceptable risk class
        // as the forged-marker note above.
        for (const line of block.text.split('\n')) {
          if (!line.includes('body delivered this receipt')) continue
          for (const match of line.matchAll(markerPattern)) {
            if (match[1] === 'call') bodyCarriedCounts.set(match[2], (bodyCarriedCounts.get(match[2]) || 0) + 1)
          }
        }
      }
      if (kind !== 'tool-ledger-guard' && typeof data.id === 'string' && data.id.length > 0) {
        // v2.1.11 — data.content is readonly ContentBlock[] (dsh-llm message.d.ts), extract text blocks
        const msgBlocks = Array.isArray(data.content) ? data.content : undefined
        const msgText = msgBlocks
          ? msgBlocks.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join(' ')
          : (typeof data.content === 'string' ? data.content : (typeof data.text === 'string' ? data.text : undefined))
        const msgContent = typeof msgText === 'string' && msgText.length > 0 ? msgText : undefined
        userMessages.set(data.id, { id: data.id, seq: event.seq, time: event.time, content: msgContent })
      }
    }
  }
  return { calls, settled, userMessages, receiptedCallIds, receiptedMessageIds, shadowedSeqs, bodyCarriedCounts }
}

const RECEIPT_SUMMARY_MAX_CHARS = 120

/** Bound a receipt's one-line notice summary, mirroring dsh-llm's notice bound. */
function boundReceiptSummary(summary) {
  return summary.length <= RECEIPT_SUMMARY_MAX_CHARS
    ? summary
    : `${summary.slice(0, RECEIPT_SUMMARY_MAX_CHARS - 1)}…`
}

export function receiptTimeIso(time) {
  return Number.isFinite(time) ? new Date(time).toISOString() : 'unknown'
}

/**
 * Diff the model-visible prefix against the settled event stream and build
 * the receipt. `prefix` is what `session.deriveMessages()` returns (the exact
 * source buildRequest uses); `events` is `session.snapshotEvents()`. Options:
 *   windowMs        — lookback from each settlement; 0 (default) = whole
 *                     session;
 *   maxItems        — at most this many items named in one receipt (the most
 *                     recent ones, in log order);
 *   argsPreviewChars— canonical-arguments echo cap per item;
 *   now             — evaluation clock (defaults to Date.now(), injectable
 *                     for tests).
 *   headerShown     — v2.1.13 (#280-B): true when the full fixed header was
 *                     already delivered in an earlier receipt this session;
 *                     the receipt then renders items + a one-line pointer.
 * Returns undefined when nothing is missing (zero-injection zero-noise
 * contract). Otherwise { message, items, allItems, ... }: `items` is the
 * maxItems-truncated list rendered into `message`; `allItems` is the full
 * gap list for operator-side accounting (watchdog aging). `message` is a persistent
 * user-message (source kind 'tool-ledger-guard', form 'notice', summary
 * ≤120 chars) whose body names each missing settlement — callId, tool name,
 * arguments preview, settlement time — plus the [tlg-receipt:*] markers the
 * next fold reads back for dedup. Summaries only, never full results.
 */
export function buildSettlementReceipt(prefix, events, options = {}) {
  const windowMs = Number(options.windowMs ?? 0)
  const maxItems = Number.isInteger(options.maxItems) ? options.maxItems : 8
  const argsPreviewChars = Number.isInteger(options.argsPreviewChars) ? options.argsPreviewChars : 300
  const receiptBodyChars = Number.isInteger(options.receiptBodyChars) ? options.receiptBodyChars : 4096
  const hotfixPresent = options.hotfixPresent === true
  // v2.1.13 (#280-B): first-receipt-only full header (see headerLines below).
  const headerShown = options.headerShown === true
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now()
  const ledger = foldSessionLedger(events, { receiptBodyChars: Number.isInteger(options.receiptBodyChars) ? options.receiptBodyChars : 4096 })

  const prefixToolCallIds = new Set()
  const prefixMessageIds = new Set()
  if (Array.isArray(prefix)) {
    for (const message of prefix) {
      if (message === null || typeof message !== 'object') continue
      if (message.role === 'tool' && typeof message.toolCallId === 'string') {
        prefixToolCallIds.add(message.toolCallId)
      }
      if (message.role === 'user' && typeof message.id === 'string') {
        prefixMessageIds.add(message.id)
      }
    }
  }

  const withinWindow = (time) =>
    !(windowMs > 0) || !Number.isFinite(time) || now - time <= windowMs

  const missing = []
  for (const [callId, call] of ledger.calls) {
    const settle = ledger.settled.get(callId)
    if (settle === undefined) continue // unsettled — native pairing owns it
    if (prefixToolCallIds.has(callId)) continue // the model saw it
    // v2.1.4 — WEDGE ESCALATION: if this call was ALREADY receipted once and
    // is STILL missing from the prefix, the model re-sent it per the receipt's
    // own recovery guidance and the resend was eaten too. That is the wedge
    // signal: stop making the model play resend games and carry a bounded
    // body preview through the receipt itself. (The receipted marker no
    // longer skips the item — it ESCALATES it, once, with the body attached;
    // the marker stays in receiptedCallIds so this fires exactly once.)
    const wedgeEscalation = ledger.receiptedCallIds.has(callId)
    if (ledger.shadowedSeqs.has(settle.seq)) continue // compacted on purpose
    if (!wedgeEscalation && !withinWindow(settle.time)) continue
    if (wedgeEscalation && settle.bodyPreview === undefined) continue // nothing useful to escalate with
    // v2.1.8 — aging exit: enough prior receipts have escalated this item;
    // stop re-rendering it into further receipts (ledger and covered-entry
    // semantics untouched; msg items never reach this path).
    if (wedgeEscalation && countPriorEscalationRenders(prefix, callId) >= ESCALATION_AGING_LIMIT) continue
    // v2.1.2 (P4): pull the subagent name out of the launch args for the hint.
    let subagentName
    if (call.name === 'subagent') {
      try {
        const parsed = JSON.parse(call.arguments)
        subagentName = typeof parsed?.name === 'string' ? parsed.name : undefined
      } catch { subagentName = undefined }
    }
    missing.push({ kind: 'call', seq: settle.seq, callId, name: call.name, arguments: call.arguments, isError: settle.isError, time: settle.time, answerText: settle.answerText, resultCounts: settle.resultCounts, subagentName, wedgeEscalation, bodyPreview: wedgeEscalation ? settle.bodyPreview : undefined, coveredByHotfix: hotfixPresent })
  }
  for (const [id, entry] of ledger.userMessages) {
    if (prefixMessageIds.has(id)) continue // the model saw it
    if (ledger.receiptedMessageIds.has(id)) continue // already receipted once
    if (ledger.shadowedSeqs.has(entry.seq)) continue // compacted on purpose
    if (!withinWindow(entry.time)) continue
    missing.push({ kind: 'message', seq: entry.seq, id, time: entry.time, content: entry.content })
  }
  if (missing.length === 0) return undefined

  missing.sort((a, b) => a.seq - b.seq)
  const items = missing.length > maxItems ? missing.slice(missing.length - maxItems) : missing

  const lines = []
  for (const item of items) {
    if (item.kind === 'call') {
      let canonical
      try {
        canonical = canonicalizeArguments(JSON.parse(item.arguments))
      } catch {
        canonical = String(item.arguments ?? '')
      }
      // v2.1.1: a USER-FACING card's settlement carries the user's actual
      // choice — the one result that can NEVER be re-obtained by another call
      // (re-asking re-prompts the user for an answer they already gave).
      const answerSuffix = item.answerText !== undefined
        ? ` | answer: ${previewArguments(item.answerText, argsPreviewChars)}`
        : ''
      // v2.1.2 (P3): one-line pure-count summary — most verification-class
      // calls need no resend at all.
      const countsSuffix = resultCountSuffix(item.resultCounts)
      // v2.1.4 — wedge escalation: when the resend was eaten too, carry the
      // bounded body preview through the receipt (content arrives via the
      // message channel; no resend gymnastics left for the model).
      // v2.1.12 — repeat-cap: two carriages already put the body into
      // history; re-embedding it on every further receipt is the 复读
      // (re-listing) token waste the external review flagged. Past the cap,
      // render metadata only — at-least-once delivery is preserved because
      // the unchanged-replay channel still returns the cached result.
      const bodyCarried = ledger.bodyCarriedCounts.get(item.callId) || 0
      const bodySuffix = item.wedgeEscalation && item.bodyPreview !== undefined && bodyCarried < 2
        ? ` | body: ${previewArguments(item.bodyPreview, receiptBodyChars)}`
        : ''
      // v2.1.2 (P4): subagent launches get a recovery/stop hint (the launch
      // result carrying the handle was itself eaten — the name is all we have).
      const subHint = item.name === 'subagent' ? subagentHintSuffix(item.subagentName) : ''
      // v2.1.6 — restore closure judgment on covered lines (12-08 field test
      // complaint #2): countsSuffix is dropped for covered items, so a
      // non-error covered call gets an explicit ok marker.
      const coveredTag = item.coveredByHotfix ? (item.isError ? ' | coveredByHotfix' : ' | ok | coveredByHotfix') : ''
      // v2.1.6 — escalation items name the already-reported-and-still-missing
      // fact on the line itself (12-08 field test complaint #4: the replay
      // banner is invisible when the replay outcome gets eaten too; the
      // receiptedCallIds marker proves an earlier receipt existed).
      const replayEatenSuffix = item.wedgeEscalation
        ? (bodySuffix
          ? ' | body delivered this receipt'
          : (item.bodyPreview !== undefined
            ? ' | body previously delivered in an earlier receipt — repeat-capped; replay this call unchanged if you still need the result'
            : ' | body never delivered — an earlier receipt for this call did not deliver either; do NOT resend unchanged, ask the user or verify with a materially different call'))
        : ''
      lines.push(`- call ${item.callId} | ${item.name} | args ${previewArguments(canonical, argsPreviewChars)} | settled ${receiptTimeIso(item.time)}${item.isError ? ' | outcome: error' : ''}${item.coveredByHotfix ? '' : countsSuffix}${answerSuffix}${bodySuffix}${subHint}${coveredTag}${replayEatenSuffix} [tlg-receipt:call:${item.callId}]`)
    } else {
      // v2.1.6 — msg items are id/time-only in the ledger (the fold keeps no
      // text): say so instead of letting the model guess (12-08 field test
      // complaint #3).
      if (typeof item.content === 'string' && item.content.length > 0) {
        const shown = item.content.length > 400 ? item.content.slice(0, 400) + ' …[truncated: 400/' + item.content.length + ' chars]' : item.content
        lines.push(`- user message ${item.id} | delivered ${receiptTimeIso(item.time)} | body: ${shown.replace(/\n/g, ' ⏎ ')} [tlg-receipt:msg:${item.id}]`)
      } else {
        lines.push(`- user message ${item.id} | delivered ${receiptTimeIso(item.time)} | content not carried by receipts — if this message mattered, ask the user to restate it [tlg-receipt:msg:${item.id}]`)
      }
    }
  }
  const toolNames = items.filter(item => item.kind === 'call').map(item => item.name)
  const summary = boundReceiptSummary(
    `receipt ${items.length} settled-but-unseen${toolNames.length > 0 ? `: ${toolNames.join(',')}` : ''}`)
  // v2.1.13 (#280-B): the ~700-char fixed header (guard note + collector tip
  // + TO RECOVER guide) renders in full on the FIRST receipt of a session
  // only; later receipts carry the items plus a one-line pointer. headerFull
  // on the return lets the caller mark the flag only when a receipt that
  // carried the full header actually reached the wire.
  // v3.1.0 (#307): a receipt whose items are ALL user messages gets its own
  // guide — a user message is never model-resendable, so the re-send/NOEMIT
  // coaching is noise there (the #306 false positives were exactly such
  // msg-only receipts in zero-tool-call chats).
  const msgOnly = items.length > 0 && items.every((item) => item.kind === 'message')
  const callGuideFull = [
    '[tool-ledger-guard] settlement receipt (回执): the following settled item(s) really happened,',
    'but their results are missing from the history you can see — reconcile with them first.',
    'Guard note: receipts are active — prefer fewer calls per turn; bodies may arrive one turn late.',
    // v2.1.11 — collector pattern: a cheap read-only call advances the round and flushes pending bodies
    'Collector tip: if the next step depends on missing bodies, fire one cheap READ-ONLY call (e.g. read a small file) — its settlement advances the round and the pending bodies arrive with the next receipt.',
    // v2.1.2 (P2, replay-guard-ux-feedback-20261207): the v2.1.x wording
    // ("obtain it with a materially DIFFERENT targeted call") is EXACTLY
    // BACKWARDS for content recovery — a different-signature call runs FRESH
    // and its result is lost just the same, while the SAME-signature single
    // resend is served inline from the replay cache. bst-code burned ~6 rounds
    // on the old wording (2026-12-07); the guard's own author repeated the
    // mistake the same day. Split the guidance by intent, and teach the
    // receipt-on-resend storm signal.
    'TO RECOVER the missing content: re-send THIS call unchanged, ONE call per',
    'turn — the same-signature replay guard returns the cached result inline',
    // v2.3 (WEDGE-CASE-20261207 #296): the old "channel is wedged: stop
    // retrying" verdict was falsified — a receipt-only resend is model-side
    // NOEMIT (no tool_use emitted), not a delivery failure. Coach the only
    // two proven exits: short message + immediate call, or user compaction.
    '(banner: replayed). If that resend ALSO comes back only as a receipt, the',
    'model is in a NOEMIT episode (it did not emit tool_use — nothing was lost).',
    'Keep the next message SHORT (1-2 sentences) and fire the call immediately;',
    'if it persists, ask the user to compact the session (compaction resets it).',
    'To re-verify LATEST on-disk/world state instead, use a materially different',
    'call. Judge success by outcome markers, never by "no result = failed".',
    'This receipt does not remove or block anything — your history simply lacks these items.',
  ]
  const headerLines = msgOnly
    ? (headerShown
      ? ['[tool-ledger-guard] settlement receipt (回执): user message(s) below settled into the session but are missing from the history you can see — the model cannot re-send user messages; if one mattered, ask the user to restate it.']
      : [
      '[tool-ledger-guard] settlement receipt (回执): the following user message(s) really happened,',
      'but they are missing from the history you can see — reconcile with them first.',
      // v3.1.0 (#307): msg-only receipts never coach a re-send — a user
      // message cannot be re-issued by the model; the only honest recovery
      // is a user restatement.
      'A user message cannot be re-sent by the model — if one mattered, ask the user to restate it.',
      'This receipt does not remove or block anything — your history simply lacks these items.',
      ])
    : (headerShown
      ? ['[tool-ledger-guard] settlement receipt (回执): the full recovery guide came with an earlier receipt this session — reconcile the items below; to recover a missing body re-send THAT call unchanged (same-signature replay returns it inline).']
      : callGuideFull)
  const text = [...headerLines, ...lines].join('\n')
  // v2.1.5 — coveredByHotfix: an all-covered receipt (plain tool-result gaps,
  // none escalating) collapses to a two-line preamble; full preamble otherwise.
  const allCovered = items.length > 0 && items.every((item) => item.coveredByHotfix && !item.wedgeEscalation)
  const coveredText = allCovered
  	? '[tool-ledger-guard] receipt: ' + items.length + ' settled tool result(s) missing — dsh-pairing-hotfix placeholders cover them on the wire.\nTo recover: re-send THIS call unchanged — same-signature replay returns the cached result inline (not re-executed); to re-verify latest state use a materially different call. Judge by outcome markers.\n' + lines.join('\n')
  	: text
  const message = createUserMessage({
    content: [{ type: 'text', text: coveredText }],
    source: { kind: 'tool-ledger-guard', form: 'notice', summary },
  })
  // v2.1.2 (WEDGE-CASE-20261207): the receipt message is NO LONGER appended
  // as a standalone message. dsh-llm-deepseek/lib/index.js:1758-1768 rebuilds
  // a `pending` tool_use-id Set at every assistant message and throws
  // LlmError("DeepSeek Messages tool calls need immediate results") when a
  // tool_result cannot delete its id from the latest assistant's pending set
  // (or when pending is left non-empty). A user-role receipt wedged between
  // assistant(tool_use) and the tool(result) messages — or appended after a
  // dangling assistant(tool_use) whose result was lost — trips that validator
  // on EVERY subsequent request; the loop's failure path then strips tool
  // results from the history and the session goes tool-result-blind with
  // self-locking persistence (WEDGE-CASE-20261207, verdict 14:13).
  // Instead we return the bare text + summary; the caller annexes it onto the
  // last tool-role message, or appends it standalone at the tail when the
  // pairing check proves that safe (v2.1.13 — no user-message merging).
  return { message, items, allItems: missing, text, summary, headerFull: !headerShown && !allCovered }
}

// ---------------------------------------------------------------------------
// Clean view (docs/CLEAN-VIEW-WATCHDOG.md) — gap handling is operator-side
// only. The former silent-repair writer (collectSilentRepairs) is REMOVED:
// it appended tool-role messages into the pre-step delta, and dsh-agent-loop
// admits every delta message verbatim as a `user/message` session event
// (agent.ts firstAttempt admission), so each repair landed on disk as a
// role-illegal user message that the real DSH seed/load validation rejects
// (assertMessageEventShape: "user/message ... must have role \"user\"") —
// restart, resume and fork all failed (P0). On real rc.3 the branch was also
// unreachable: every appendable tool/result carries surfaceOp ('append' is
// mandatory), so a settled result is always in deriveMessages unless a
// compaction replace shadowed it (already excluded) — and a log whose
// tool/result lacks the marker cannot even be restored. Gaps now age in the
// operator log only (ESCALATION_AGING_LIMIT), per the sanctioned disable
// documented in docs/CLEAN-VIEW-WATCHDOG.md. If a future node re-opens an
// in-context repair, the legal write shape is a `tool/result` event appended
// to the session with the ORIGINAL call's turn/step, message.source.callId
// === message.toolCallId, surfaceOp 'append' and sourceEventSeqs [callSeq]
// (the dsh-tools BatchSettlement.commit shape).
// ---------------------------------------------------------------------------

/**
 * Walk one outgoing message array exactly like the wire pairing validator
 * (dsh-llm-deepseek lib/index.js:1757-1775): `pending` is reassigned
 * wholesale at every assistant message and each later tool result deletes
 * its id. The returned set is what is still unanswered at the END of the
 * array — appending real results for exactly these ids is pairing-safe
 * (the validator's pending set drains to empty), while results for ids
 * outside it would be orphan deletions. Shared by historyToolPairingSafe.
 */
export function tailPendingToolCallIds(messages) {
  const pending = new Set()
  if (!Array.isArray(messages)) return pending
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    if (message.role === 'assistant') {
      pending.clear()
      const blocks = Array.isArray(message.content) ? message.content : []
      for (const block of blocks) {
        if (block?.type === 'tool_use' && typeof block.id === 'string' && block.id.length > 0) {
          pending.add(block.id)
        }
      }
      continue
    }
    if (typeof message.toolCallId === 'string' && message.toolCallId.length > 0) {
      pending.delete(message.toolCallId)
    }
    const blocks = Array.isArray(message.content) ? message.content : []
    for (const block of blocks) {
      if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        pending.delete(block.tool_use_id)
      }
    }
  }
  return pending
}

// ---------------------------------------------------------------------------
// v2.1.2 receipt annexing (WEDGE-CASE-20261207) — pairing-safe injection
// ---------------------------------------------------------------------------

/**
 * Annex a receipt text onto the outgoing message array WITHOUT inserting a
 * new message, so the assistant(tool_use) ↔ tool(result) adjacency that
 * dsh-llm-deepseek's pairing validator requires is never disturbed.
 *
 * Priority order (v2.1.13):
 *  1. Append a text block to the LAST tool-role message (role === 'tool').
 *     Semantics: a continuation of tool output — the model reads it as a
 *     footnote on the result block, never as user speech. The tool_result
 *     block itself is untouched, so the pairing validator sees exactly the
 *     same tool_use/tool_result ids as before.
 *  2. Else — NO user-message merging anymore (v2.1.13, #280-A: receipts were
 *     visibly splicing into the user's own typed messages). Append the
 *     receipt as a standalone tail message, but ONLY when every tool_use in
 *     the history already has its tool result (historyToolPairingSafe,
 *     mirroring dsh-llm-deepseek lib/index.js:1757-1775). A dangling
 *     assistant(tool_use) would put the receipt between tool_use and its
 *     result — the 12-07 wedge shape — so the annex is SKIPPED for that
 *     round: the caller logs the skip, the fold keeps the items pending,
 *     and the next receipt re-reports them. Fail-safe, never fail-unsafe.
 *
 * Messages are deep-frozen (createMessage → deepFreeze), so annexing clones
 * the target message shallowly and replaces its content array (path 1) or
 * appends (path 2). Skipping returns the SAME array reference, so the caller
 * can detect the skip by identity.
 *
 * @param {Array} messages - the outgoing decision.messages array (read-only).
 * @param {{message: object, text: string, summary: string}} receipt - from
 *   buildSettlementReceipt (message used by the path-2 standalone append).
 * @returns {Array} a NEW array with the receipt annexed, or the ORIGINAL
 *   array reference when the annex is skipped (v2.1.13 pairing-unsafe tail).
 */
export function annexReceiptToMessages(messages, receipt) {
  if (!Array.isArray(messages)) return messages
  const text = typeof receipt?.text === 'string' ? receipt.text : ''
  if (text.length === 0) return messages

  // Path 1: last tool-role message.
  let toolIndex = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'tool') { toolIndex = i; break }
  }
  if (toolIndex >= 0) {
    const target = messages[toolIndex]
    const baseContent = Array.isArray(target.content) ? target.content : [{ type: 'text', text: String(target.content ?? '') }]
    const annexed = {
      ...target,
      content: [...baseContent, { type: 'text', text }],
    }
    const out = messages.slice()
    out[toolIndex] = annexed
    return out
  }

  // Path 2 (v2.1.13 — user-message merging is FORBIDDEN): receipts must
  // never be spliced into user-visible messages (#280-A, 2026-12-16 user
  // feedback — the wedged channel made receipts annex into the user's own
  // typed messages every round). Standalone tail append, but only when the
  // history still passes the wire pairing validator with one more message:
  // every tool_use has its tool result. On a dangling assistant(tool_use)
  // the receipt would sit between tool_use and its (future) result — the
  // exact 12-07 wedge shape — so skip: return the input array unchanged;
  // dedup keeps the items pending and the next receipt re-reports them.
  if (historyToolPairingSafe(messages)) {
    return [...messages, receipt.message]
  }
  return messages
}

/**
 * v2.1.13 (#280-A): mirror dsh-llm-deepseek's wire pairing validator closely
 * enough to refuse annexing into unsafe histories (lib/index.js:1757-1775 —
 * the pending set is reassigned wholesale at every assistant message and each
 * id must be deleted by a later tool result before the request leaves; a
 * non-empty pending set throws LlmError, the loop strips tool results and the
 * session goes tool-result-blind). Safe ⇔ every tool_use in the history is
 * answered by a later result — then a standalone tail message cannot sit
 * between any tool_use and its result.
 */
function historyToolPairingSafe(messages) {
  return tailPendingToolCallIds(messages).size === 0
}
