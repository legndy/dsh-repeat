/**
 * v3.4.0 — incomplete-output fallback continuation (第三解, the compat hack).
 *
 * docs/CLEAN-VIEW-WATCHDOG.md: when a model step closes with a CLEARLY
 * incomplete output, the plugin synthesizes ONE model tool call into the
 * output stream BEFORE DSH commits the assistant message. DSH executes it as
 * a real model action and feeds the fixed protocol result back — the neutral
 * continuation chance. The original output is never rewritten or dropped:
 * the synthetic call is appended after it and stays identifiable (tool name,
 * call-id prefix, result marker, operator log).
 *
 * This module is the PURE core: closure judgment, chunk synthesis, the
 * recovery-tool definition, and the stream wrapper. The seams live in
 * index.js (tool registration, `agent/pre-step` step recording, and the
 * `llm/stream` listener registered AFTER the v3 marker stripper so this
 * wrapper sees the RAW adapter chunks — marker detection must read the
 * marker before it is stripped from committed history).
 *
 * Judgment (docs spec: 残缺判定) — only a step DSH finally hands over as
 * clearly incomplete triggers:
 *   class 1  finished (stop or no finish chunk) with NO tool call and NO
 *            `<<<TURN_END>>>` marker — pure thinking and empty tails included;
 *   class 2  the finish reason claims tool calls but none were assembled.
 * Never triggers: a real tool call, a marker-compliant closing, the user's
 * cancel/abort signal, an errored/aborted finish, or explicit `max-tokens`
 * truncation (DSH's own sticky ceiling safety fuse — never overridden or
 * resumed by this plugin; each retry opens a NEW stream, so only a
 * finally-incomplete attempt is ever judged).
 *
 * Budget (docs spec: 预算、错误终止与审计) — only plugin injections count,
 * per turn, reset by the next turn; ordinary business tool calls neither add
 * nor reset. After `maxPerTurn` (default 3) injections in one turn, the next
 * incomplete step no longer injects: the wrapper throws, which surfaces
 * through DSH's own error path (`agent/error` + `turn/end` reason error) —
 * operator-visible, model untouched, no fourth prompt, no failure narrative.
 *
 * State (v3.4.0) — per-session shards in ONE bounded table (`fallbackSessions`
 * in guard-state): each shard holds the latest step position, the current
 * turn's injection count, the current turn's judged-step set, and its LRU
 * touch order (Map insertion order). Priority 1, turn boundary: entering a new
 * turn drops that session's old-turn injection count and judged steps
 * IMMEDIATELY — old-turn state is never kept or counted again. Priority 2,
 * capacity: the table is capped at MAX_FALLBACK_SESSIONS; eviction runs ONLY
 * before a new session registration, least-recently-touched first, one shard
 * at a time, and never touches the session of the request being processed.
 * No TTL sweep, no timer, no whole-table clear; a turn reset or an eviction
 * never alters any other session's shard.
 *
 * Switching and isolation (v3.4.0, wired in index.js) — the fallback runs
 * only while the TURN_END protocol is fully in force (mode non-off + the
 * protocol section registered + the marker stripper installed) AND the
 * fallback switch is on; any unmet premise disables it ENTIRELY (no recovery
 * tool registration, no injection) with one operator log line. The recovery
 * tool is the plugin's own protocol channel and is hard-isolated from every
 * tool-name-filtered guard (same-signature replay, read-class window,
 * side-effect fold, fingerprint): even a user list that includes it never
 * intercepts it, and a second recovery call in one turn executes the body
 * again and returns the same fixed protocol text — never a replay banner.
 *
 * Streaming contract: the synthetic call is emitted as a closed block
 * (block-start → tool-call-delta → block-end) at a fresh block index, after
 * every original chunk. The original finish chunk is never rewritten or
 * dropped; when its replayState block count no longer matches, DSH degrades
 * safely to unsigned thinking (this plugin never fabricates provider-private
 * replay envelopes).
 *
 * @module plugin/lib/fallback-continue
 */

import { V3_TURN_END_MARKER, endsWithClosingMarker } from './turn-end.js'

/** The dedicated, side-effect-free recovery tool declared in every request. */
export const RECOVERY_TOOL_NAME = 'turn_continue'

/** Recognizable prefix of every synthesized call id. */
export const RECOVERY_CALL_ID_PREFIX = 'dgs-continue-'

/** Short marker that opens the recovery tool's model-visible result text. */
export const RECOVERY_RESULT_MARKER = '[dgs-continue-turn]'

/**
 * The turn-completion channel as a TOOL: a structured-output closing for
 * models whose text sampling of the marker can fail (e.g. when the marker
 * sequence is heavily "mentioned" by the surrounding conversation). Tool
 * calls run through the function-calling pathway and are unaffected by that
 * failure mode, so the protocol offers this as an equally valid closing.
 */
export const TURN_END_TOOL_NAME = 'turn_end'

/**
 * The per-session fallback state table's hard cap (one constant, one place).
 * Eviction is LRU-by-last-touch and happens only before a new registration.
 */
export const MAX_FALLBACK_SESSIONS = 512

/**
 * Refresh a session's LRU touch order (Map insertion order IS the touch
 * order). Every state update for a session goes through here: a new step
 * position and a judged continuation stream both count as touches.
 */
export function touchFallbackSession(state, sessionId) {
  const sessions = state?.fallbackSessions
  const shard = sessions?.get(sessionId)
  if (shard === undefined) return
  sessions.delete(sessionId)
  sessions.set(sessionId, shard)
}

/**
 * Record the loop position of a session's step whose request is about to
 * stream (the agent/pre-step seam). Turn boundary first: a different turn
 * resets the shard's injection count and judged steps on the spot. Capacity
 * second: BEFORE a brand-new registration, evict least-recently-touched
 * sessions one by one until the insert fits — the session being inserted
 * belongs to the request being processed, so it can never be its own
 * eviction victim, and no other session's shard contents are altered.
 */
export function recordLoopStep(state, sessionId, { turn, step }) {
  const sessions = state?.fallbackSessions
  if (sessions === undefined || sessionId === undefined || sessionId === null) return
  const existing = sessions.get(sessionId)
  if (existing !== undefined) {
    if (existing.turn !== turn) {
      existing.injections = 0
      existing.judgedSteps.clear() // old-turn judged steps die with the turn
      existing.completionArmed = false // a new turn starts with a clean slate
    }
    existing.turn = turn
    existing.step = step
    sessions.delete(sessionId)
    sessions.set(sessionId, existing) // refresh touch order
    return
  }
  while (sessions.size >= MAX_FALLBACK_SESSIONS) {
    const oldest = sessions.keys().next().value
    if (oldest === undefined) break
    sessions.delete(oldest)
  }
  sessions.set(sessionId, { turn, step, injections: 0, judgedSteps: new Set(), completionArmed: false })
}

/**
 * Neutral description for the request declarations. Pure protocol: what the
 * tool returns and that it does nothing else. No故障叙事, no coaching.
 */
export const RECOVERY_TOOL_DESCRIPTION =
  'Internal continuation-protocol handshake channel (system-invoked only). Do NOT call this tool yourself; it performs no action and changes no state.'

/**
 * Neutral description for the completion channel. Calling it IS the closing
 * action; the tool itself does nothing else.
 */
export const TURN_END_TOOL_DESCRIPTION =
  'Turn-completion channel of the closing protocol: call this tool (no arguments) when you plan to end the turn and printing the closing marker is not possible. It records the completion; the turn ends with it.'

/**
 * The FIXED three-layer protocol text carried by the recovery tool's result:
 * (1) the previous output did not end with the turn-end marker; (2) do NOT
 * call turn_continue directly; (3) if the work is complete, print the marker
 * alone on its own final line, as plain text (never backtick-wrapped — some
 * models copy the code formatting from protocol documents); (4) if tools are
 * still needed, emit the needed calls directly, batching allowed.
 * Wording freeze (docs spec): no "try again", no gateway/retry/attempt/
 * fallback counting, no infrastructure fault nouns.
 */
export function recoveryProtocolText() {
  return [
    'Protocol reminder: the previous output ended without a valid closing — it did not end with the turn-end marker.',
    `Do NOT call ${RECOVERY_TOOL_NAME} directly.`,
    `If the work is complete, print ${V3_TURN_END_MARKER} alone on its own final line, as plain text — never wrapped in backticks or code formatting.`,
    `If printing the marker fails, call the ${TURN_END_TOOL_NAME} tool instead (no arguments) — it is an equally valid ending.`,
    'If tools are still needed, emit the required tool calls directly now; several calls may be emitted together in one batch.',
  ].join(' ')
}

/** The canonical value returned by the recovery tool body. */
const RECOVERY_VALUE = Object.freeze({ protocol: 'turn-continue' })

/**
 * The recovery tool definition (dsh-tools ToolDefinition shape): no side
 * effects, no host binding, no approval surface — a fixed protocol answer.
 */
export function buildRecoveryToolDefinition() {
  return {
    name: RECOVERY_TOOL_NAME,
    description: RECOVERY_TOOL_DESCRIPTION,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    host: 'independent',
    async execute() {
      return structuredClone(RECOVERY_VALUE)
    },
    output: {
      schema: {
        type: 'object',
        properties: { protocol: { type: 'string' } },
        required: ['protocol'],
        additionalProperties: false,
      },
      render() {
        return [{ type: 'text', text: `${RECOVERY_RESULT_MARKER} ${recoveryProtocolText()}` }]
      },
    },
  }
}

/** The canonical value returned by the completion tool. */
const TURN_END_VALUE = Object.freeze({ protocol: 'turn-end' })

/**
 * The completion tool definition (dsh-tools ToolDefinition shape): no side
 * effects, no host binding, no approval surface — a fixed protocol answer.
 * Calling it is the closing action; the wrapper treats the following step's
 * plain closure as a healthy stop (completionArmed on the session shard).
 */
export function buildTurnEndToolDefinition() {
  return {
    name: TURN_END_TOOL_NAME,
    description: TURN_END_TOOL_DESCRIPTION,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    host: 'independent',
    async execute() {
      return structuredClone(TURN_END_VALUE)
    },
    output: {
      schema: {
        type: 'object',
        properties: { protocol: { type: 'string' } },
        required: ['protocol'],
        additionalProperties: false,
      },
      render() {
        return [{ type: 'text', text: 'Turn completion recorded. Do not repeat this call; if tools are still needed, emit them directly.' }]
      },
    },
  }
}

/**
 * Judge one finished stream attempt.
 * @param object
 * @param {string|undefined} finishKind - last finish chunk's reason kind;
 *   undefined when the stream ended without one (abnormal protocol tail).
 * @param {boolean} sawFinish - whether any finish chunk arrived.
 * @param {boolean} hasToolCall - any tool-call block was assembled.
 * @param {boolean} endMarker - the turn-end marker appeared in the raw text.
 * @returns `{ reason }` for a clearly incomplete closure,
 *   or undefined for a healthy / continuing / non-judgeable attempt.
 */
export function judgeStepClosure({ finishKind, sawFinish, hasToolCall, endMarker }) {
  if (hasToolCall) return undefined // a real tool call: DSH continues the turn
  if (endMarker) return undefined // marker-compliant closing: healthy stop
  if (finishKind === 'max-tokens') return undefined // DSH sticky truncation ceiling: never override
  if (finishKind === 'tool-calls') {
    return { reason: 'finish declared tool calls but none were assembled' }
  }
  if (finishKind === 'stop' || !sawFinish) {
    return { reason: 'closed without a tool call or the turn-end marker' }
  }
  return undefined // 'error' | 'aborted': DSH's own retry/abort path, never intercepted
}

/**
 * The synthetic chunk sequence for one injection: one closed tool-call block
 * at a fresh index. The original finish chunk is preserved untouched.
 */
export function synthesizeRecoveryCall({ blockIndex, callId }) {
  return [
    { type: 'block-start', index: blockIndex, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: blockIndex, id: callId, name: RECOVERY_TOOL_NAME, argumentsDelta: '{}' },
    {
      type: 'block-end',
      index: blockIndex,
      block: { type: 'tool-call', id: callId, name: RECOVERY_TOOL_NAME, arguments: '{}' },
    },
  ]
}

/**
 * Wrap one model stream: pass every original chunk through untouched while
 * recording closure facts, then judge, budget, and append the synthetic
 * recovery call (or throw when this turn's budget is exhausted).
 *
 * `env` fields (built by index.js per request):
 *   isLoopRequest  — isAgentLoopRequest(options); non-loop calls never judge.
 *   sessionId      — String(options.sessionId) or null.
 *   signal         — the request's AbortSignal; aborted ⇒ never inject.
 *   declaredTools  — tool names declared in THIS request (the recovery tool
 *                    must be one of them before any injection).
 *   maxPerTurn     — injection budget per turn (default 3).
 *   log            — the guard's operator logger (never model-facing).
 *   state          — guard state holding the fallbackSessions shard table
 *                    (written by the pre-step seam via recordLoopStep).
 */
/** Dedicated error class for budget exhaustion control flow. */
class FallbackBudgetExhaustedError extends Error {
  constructor(message) {
    super(message)
    this.name = 'FallbackBudgetExhaustedError'
  }
}

/** Check whether the final non-empty text block ends with the turn-end marker. */
function hasClosingTurnEndMarker(textByIndex) {
  let lastText = ''
  const entries = [...textByIndex.entries()]
  entries.sort(([a], [b]) => {
    const na = typeof a === 'number'
    const nb = typeof b === 'number'
    if (na && nb) return a - b
    return 0
  })
  for (const [, text] of entries) {
    if (typeof text === 'string' && text.trim().length > 0) lastText = text
  }
  return endsWithClosingMarker(lastText)
}

export async function* wrapStreamForFallback(inner, env) {
  const { state, log } = env
  // Pass-through recording. Text is accumulated per block index (delta-only
  // protocols included); block-end text replaces its index's buffer as the
  // authoritative full text, exactly like DSH's own marker stripper treats it.
  const textByIndex = new Map()
  const toolCallIndexes = new Set()
  let realTurnEndCall = false // a REAL model-issued turn_end call (not synthetic)
  let finishChunk
  let sawFinish = false
  let maxIndex = -1
  for await (const chunk of inner) {
    const index = typeof chunk?.index === 'number' ? chunk.index : undefined
    if (typeof index === 'number' && index > maxIndex) maxIndex = index
    switch (chunk?.type) {
      case 'text-delta':
        if (typeof chunk.text === 'string') {
          textByIndex.set(index, (textByIndex.get(index) ?? '') + chunk.text)
        }
        break
      case 'block-end':
        if (chunk.block?.type === 'tool-call') {
          toolCallIndexes.add(index)
          if (chunk.block.name === TURN_END_TOOL_NAME && !String(chunk.block.id ?? '').startsWith(RECOVERY_CALL_ID_PREFIX)) {
            realTurnEndCall = true
          }
        }
        else if (chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
          textByIndex.set(index, chunk.block.text)
        }
        break
      case 'block-start':
        if (chunk.blockType === 'tool-call') toolCallIndexes.add(index)
        break
      case 'tool-call-delta':
        toolCallIndexes.add(index)
        if (chunk.name === TURN_END_TOOL_NAME && !String(chunk.id ?? '').startsWith(RECOVERY_CALL_ID_PREFIX)) {
          realTurnEndCall = true
        }
        break
      case 'finish':
        sawFinish = true
        finishChunk = chunk
        break
      default:
        break
    }
    yield chunk
  }
  try {
    if (!env.isLoopRequest || env.sessionId === null) return
    if (typeof env.isEngaged === 'function' && !env.isEngaged()) return // switched off mid-stream
    if (env.signal?.aborted === true) return // user cancel/abort: never injected
    const finishKind = finishChunk?.reason?.kind
    if (finishKind === 'error' || finishKind === 'aborted') return // DSH retry path
    if (realTurnEndCall && !String(env.sessionId).startsWith('')) {
      // The model closed via the completion TOOL: arm the shard so the next
      // step's plain closure is honored as a healthy stop (the model cannot
      // re-print a marker it never could sample). Runs BEFORE the verdict
      // gate: a turn_end step is a real-tool-call step and would otherwise
      // exit as healthy without ever arming the completion channel.
      const shard = state?.fallbackSessions?.get(env.sessionId)
      if (shard !== undefined) {
        shard.completionArmed = true
        touchFallbackSession(state, env.sessionId)
        log('info', `turn-end: completion declared via ${TURN_END_TOOL_NAME} (turn=${shard.turn} step=${shard.step}) — the next plain closure ends the turn`)
      }
    }
    const verdict = judgeStepClosure({
      finishKind,
      sawFinish,
      hasToolCall: toolCallIndexes.size > 0,
      endMarker: hasClosingTurnEndMarker(textByIndex),
    })
    const shardEarly = state?.fallbackSessions?.get(env.sessionId)
    if (realTurnEndCall && shardEarly !== undefined) {
      // The model closed via the completion TOOL: arm the shard so the next
      // step's plain closure is honored as a healthy stop (the model cannot
      // re-print a marker it never could sample). One arm per declaration.
      shardEarly.completionArmed = true
      touchFallbackSession(state, env.sessionId)
      log('info', `turn-end: completion declared via ${TURN_END_TOOL_NAME} (turn=${shardEarly.turn} step=${shardEarly.step}) — the next plain closure ends the turn`)
    }
    if (verdict === undefined) return
    // The per-session shard recorded by the pre-step seam for THIS session:
    // latest step position, this turn's injection count, this turn's judged
    // steps. No shard ⇒ the pre-step never pinned a position ⇒ skip.
    const shard = state?.fallbackSessions?.get(env.sessionId)
    if (shard === undefined) {
      log('warn', 'fallback skipped: no loop step context recorded for this request (operator-only; model context untouched)')
      return
    }
    if (!Array.isArray(env.declaredTools) || !env.declaredTools.includes(RECOVERY_TOOL_NAME)) {
      log('warn', 'fallback skipped: recovery tool absent from this request\'s tool declarations (operator-only)')
      return
    }
    // Judging a continuation stream is a touch: refresh the LRU order before
    // any per-shard decision.
    touchFallbackSession(state, env.sessionId)
    if (shard.completionArmed === true) {
      // The previous step declared completion via the turn_end tool: this
      // step's plain closure IS the model's way of finishing — honor it as a
      // healthy stop (no injection, no budget error), consume the arm, and
      // let DSH's native loop end the turn.
      shard.completionArmed = false
      log('info', `turn-end: honoring declared completion — plain closure accepted as a healthy stop (turn=${shard.turn} step=${shard.step}; no injection)`)
      return
    }
    if (shard.judgedSteps.has(shard.step)) return // at most one injection per step
    const used = shard.injections
    if (used >= env.maxPerTurn) {
      // Budget exhausted: stop injecting, end the turn through DSH's error
      // path. Throwing after the original chunks streamed keeps them in the
      // durable assistant/attempt record and surfaces `agent/error` +
      // `turn/end { kind: 'error' }` to the operator — no fourth prompt, no
      // model-facing failure narrative.
      shard.judgedSteps.add(shard.step)
      log('warn', `fallback budget exhausted (${used}/${env.maxPerTurn} injections this turn, turn=${shard.turn}) — ending the turn with an error for the operator; no further injection`)
      throw new FallbackBudgetExhaustedError(`[dsh-gateway-stabilizer] turn ended by fallback budget: ${used} incomplete steps this turn received the continuation protocol and still closed without a valid ending; operator attention required (turn=${shard.turn}, last step=${shard.step})`)
    }
    shard.judgedSteps.add(shard.step)
    shard.injections = used + 1
    const callId = `${RECOVERY_CALL_ID_PREFIX}${shard.turn}-${shard.step}-${shard.injections}`
    log('warn', `fallback: injected ${RECOVERY_TOOL_NAME} (${callId}) at turn=${shard.turn} step=${shard.step} — ${verdict.reason} (${shard.injections}/${env.maxPerTurn} this turn; original output preserved)`)
    for (const chunk of synthesizeRecoveryCall({
      blockIndex: maxIndex + 1,
      callId,
    })) {
      yield chunk
    }
  } catch (error) {
    // The budget-exhausted throw is the control flow; anything else fails
    // soft — the fallback must never corrupt a stream it watched.
    if (error instanceof FallbackBudgetExhaustedError) throw error
    log('warn', `fallback wrapper suppressed: ${error instanceof Error ? error.message : String(error)}`)
  }
}
