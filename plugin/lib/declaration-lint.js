import { appendFileSync, mkdirSync } from 'node:fs'
import { join as pathJoin } from 'node:path'
import { homedir as osHomedir } from 'node:os'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

/**
 * Stable tag for an agent object in logs and activity records.
 * Shared by the stream/lint helpers below and the assembly in ../index.js.
 */
export function agentTag(agent) {
  return typeof agent?.id === 'string' ? agent.id : 'agent'
}

// ---------------------------------------------------------------------------
// Feature G (v2.2.1) — declaration stream observability (SEND-SIDE-20261217)
// Five-silence classifier (component A), declaration-tail lint with steered
// continuation (component B), persistent pre-step notice (component C).
// All helpers are exported pure-first so tests/declaration-lint.test.mjs can
// exercise them without a harness context.
// ---------------------------------------------------------------------------

/** Model-visible marker for the persistent Component C notice (dedup key). */
export const DECLARATION_NOTICE_MARKER = '[tlg-declaration-notice]'

/** Component C — the ONE persistent pre-step discipline line. */
export const DECLARATION_NOTICE_TEXT = '[tlg-declaration-notice] 勿以未兑现的宣告收尾：宣告后要么紧跟 tool_use 调用，要么把宣告改成陈述句。'

/**
 * Component B — the steered continuation reminder (autoNudge). Clean view:
 * neutral advancement only — it must not report the previous round's check
 * result ("你上一轮宣告了…但未发射…"), count attempts, or carry any
 * diagnostic tone; detection stays in the operator log.
 */
export const DECLARATION_NUDGE_TEXT = '[tool-ledger-guard] 继续推进：需要执行动作时请直接发出对应的 tool_use；若无动作需要执行，请以陈述句收尾。'

/** Component B — per-agent rate limit for steered nudges (ms). */
export const DECLARATION_NUDGE_WINDOW_MS = 300000

/** Text accumulation cap per attempt (memory bound; classification needs the tail only). */
const STREAM_TAIL_CHARS = 4000

/** Distinct tool-call id cap per attempt. */
const STREAM_TOOLCALL_ID_CAP = 16

/** Concatenate the text blocks of one message (defensive across shapes). */
export function extractMessageText(message) {
  if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) return ''
  let text = ''
  for (const block of message.content) {
    if (block?.type === 'text' && typeof block.text === 'string') text += block.text
  }
  return text
}

/** Marker-or-source test used for the Component C dedup (mechanism-self-healing). */
export function isDeclarationNoticeMessage(message) {
  if (message === null || typeof message !== 'object') return false
  if (message.source?.form === 'declaration-notice') return true
  return extractMessageText(message).includes(DECLARATION_NOTICE_MARKER)
}

/** Component C — persistent notice user-message (official createUserMessage shape). */
export function buildDeclarationNoticeMessage() {
  return createUserMessage({
    content: [{ type: 'text', text: DECLARATION_NOTICE_TEXT }],
    source: { kind: 'tool-ledger-guard', form: 'declaration-notice', summary: 'persistent declaration-tail discipline' },
  })
}

/** Component B — steered continuation reminder user-message. */
export function buildDeclarationNudgeMessage() {
  return createUserMessage({
    content: [{ type: 'text', text: DECLARATION_NUDGE_TEXT }],
    source: { kind: 'tool-ledger-guard', form: 'declaration-nudge', summary: 'declaration-tail without tool_use' },
  })
}

// Declaration-tail heuristic (WEDGE-CASE #290/#291 shapes): the model announced
// an action and the turn ended without any tool call.
// Tier 1 — colon tail (the canonical 12-17 shape: 中文长文本+尾部「：」), tolerating
//          trailing quote/bracket dress.
// Tier 2 — sentence-final punctuation with a forward-looking first-person verb
//          in the tail window (句号照断 shape, #291 形状排除).
export const DECLARATION_COLON_TAIL_RE = /[：:]\s*['"」』）)）》\]]*$/
export const DECLARATION_FORWARD_VERB_RE = /(我将|我会|我将要|我准备|我这就|让我|让我来|接下来|马上|立即|先[来去读查写跑改]|即将|准备|尝试)/

export function isDeclarationTail(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.replace(/\s+$/, '')
if (trimmed.length === 0) return false
  if (DECLARATION_COLON_TAIL_RE.test(trimmed)) return true
  if (!/[。.！!？?]['"」』）)）》\]]*$/.test(trimmed)) return false
  return DECLARATION_FORWARD_VERB_RE.test(trimmed.slice(-120))
}

/**
 * Component A — the five-silence classifier (SEND-SIDE §2/§3). Pure: maps one
 * finalized attempt record to a category string carrying its evidence:
 *   empty-shell:2.2                  — committed end, zero content (gateway mask)
 *   stream-cut:*:2.3                 — chunks seen, no finish (mid-stream cut)
 *   finish-*-unclosed-blocks(n)      — finish arrived but blocks stayed open
 *   finish-*-orphan-closures(n)      — closures without openings (corruption)
 *   finish-tool-calls-no-deltas      — protocol claims tool-calls, none streamed
 *   finish-*-no-end-frame            — finish without the publication end
 *   healthy:<finish>:<end>           — everything closed as advertised
 */
export function classifyStreamAttempt(record) {
  const unclosedBlocks = Math.max(0, record.blockStarts - record.blockEnds)
  const orphanClosures = Math.max(0, record.blockEnds - record.blockStarts)
  if (record.textChunks === 0 && record.reasoningChunks === 0 && record.toolCallChunks === 0) {
    if (record.end === null) return 'start-orphan:no-content-no-end:2.1/2.5'
    if (record.end === 'abandoned') return 'abandoned-empty'
    return 'empty-shell:2.2'
  }
  if (record.finish === null) {
    if (record.end === null) return 'stream-cut:no-finish-no-end:2.3'
    return record.end === 'abandoned' ? 'stream-cut:abandoned:2.3' : `stream-cut:${record.end}:2.3`
  }
  if (unclosedBlocks > 0) return `finish-${record.finish}-unclosed-blocks(${unclosedBlocks}):2.3/2.4`
  if (orphanClosures > 0) return `finish-${record.finish}-orphan-closures(${orphanClosures}):2.4`
  if (record.finish === 'tool-calls' && record.toolCallChunks === 0 && record.toolCallIds.length === 0) {
    return 'finish-tool-calls-no-deltas:protocol-anomaly'
  }
  if (record.end === null) return `finish-${record.finish}-no-end-frame:2.3`
  return `healthy:${record.finish}:${record.end}`
}

/** JSONL sink for finalized attempt records; fail-soft, never breaks the stream. */
export function defaultStreamLogPath() {
  return pathJoin(osHomedir(), '.dsh', 'logs', 'tool-ledger-guard-stream.log')
}

export function appendStreamLog(record, log, logPath = defaultStreamLogPath()) {
  try {
    mkdirSync(pathJoin(osHomedir(), '.dsh', 'logs'), { recursive: true })
  } catch {
    /* the append below reports its own failure */
  }
  try {
    appendFileSync(logPath, JSON.stringify({ ts: new Date().toISOString(), ...record }) + '\n', { flag: 'a' })
  } catch (error) {
    log?.('warn', `stream log append failed (suppressed): ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Component A seam handler (agent/assistant-stream, @mode emit). Builds the
 * per-attempt record from start/chunk/end frames, classifies on the end frame,
 * archives the winner into lastAttemptByTurn (`${agentTag}|${turn}`) and
 * appends one JSONL line to the stream log. Safe to call with an unknown
 * attempt (mid-stream plugin start): unknown keys are ignored.
 */
export function observeAssistantStreamFrame(agent, frame, streamAttempts, lastAttemptByTurn, log, logPath) {
  if (frame === null || typeof frame !== 'object') return
  const attemptKey = `${String(frame.attemptId)}#${String(frame.revision)}`
  if (frame.type === 'start') {
    streamAttempts.set(attemptKey, {
      agent: agentTag(agent),
      attemptId: String(frame.attemptId),
      revision: frame.revision,
      turn: frame.turn,
      step: frame.step,
      textChunks: 0,
      reasoningChunks: 0,
      toolCallChunks: 0,
      toolCallIds: [],
      blockStarts: 0,
      blockEnds: 0,
      finish: null,
      end: null,
      tail: '',
      startedAt: Date.now(),
    })
    return
  }
  const record = streamAttempts.get(attemptKey)
  if (record === undefined) return
  if (frame.type === 'chunk') {
    const chunk = frame.chunk
    if (chunk === null || typeof chunk !== 'object') return
    switch (chunk.type) {
      case 'text-delta':
        record.textChunks += 1
        record.tail = (record.tail + String(chunk.text ?? '')).slice(-STREAM_TAIL_CHARS)
        break
      case 'reasoning-delta':
        record.reasoningChunks += 1
        break
      case 'tool-call-delta':
        record.toolCallChunks += 1
        if (chunk.id && record.toolCallIds.length < STREAM_TOOLCALL_ID_CAP && !record.toolCallIds.includes(chunk.id)) {
          record.toolCallIds.push(chunk.id)
        }
        break
      case 'block-start':
        record.blockStarts += 1
        break
      case 'block-end':
        record.blockEnds += 1
        break
      case 'finish':
        record.finish = typeof chunk.reason === 'string' ? chunk.reason : (chunk.reason?.kind ?? null)
        break
      default:
        break
    }
    return
  }
  if (frame.type === 'end') {
    record.end = frame.outcome?.kind === 'committed'
      ? `committed:${frame.outcome.eventType ?? 'assistant/message'}`
      : 'abandoned'
    record.class = classifyStreamAttempt(record)
    record.durMs = Date.now() - record.startedAt
    lastAttemptByTurn.set(`${record.agent}|${record.turn}`, record)
    streamAttempts.delete(attemptKey)
    appendStreamLog(record, log, logPath)
    log?.('info', `stream observed: ${record.agent} turn=${record.turn} step=${record.step} class=${record.class} text=${record.textChunks} reasoning=${record.reasoningChunks} toolCall=${record.toolCallChunks} blocks=${record.blockStarts}/${record.blockEnds} finish=${record.finish} end=${record.end} durMs=${record.durMs}`)
  }
}

/**
 * Component B lint core (agent/turn-stopping, @mode serial). Reads the latest
 * finalized attempt record for `${agentTag}|${turn}` and, when the turn ended
 * declaration-tail with zero tool calls, steers ONE rate-limited continuation
 * reminder. Verdicts: no-stream | has-tool-calls | not-declaration |
 * rate-limited | would-nudge | steer-unavailable | steered. The rate-limit
 * timestamp is stamped only on the actual steer path.
 */
export function lintDeclarationTail(agent, turn, state, options = {}) {
  const { autoNudge = true, now = Date.now() } = options
  const tag = agentTag(agent)
  const record = state.lastAttemptByTurn.get(`${tag}|${turn}`)
  if (record === undefined) return { verdict: 'no-stream' }
  if (record.toolCallChunks > 0 || record.toolCallIds.length > 0) return { verdict: 'has-tool-calls' }
  if (!isDeclarationTail(record.tail)) return { verdict: 'not-declaration' }
  const lastNudgeAt = state.declNudgeAt.get(agent) ?? 0
  if (now - lastNudgeAt < DECLARATION_NUDGE_WINDOW_MS) return { verdict: 'rate-limited' }
  if (!autoNudge) return { verdict: 'would-nudge' }
  if (typeof agent?.steer !== 'function') return { verdict: 'steer-unavailable' }
  state.declNudgeAt.set(agent, now)
  agent.steer(buildDeclarationNudgeMessage())
  return { verdict: 'steered' }
}

/** Defensive tool-call block counter across wire/session block shapes. */
export function countAssistantToolCalls(message) {
  if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) return 0
  let count = 0
  for (const block of message.content) {
    const t = String(block?.type ?? '')
    if (t === 'tool-call' || t === 'tool_use' || t === 'toolCall') count += 1
  }
  return count
}

/** Last assistant message text + tool-call count (defensive across shapes). */
export function lastAssistantTail(messages) {
  if (!Array.isArray(messages)) return null
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role !== 'assistant') continue
    return { text: extractMessageText(message), toolCalls: countAssistantToolCalls(message) }
  }
  return null
}

/**
 * Component B session fallback (v2.2.2) — the original #291 message-level
 * design. The stream observer (component A) is pure observability; when its
 * record is missing (assistant-stream not reaching plugin listeners — live
 * finding 2026-12-18), the lint reads the last assistant message straight
 * from the session and runs the same declaration-tail verdict chain. The
 * rate-limit timestamp is stamped only on the actual steer path.
 */
export function lintDeclarationTailFromMessages(agent, messages, state, options = {}) {
  const { autoNudge = true, now = Date.now() } = options
  const tail = lastAssistantTail(messages)
  if (tail === null) return { verdict: 'no-stream' }
  if (tail.toolCalls > 0) return { verdict: 'has-tool-calls' }
  if (!isDeclarationTail(tail.text)) return { verdict: 'not-declaration' }
  const lastNudgeAt = state.declNudgeAt.get(agent) ?? 0
  if (now - lastNudgeAt < DECLARATION_NUDGE_WINDOW_MS) return { verdict: 'rate-limited' }
  if (!autoNudge) return { verdict: 'would-nudge' }
  if (typeof agent?.steer !== 'function') return { verdict: 'steer-unavailable' }
  state.declNudgeAt.set(agent, now)
  agent.steer(buildDeclarationNudgeMessage())
  return { verdict: 'steered' }
}
