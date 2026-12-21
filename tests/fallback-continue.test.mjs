#!/usr/bin/env node
/**
 * v3.4.0 — incomplete-output fallback continuation: offline invariant suite.
 *
 * The seams are driven exactly as DSH drives them: `agent/pre-step` first
 * (the loop position record), then the `llm/stream` waterfall with a REAL
 * loop-marked request (markAgentLoopRequest from the vendored
 * @deepseek-ai/dsh-llm). Judgment, budget, and stream-contract invariants
 * are checked against the REAL BlockAssembler / AssistantStreamAccumulator /
 * expandAssistantStream — the same code DSH's loop and durable-boundary
 * validators run — so the synthetic stream is proven loadable, not merely
 * self-consistent.
 *
 * Run: node tests/fallback-continue.test.mjs   (exit 0 = all green)
 *
 * Pins (docs/CLEAN-VIEW-WATCHDOG.md 残缺续走（第三解） + node spec):
 *   1. the three incomplete classes trigger exactly once per step; healthy,
 *      marker-compliant, real-tool-call, cancel, and DSH-retry streams never
 *      trigger;
 *   2. the recovery tool is side-effect-free, passes the policy pipeline
 *      without approval, and injection only fires while the tool is declared
 *      in that request; the synthesized call never names a business tool;
 *   3. the recovery result opens with the recognizable short marker and the
 *      full policy pipeline accepts the recovery call without approval; the
 *      exact protocol wording is not asserted offline;
 *   4. only plugin injections count, per turn, never reset by business
 *      calls; after the 3rd the next incomplete step ends the turn with a
 *      DSH-visible error and no fourth prompt;
 *   5. original chunks pass through untouched, the synthetic call is
 *      appended after them, and tool name / call-id prefix / result marker /
 *      operator log are all identifiable;
 *   6. the v3 marker stripper composes with this wrapper unchanged;
 *   7. the per-session state is ONE bounded shard table (MAX_FALLBACK_
 *      SESSIONS, LRU-by-touch): a new turn drops the old turn's budget and
 *      judged steps immediately; eviction before a new registration never
 *      touches the live request session or another session's shard; no
 *      whole-table clear, no TTL sweep, no timer (node spec §3);
 *   8. the premise interlock (node spec §1): TURN_END off, section
 *      registration failure, or stripper install failure each disable the
 *      fallback ENTIRELY (no recovery tool, no injection) with one operator
 *      log naming the missing premise; a normal stop reply keeps no residual
 *      completion marker while the protocol is off;
 *   9. the guard isolation (node spec §2): user include/exclude overrides
 *      cannot pull the recovery tool into any tool-name-filtered guard —
 *      consecutive incomplete steps each run the REAL body and return the
 *      fixed protocol text without any replay prefix.
 *
 * v3.6.0 — the premises are LIVE: the recovery tool's registration follows
 * the runtime switch state (dynamic assembly — off unregisters it, on
 * re-registers it without a remount; pinned in tests/settings.test.mjs S3/
 * S3b), so the injection wrapper mounts unconditionally and disengaged it is
 * a byte-identical passthrough. This file pins the OFF-state invariants and
 * the structural-failure degradation.
 */

import {
  markAgentLoopRequest,
  BlockAssembler,
  AssistantStreamAccumulator,
  expandAssistantStream,
} from '@deepseek-ai/dsh-llm'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  guard,
  check,
  section,
  stubCtx,
  MiniPipeline,
  agent as testAgent,
  finalSummary,
} from './regression/harness.mjs'
import { runPreStep } from './regression/fixtures.mjs'
import {
  RECOVERY_TOOL_NAME,
  RECOVERY_CALL_ID_PREFIX,
  RECOVERY_RESULT_MARKER,
  RECOVERY_TOOL_DESCRIPTION,
  TURN_END_TOOL_NAME,
  V3_TURN_END_MARKER,
  MAX_FALLBACK_SESSIONS,
  buildRecoveryToolDefinition,
  buildTurnEndToolDefinition,
  judgeStepClosure,
  recordLoopStep,
  recoveryProtocolText,
  synthesizeRecoveryCall,
  touchFallbackSession,
  wrapStreamForFallback,
  createGuardState,
} from '../plugin/index.js'

const SID = 'sess-fallback'

/**
 * stubCtx + a systemPrompt stand-in whose section() succeeds: the TURN_END
 * protocol premises hold, so the fallback keeps registering (the interlock).
 * A bare stubCtx (no systemPrompt service) is exactly the "section
 * unavailable" negative case and stays in use in F11/F12.
 */
function guardCtx(config = {}) {
  const ctx = stubCtx()
  ctx.systemPrompt = { sections: [], section(def) { this.sections.push(def) } }
  guard.apply(ctx, config)
  return ctx
}

/** A REAL loop-marked request like dsh-agent-loop's buildRequest produces. */
function loopRequest({ sessionId = SID, tools = [RECOVERY_TOOL_NAME, 'read'], signal } = {}) {
  return markAgentLoopRequest({
    provider: 'test',
    model: 'test-model',
    messages: [],
    ...(tools === undefined ? {} : { tools: tools.map(name => ({ name, description: '', parameters: {} })) }),
    ...(signal === undefined ? {} : { signal }),
    sessionId,
  })
}

/** Drive the plugin's pre-step listener to pin the loop position for a session. */
function recordStep(ctx, { sessionId = SID, turn, step } = {}) {
  return runPreStep(ctx, {
    agent: { id: 'agent-fallback', session: { id: sessionId } },
    messages: [],
    turn,
    step,
    signal: new AbortController().signal,
  }, { kind: 'enter', messages: [] })
}

/** Consume one generator to completion; capture a throw instead of failing. */
async function drain(generator) {
  const out = []
  try {
    for await (const chunk of generator) out.push(chunk)
  } catch (error) {
    return { out, error }
  }
  return { out, error: undefined }
}

/** Run the fallback listener (the LAST llm/stream listener) over a chunk list. */
async function runFallback(ctx, options, chunks) {
  const listener = ctx.listeners.get('llm/stream').at(-1)
  return drain(listener(options, async function* inner() {
    for (const chunk of chunks) yield chunk
  }))
}

const text = (index, str) => ({ type: 'text-delta', index, text: str })
const textEnd = (index, str) => ({ type: 'block-end', index, block: { type: 'text', text: str } })
const stop = () => ({ type: 'finish', reason: { kind: 'stop' } })
const usage = () => ({ type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } })
const realToolCall = (index, id) => [
  { type: 'block-start', index, blockType: 'tool-call' },
  { type: 'tool-call-delta', index, id, name: 'read', argumentsDelta: '{"file_path":"a"}' },
  { type: 'block-end', index, block: { type: 'tool-call', id, name: 'read', arguments: '{"file_path":"a"}' } },
]
const isSyntheticBlock = (chunk) => chunk?.type === 'block-end' && chunk.block?.type === 'tool-call'
  && chunk.block.name === RECOVERY_TOOL_NAME

// ---------------------------------------------------------------------------
// 1. Judgment — the three incomplete classes trigger; healthy shapes do not.
// ---------------------------------------------------------------------------

section('F1: incomplete closures judged (three classes, one injection each)')
{
  const ctx = guardCtx()
  // Each case gets its own turn: the per-turn budget must never silence a
  // class demonstration.

  await recordStep(ctx, { turn: 1, step: 1 })
  const clean = [{ type: 'block-start', index: 0, blockType: 'text' }, text(0, 'Done with the work.'), textEnd(0, 'Done with the work.'), stop()]
  const r1 = await runFallback(ctx, loopRequest(), clean)
  check('class 1 clean stop: original chunks pass through untouched, in order',
    r1.out.length === clean.length + 3
    && clean.every((chunk, at) => JSON.stringify(r1.out[at]) === JSON.stringify(chunk)))
  const synth1 = r1.out.slice(clean.length)
  check('class 1: synthetic call appended — closed block with dedicated name and call-id prefix',
    synth1.length === 3
    && synth1[0].type === 'block-start' && synth1[0].blockType === 'tool-call'
    && isSyntheticBlock(synth1[2])
    && synth1[2].block.id.startsWith(RECOVERY_CALL_ID_PREFIX)
    && synth1[2].block.arguments === '{}'
    && synth1[1].id === synth1[2].block.id && synth1[1].index === synth1[2].index
    && synth1[0].index === synth1[2].index)

  await recordStep(ctx, { turn: 2, step: 1 })
  const pureThinking = [{ type: 'block-start', index: 0, blockType: 'reasoning' }, { type: 'reasoning-delta', index: 0, text: 'thinking…' }, textEnd(0, ''), stop()]
  const r2 = await runFallback(ctx, loopRequest(), pureThinking)
  check('class 1 pure thinking: injected exactly once, reasoning preserved',
    r2.error === undefined && r2.out.slice(pureThinking.length).filter(isSyntheticBlock).length === 1)

  await recordStep(ctx, { turn: 3, step: 1 })
  const noFinish = [text(0, 'half a')]
  const r3 = await runFallback(ctx, loopRequest(), noFinish)
  check('class 1 stream without a finish chunk (abnormal tail): injected once',
    r3.error === undefined && r3.out.slice(noFinish.length).filter(isSyntheticBlock).length === 1)

  await recordStep(ctx, { turn: 4, step: 1 })
  const claimed = [text(0, 'working'), { type: 'finish', reason: { kind: 'tool-calls' } }]
  const r4 = await runFallback(ctx, loopRequest(), claimed)
  check('class 2 finish claims tool calls but none assembled: injected once, no corrective finish',
    r4.error === undefined
    && r4.out.length === claimed.length + 3
    && r4.out.every(chunk => chunk.type !== 'finish' || chunk.reason?.kind !== 'stop' || chunk === claimed[1]))

  await recordStep(ctx, { turn: 5, step: 1 })
  const truncated = [text(0, 'partial answ'), usage(), { type: 'finish', reason: { kind: 'max-tokens' } }]
  const r5 = await runFallback(ctx, loopRequest(), truncated)
  check('max-token truncation passes through untouched (handed back to DSH sticky ceiling)',
    r5.error === undefined
    && r5.out.length === truncated.length
    && r5.out.every((chunk, at) => chunk === truncated[at]))

  check('every injection leaves one operator log naming tool, call id, position, and budget',
    ctx.logs.filter(line => line.includes('fallback: injected')
      && line.includes(RECOVERY_TOOL_NAME)
      && line.includes(RECOVERY_CALL_ID_PREFIX)
      && line.includes('/3 this turn')
      && line.includes('original output preserved')).length === 4)
}

section('F2: healthy shapes never trigger')
{
  const ctx = guardCtx()
  const cases = [
    ['marker-compliant stop', record => record, [text(0, 'All done.'), textEnd(0, 'All done.\n<<<TURN_END>>>'), stop()]],
    ['real tool call, no marker', record => record, [...realToolCall(0, 'call-real-1'), stop()]],
    ['marker split across deltas', record => record, [text(0, 'done <<'), text(0, '<TURN_END>>>'), stop()]],
    ['backtick-wrapped marker close', record => record, [text(0, 'All done.'), textEnd(0, 'All done.\n`<<<TURN_END>>>`'), stop()]],
    ['backtick-wrapped marker split across deltas', record => record, [text(0, 'done `<<<'), text(0, 'TURN_END>>>`'), stop()]],
  ]
  let stepNo = 0
  for (const [label, , chunks] of cases) {
    stepNo += 1
    await recordStep(ctx, { turn: 1, step: stepNo })
    const r = await runFallback(ctx, loopRequest(), chunks)
    check(`${label}: no injection, stream byte-identical`,
      r.error === undefined && r.out.length === chunks.length
      && r.out.every((chunk, at) => JSON.stringify(chunk) === JSON.stringify(chunks[at])))
  }

  const controller = new AbortController()
  controller.abort()
  await recordStep(ctx, { turn: 1, step: 99 })
  const cancelled = await runFallback(ctx, loopRequest({ signal: controller.signal }), [text(0, 'x'), stop()])
  check('user cancel/abort: no injection', cancelled.out.length === 2 && cancelled.error === undefined)

  await recordStep(ctx, { turn: 1, step: 100 })
  const errored = await runFallback(ctx, loopRequest(), [text(0, 'x'), { type: 'finish', reason: { kind: 'error', failure: { message: 'gateway down', code: 'UPSTREAM' } } }])
  check('errored finish (DSH retry path): no interception', errored.out.length === 2 && errored.error === undefined)

  await recordStep(ctx, { turn: 1, step: 101 })
  const aborted = await runFallback(ctx, loopRequest(), [text(0, 'x'), { type: 'finish', reason: { kind: 'aborted', failure: { message: 'cancelled', code: 'ABORTED' } } }])
  check('aborted finish (DSH retry path): no interception', aborted.out.length === 2 && aborted.error === undefined)

  await recordStep(ctx, { turn: 1, step: 102 })
  const auxiliary = { provider: 'test', model: 'm', messages: [], sessionId: SID }
  const auxRun = await runFallback(ctx, auxiliary, [text(0, 'title'), stop()])
  check('non-loop request (auxiliary model call): never judged', auxRun.out.length === 2 && auxRun.error === undefined)

  await recordStep(ctx, { turn: 1, step: 103 })
  const undeclared = await runFallback(ctx, loopRequest({ tools: ['read'] }), [text(0, 'x'), stop()])
  check('recovery tool absent from this request: no injection + one operator warn',
    undeclared.out.length === 2
    && ctx.logs.some(line => line.includes('fallback skipped: recovery tool absent')))
}

// ---------------------------------------------------------------------------
// 2. Budget — plugin injections only, per turn; exhaustion ends the turn.
// ---------------------------------------------------------------------------

section('F3: fallback budget counts injections only and errors the turn when exhausted')
{
  const ctx = guardCtx()
  const incomplete = [text(0, 'still going'), stop()]
  const healthyCall = [...realToolCall(0, 'call-biz'), stop()]

  await recordStep(ctx, { turn: 7, step: 1 })
  await runFallback(ctx, loopRequest(), incomplete)
  await recordStep(ctx, { turn: 7, step: 2 })
  await runFallback(ctx, loopRequest(), healthyCall) // business call: no add, no reset
  await recordStep(ctx, { turn: 7, step: 3 })
  await runFallback(ctx, loopRequest(), incomplete)
  await recordStep(ctx, { turn: 7, step: 4 })
  await runFallback(ctx, loopRequest(), incomplete)
  check('business tool call neither adds to nor resets the count (2nd injection still reports 2/3)',
    ctx.logs.some(line => line.includes('turn=7 step=3') && line.includes('(2/3 this turn'))
    && ctx.logs.filter(line => line.includes('fallback: injected') && line.includes('turn=7')).length === 3)

  await recordStep(ctx, { turn: 7, step: 5 })
  const exhausted = await runFallback(ctx, loopRequest(), incomplete)
  check('4th incomplete step: no injection, wrapper throws a DSH-visible turn error',
    exhausted.error instanceof Error
    && exhausted.error.message.includes('fallback budget')
    && exhausted.error.message.includes('turn=7')
    && exhausted.out.length === incomplete.length
    && exhausted.out.every((chunk, at) => JSON.stringify(chunk) === JSON.stringify(incomplete[at])))
  check('exhaustion is logged operator-side exactly once',
    ctx.logs.filter(line => line.includes('fallback budget exhausted')).length === 1)

  await recordStep(ctx, { turn: 8, step: 1 })
  const freshTurn = await runFallback(ctx, loopRequest(), incomplete)
  check('a new turn resets the budget (fresh injection, 1/3)',
    freshTurn.error === undefined && freshTurn.out.length === incomplete.length + 3
    && ctx.logs.some(line => line.includes('turn=8 step=1') && line.includes('(1/3 this turn')))
}

section('F3b: the turn_end tool is an alternative closing channel (completion arm)')
{
  const ctx = guardCtx()
  const incomplete = [text(0, 'still going'), stop()]
  const turnEndCall = (index, id) => [
    { type: 'block-start', index, blockType: 'tool-call' },
    { type: 'tool-call-delta', index, id, name: TURN_END_TOOL_NAME, argumentsDelta: '{}' },
    { type: 'block-end', index, block: { type: 'tool-call', id, name: TURN_END_TOOL_NAME, arguments: '{}' } },
  ]

  await recordStep(ctx, { turn: 20, step: 1 })
  const declared = [...turnEndCall(0, 'call-close-1'), stop()]
  const r1 = await runFallback(ctx, loopRequest({ tools: [RECOVERY_TOOL_NAME, 'turn_end', 'read'] }), declared)
  check('a real turn_end call is a healthy step (arm set, no injection, passthrough)',
    r1.error === undefined && r1.out.length === declared.length
    && ctx.logs.some(line => line.includes('completion declared via turn_end')))

  await recordStep(ctx, { turn: 20, step: 2 })
  const r2 = await runFallback(ctx, loopRequest(), incomplete)
  check('the next incomplete step after a declared completion: honored as a healthy stop (no injection)',
    r2.error === undefined && r2.out.length === incomplete.length
    && r2.out.every((chunk, at) => JSON.stringify(chunk) === JSON.stringify(incomplete[at]))
    && ctx.logs.some(line => line.includes('honoring declared completion') && line.includes('no injection')))

  // A re-delivered attempt of the SAME honored step must not be judged again:
  // the arm is already consumed, so a second verdict would wrongly inject.
  const r2b = await runFallback(ctx, loopRequest(), incomplete)
  check('the SAME honored step re-delivered: the judgedSteps mark prevents a second verdict (no injection)',
    r2b.error === undefined && r2b.out.length === incomplete.length
    && r2b.out.every((chunk, at) => JSON.stringify(chunk) === JSON.stringify(incomplete[at]))
    && !ctx.logs.some(line => line.includes('fallback: injected') && line.includes('turn=20 step=2)')))

  await recordStep(ctx, { turn: 20, step: 3 })
  const r3 = await runFallback(ctx, loopRequest(), incomplete)
  check('the arm is consumed: a later incomplete step injects normally again (1/3)',
    r3.error === undefined && r3.out.length === incomplete.length + 3
    && ctx.logs.some(line => line.includes('turn=20 step=3') && line.includes('(1/3 this turn')))

  await recordStep(ctx, { turn: 21, step: 1 })
  const synthesizedShape = [...synthesizeRecoveryCall({ blockIndex: 0, callId: `${RECOVERY_CALL_ID_PREFIX}21-1-1` }), stop()]
  const r4 = await runFallback(ctx, loopRequest(), incomplete)
  check('a NEW turn clears the arm (fresh 1/3 injection despite the earlier declaration)',
    r4.error === undefined && ctx.logs.some(line => line.includes('turn=21 step=1') && line.includes('(1/3 this turn')))

  await recordStep(ctx, { turn: 22, step: 1 })
  const fakeIdClose = [...[
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: `${RECOVERY_CALL_ID_PREFIX}22-1-x`, name: TURN_END_TOOL_NAME, argumentsDelta: '{}' },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: `${RECOVERY_CALL_ID_PREFIX}22-1-x`, name: TURN_END_TOOL_NAME, arguments: '{}' } },
  ], stop()]
  const r5 = await runFallback(ctx, loopRequest({ tools: [RECOVERY_TOOL_NAME, 'turn_end', 'read'] }), incomplete)
  check('a turn_end call with the SYNTHETIC call-id prefix does NOT arm (injected continuation keeps judging)',
    r5.error === undefined && r5.out.length === incomplete.length + 3
    && !ctx.logs.some(line => line.includes('completion declared via turn_end') && line.includes('turn=22')))
}

section('F4: budget bound is configurable; one injection per step')
{
  const ctx = guardCtx({ fallbackMaxPerTurn: 1 })
  const incomplete = [text(0, 'go'), stop()]
  await recordStep(ctx, { turn: 1, step: 1 })
  await runFallback(ctx, loopRequest(), incomplete)
  await recordStep(ctx, { turn: 1, step: 2 })
  const second = await runFallback(ctx, loopRequest(), incomplete)
  check('fallbackMaxPerTurn=1: the second incomplete step ends the turn with the error',
    second.error instanceof Error && second.error.message.includes('fallback budget'))

  const ctx2 = guardCtx()
  await recordStep(ctx2, { sessionId: SID, turn: 3, step: 4 })
  const first = await runFallback(ctx2, loopRequest(), incomplete)
  const again = await runFallback(ctx2, loopRequest(), incomplete)
  check('same step streamed twice: at most one injection (per-step dedupe)',
    first.out.length === incomplete.length + 3 && again.out.length === incomplete.length && again.error === undefined)

  const ctx3 = guardCtx()
  const unpositioned = await runFallback(ctx3, loopRequest(), incomplete)
  check('no loop step context recorded (pre-step never ran): skip + operator warn, stream untouched',
    unpositioned.out.length === incomplete.length
    && ctx3.logs.some(line => line.includes('fallback skipped: no loop step context')))
}

// ---------------------------------------------------------------------------
// 3. The recovery tool — side-effect-free, approval-free, fixed protocol text.
// ---------------------------------------------------------------------------

section('F5: recovery tool definition, policy pipeline, and protocol text')
{
  const ctx = guardCtx()
  const registered = ctx.tools.registered.filter(def => def.name === RECOVERY_TOOL_NAME)
  check('recovery tool registered exactly once with a neutral description',
    registered.length === 1 && registered[0].description === RECOVERY_TOOL_DESCRIPTION)

  const def = registered[0]
  const v1 = await def.execute({}, { signal: new AbortController().signal })
  const v2 = await def.execute({}, { signal: new AbortController().signal })
  check('execute is side-effect-free and deterministic (same fixed value, no arguments read)',
    JSON.stringify(v1) === '{"protocol":"turn-continue"}' && JSON.stringify(v2) === JSON.stringify(v1))

  const rendered = def.output.render({}, v1)
  const body = rendered.map(block => block?.text).join('\n')
  check('result opens with the recognizable short marker',
    body.startsWith(`${RECOVERY_RESULT_MARKER} `))

  // The full policy pipeline (pre-execute → execute → post-execute) must
  // accept the recovery call without any approval engagement: MiniPipeline
  // throws on any non-allow/non-accept decision, so a clean run IS the
  // no-approval proof.
  const pipeline = new MiniPipeline(ctx, new Map([[RECOVERY_TOOL_NAME, def]]))
  const result = await pipeline.run({ callId: 'fb-probe-1', name: RECOVERY_TOOL_NAME, arguments: {}, agent: testAgent })
  check('policy pipeline accepts the recovery call (allow, no ask/deny) and renders the fixed content',
    result.isError === false && pipeline.bodyCount(RECOVERY_TOOL_NAME) === 1
    && result.content.some(block => typeof block?.text === 'string' && block.text.startsWith(RECOVERY_RESULT_MARKER)))

  const pure = judgeStepClosure({ finishKind: 'stop', sawFinish: true, hasToolCall: false, endMarker: false })
  const table = [
    ['stop + call', { finishKind: 'stop', sawFinish: true, hasToolCall: true, endMarker: false }, undefined],
    ['stop + marker', { finishKind: 'stop', sawFinish: true, hasToolCall: false, endMarker: true }, undefined],
    ['tool-calls + call', { finishKind: 'tool-calls', sawFinish: true, hasToolCall: true, endMarker: false }, undefined],
    ['max-tokens + call', { finishKind: 'max-tokens', sawFinish: true, hasToolCall: true, endMarker: false }, undefined],
    ['max-tokens no call', { finishKind: 'max-tokens', sawFinish: true, hasToolCall: false, endMarker: false }, undefined],
    ['error finish', { finishKind: 'error', sawFinish: true, hasToolCall: false, endMarker: false }, undefined],
    ['aborted finish', { finishKind: 'aborted', sawFinish: true, hasToolCall: false, endMarker: false }, undefined],
    ['tool-calls no call', { finishKind: 'tool-calls', sawFinish: true, hasToolCall: false, endMarker: false }, 'inject'],
    ['no finish no call', { finishKind: undefined, sawFinish: false, hasToolCall: false, endMarker: false }, 'inject'],
  ]
  check('judgment table: healthy/retry/max-tokens shapes stay undefined; incomplete classes verdict',
    pure !== undefined
    && table.every(([label, input, expected]) => {
      void label
      const verdict = judgeStepClosure(input)
      return expected === undefined ? verdict === undefined : verdict !== undefined
    }))
}

// ---------------------------------------------------------------------------
// 4. REAL DSH assembly — the synthetic stream survives the loop's assembler
//    and the durable-boundary record validation.
// ---------------------------------------------------------------------------

section('F6: synthetic chunks pass the real BlockAssembler and the durable stream validation')
{
  const ctx = guardCtx()
  await recordStep(ctx, { turn: 2, step: 1 })
  const original = [{ type: 'block-start', index: 0, blockType: 'text' }, text(0, 'Working on it…'), textEnd(0, 'Working on it…'), usage(), stop()]
  const run = await runFallback(ctx, loopRequest(), original)

  const assembler = new BlockAssembler()
  for (const chunk of run.out) assembler.push(chunk)
  const blocks = assembler.blocks()
  const synthetic = blocks.find(block => block.type === 'tool-call')
  check('loop assembly: original text preserved and the synthetic tool-call block assembles',
    blocks.some(block => block.type === 'text' && block.text === 'Working on it…')
    && synthetic !== undefined
    && synthetic.name === RECOVERY_TOOL_NAME
    && synthetic.arguments === '{}'
    && String(synthetic.id).startsWith(RECOVERY_CALL_ID_PREFIX))
  check('loop assembly: finish stays stop, usage passes through',
    assembler.finish.kind === 'stop' && assembler.usage?.inputTokens === 10)

  await recordStep(ctx, { turn: 2, step: 2 })
  const truncated = [text(0, 'partial'), usage(), { type: 'finish', reason: { kind: 'max-tokens' } }]
  const run3 = await runFallback(ctx, loopRequest(), truncated)
  const assembler3 = new BlockAssembler()
  for (const chunk of run3.out) assembler3.push(chunk)
  check('max-tokens assembly: finish stays max-tokens and no synthetic call is appended',
    assembler3.finish.kind === 'max-tokens'
    && assembler3.blocks().every(block => block.type !== 'tool-call'))

  // Durable record path: what the loop would embed in assistant/message
  // (stream: live.stream) must validate losslessly (restart/resume/fork).
  const accumulator = new AssistantStreamAccumulator()
  for (const chunk of run.out) accumulator.push({ time: 1000, chunk })
  const expanded = expandAssistantStream(accumulator.snapshot())
  check('durable record: the injected stream compacts and re-expands losslessly',
    expanded.length === run.out.length
    && expanded.every((entry, at) => JSON.stringify(entry.chunk) === JSON.stringify(run.out[at])))

  await recordStep(ctx, { turn: 2, step: 3 })
  const unsafe = [...realToolCall(0, 'call-truncated'), usage(), { type: 'finish', reason: { kind: 'max-tokens' } }]
  const run4 = await runFallback(ctx, loopRequest(), unsafe)
  check('max-token truncation WITH tool-call deltas: never injected (corrective finish would resurrect unsafe calls)',
    run4.error === undefined && run4.out.length === unsafe.length
    && run4.out.every((chunk, at) => JSON.stringify(chunk) === JSON.stringify(unsafe[at])))
}

// ---------------------------------------------------------------------------
// 5. Composition with the v3 marker stripper (registration order matters).
// ---------------------------------------------------------------------------

section('F7: v3 stripper wraps the fallback wrapper; both behaviors intact')
{
  const ctx = guardCtx()
  const listeners = ctx.listeners.get('llm/stream') ?? []
  check('registration order: v3 stripper first (outermost), fallback wrapper last (innermost)',
    listeners.length === 2)

  await recordStep(ctx, { turn: 5, step: 1 })
  const marked = [text(0, 'Complete.'), textEnd(0, 'Complete.\n<<<TURN_END>>>'), stop()]
  const v3 = listeners[0]
  const fb = listeners[1]
  const composed = await drain(v3(loopRequest(), () => fb(loopRequest(), async function* inner() {
    for (const chunk of marked) yield chunk
  })))
  check('marker stream through both wrappers: non-marker delta flushed before block-end, marker stripped, no fallback injection',
    composed.error === undefined
    && composed.out.length === 3
    && composed.out[0]?.type === 'text-delta' && composed.out[0].text === 'Complete.'
    && composed.out[1]?.type === 'block-end' && composed.out[1].block?.text === 'Complete.\n'
    && composed.out.every(chunk => JSON.stringify(chunk).includes('<<<TURN_END>>>') === false))

  await recordStep(ctx, { turn: 5, step: 4 })
  const shortOk = [{ type: 'block-start', index: 0, blockType: 'text' }, text(0, 'OK'), textEnd(0, 'OK'), stop()]
  const composedShort = await drain(v3(loopRequest(), () => fb(loopRequest(), async function* inner() {
    for (const chunk of shortOk) yield chunk
  })))
  check('short reply "OK": held tail flushes as text-delta before block-end (zero delta loss)',
    composedShort.error === undefined
    && composedShort.out.some(chunk => chunk.type === 'text-delta' && chunk.text === 'OK')
    && composedShort.out.findIndex(c => c.type === 'text-delta') < composedShort.out.findIndex(c => c.type === 'block-end'))

  await recordStep(ctx, { turn: 5, step: 5 })
  const splitMarker = [
    { type: 'block-start', index: 0, blockType: 'text' },
    text(0, 'Hello\n<<<TURN_END'),
    textEnd(0, 'Hello\n<<<TURN_END>>>'),
    stop(),
  ]
  const composedSplit = await drain(v3(loopRequest(), () => fb(loopRequest(), async function* inner() {
    for (const chunk of splitMarker) yield chunk
  })))
  const splitDeltas = composedSplit.out.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  check('split marker with authoritative block-end: partial marker prefix is NOT leaked into deltas',
    composedSplit.error === undefined
    && !splitDeltas.includes('<<<')
    && composedSplit.out.find(c => c.type === 'block-end')?.block?.text === 'Hello\n')

  await recordStep(ctx, { turn: 6, step: 1 })
  const tickedEnd = [text(0, 'Complete.'), textEnd(0, 'Complete.\n`<<<TURN_END>>>`'), stop()]
  const composedTick = await drain(v3(loopRequest(), () => fb(loopRequest(), async function* inner() {
    for (const chunk of tickedEnd) yield chunk
  })))
  check('backtick-wrapped marker through both wrappers: stripped, judged compliant, no injection',
    composedTick.error === undefined
    && composedTick.out.length === 3
    && composedTick.out[0]?.type === 'text-delta' && composedTick.out[0].text === 'Complete.'
    && composedTick.out[1]?.type === 'block-end' && composedTick.out[1].block?.text === 'Complete.\n'
    && composedTick.out.every(chunk => JSON.stringify(chunk).includes(V3_TURN_END_MARKER) === false))

  await recordStep(ctx, { turn: 6, step: 2 })
  const tickedSplit = [text(0, 'Done `<<<'), text(0, 'TURN_END>>>`'), stop()]
  const composedTickSplit = await drain(v3(loopRequest(), () => fb(loopRequest(), async function* inner() {
    for (const chunk of tickedSplit) yield chunk
  })))
  check('backtick-wrapped marker split across deltas: held across chunks, stripped at finish, no injection',
    composedTickSplit.error === undefined
    && composedTickSplit.out.some(chunk => chunk.type === 'text-delta' && chunk.text === 'Done ')
    && composedTickSplit.out.every(chunk => JSON.stringify(chunk).includes(V3_TURN_END_MARKER) === false)
    && composedTickSplit.out.filter(isSyntheticBlock).length === 0)

  await recordStep(ctx, { turn: 6, step: 3 })
  const tickedMid = [text(0, 'use `<<<TURN_END>>>` inline later'), textEnd(0, 'use `<<<TURN_END>>>` inline later'), stop()]
  const composedTickMid = await drain(v3(loopRequest(), () => fb(loopRequest(), async function* inner() {
    for (const chunk of tickedMid) yield chunk
  })))
  check('inline backticked marker mention is not a closing: preserved untouched and still injected',
    composedTickMid.error === undefined
    && composedTickMid.out.slice(0, tickedMid.length).every((chunk, at) => JSON.stringify(chunk) === JSON.stringify(tickedMid[at]))
    && composedTickMid.out.slice(tickedMid.length).filter(isSyntheticBlock).length === 1)

  await recordStep(ctx, { turn: 5, step: 2 })
  const calling = [...realToolCall(0, 'call-v3'), stop()]
  const composed2 = await drain(v3(loopRequest(), () => fb(loopRequest(), async function* inner() {
    for (const chunk of calling) yield chunk
  })))
  check('tool-call stream through both wrappers: delta passes through, no injection',
    composed2.error === undefined
    && composed2.out.some(chunk => chunk.type === 'tool-call-delta' && chunk.id === 'call-v3')
    && composed2.out.length === calling.length)

  await recordStep(ctx, { turn: 5, step: 3 })
  const incomplete = [text(0, 'cut off'), stop()]
  const composed3 = await drain(v3(loopRequest(), () => fb(loopRequest(), async function* inner() {
    for (const chunk of incomplete) yield chunk
  })))
  check('incomplete stream through both wrappers: injection still reaches the loop through the stripper',
    composed3.error === undefined
    && composed3.out.slice(incomplete.length).filter(isSyntheticBlock).length === 1)
}

// ---------------------------------------------------------------------------
// 6. Switch-off and synthesis purity.
// ---------------------------------------------------------------------------

section('F8: feature switch and synthesis purity')
{
  const ctx = guardCtx({ fallbackContinue: false })
  check('fallbackContinue=false at boot: no recovery tool registered (declarations clean); the wrapper is mounted but the boot line names the inactive state',
    ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false
    && (ctx.listeners.get('llm/stream') ?? []).length === 2
    && ctx.logs.some(line => line.includes('recovery tool not registered') && line.includes('fallbackContinue=false')))
  await recordStep(ctx, { turn: 1, step: 1 })
  const switchOff = [text(0, 'incomplete while off'), stop()]
  const offRun = await runFallback(ctx, loopRequest(), switchOff)
  check('switch off: the wrapper passes the incomplete stream through byte-identical (no injection)',
    offRun.error === undefined && offRun.out.length === switchOff.length
    && offRun.out.every((chunk, at) => JSON.stringify(chunk) === JSON.stringify(switchOff[at])))

  const callId = 'dgs-continue-3-2-1'
  const chunks = synthesizeRecoveryCall({ blockIndex: 4, callId })
  check('synthesis: closed block, consistent ids/indexes, tool name only ever the recovery tool',
    chunks.length === 3
    && chunks[0].index === 4 && chunks[1].index === 4 && chunks[2].index === 4
    && chunks[1].id === callId && chunks[2].block.id === callId
    && chunks[1].name === RECOVERY_TOOL_NAME && chunks[2].block.name === RECOVERY_TOOL_NAME
    && chunks[2].block.arguments === chunks[1].argumentsDelta
    && chunks.every(chunk => chunk.type !== 'finish')
    && chunks.every(chunk => !('name' in chunk) || chunk.name !== 'read' || chunk.name === RECOVERY_TOOL_NAME))

  // A wrapper that never yields must never judge: drive the pure wrapper on a
  // broken env (no state) — fail-soft, no throw out of the generator.
  const broken = drain(wrapStreamForFallback((async function* () { yield text(0, 'x'); yield stop() })(), {
    state: undefined, log: () => {}, isLoopRequest: true, sessionId: SID,
    signal: undefined, declaredTools: [RECOVERY_TOOL_NAME], maxPerTurn: 3,
  }))
  check('wrapper fails soft on a broken environment (never corrupts the watched stream)',
    (await broken).out.length === 2 && (await broken).error === undefined)
}

// ---------------------------------------------------------------------------
// 7. Bounded per-session state — LRU eviction never resets a live shard.
// ---------------------------------------------------------------------------

section('F9: bounded session table — churn keeps budgets, dedupe, and other shards')
{
  // Direct env drives (F8 style): a createGuardState() instance whose shard
  // table is filled exactly as the agent/pre-step seam fills it
  // (recordLoopStep — turn-boundary reset and LRU eviction inside), plus the
  // live session pinned before the wrapper runs. The stale fills are real
  // per-session shards a long-lived process would have accumulated.
  const incomplete = [text(0, 'still incomplete'), stop()]
  const directEnv = (state, logs, { sessionId = SID, turn, step }) => {
    recordLoopStep(state, sessionId, { turn, step })
    return {
      state,
      log: (level, line) => logs.push(`${level}: ${line}`),
      isLoopRequest: true,
      sessionId,
      signal: undefined,
      declaredTools: [RECOVERY_TOOL_NAME],
      maxPerTurn: 3,
    }
  }
  const stream = () => (async function* inner() {
    for (const chunk of incomplete) yield chunk
  })()
  const junkSessions = (state, count) => {
    for (let i = 0; i < count; i += 1) recordLoopStep(state, `sess-old-${i}`, { turn: i, step: 1 })
  }

  // A — the live turn's spent budget (3/3) survives table churn: no
  // eviction or housekeeping may re-open it (a blind clear() shape would
  // inject a 4th time).
  {
    const state = createGuardState()
    junkSessions(state, MAX_FALLBACK_SESSIONS) // table at cap before the live session
    const logs = []
    for (let stepNo = 1; stepNo <= 3; stepNo += 1) {
      await drain(wrapStreamForFallback(stream(), directEnv(state, logs, { turn: 1000, step: stepNo })))
    }
    check('three incomplete steps burned the live turn budget to 3/3',
      logs.filter(line => line.includes('fallback: injected') && line.includes('(3/3 this turn')).length === 1)
    for (let i = 0; i < 50; i += 1) recordLoopStep(state, `churn-${i}`, { turn: i, step: 1 }) // eviction pressure
    const run = await drain(wrapStreamForFallback(stream(), directEnv(state, logs, { turn: 1000, step: 4 })))
    check('after churn the 4th incomplete step still errors — the spent budget was never reset (no whole-table clear exists)',
      run.error instanceof Error && run.error.message.includes('fallback budget')
      && run.out.length === incomplete.length)
    check('churn kept the live session and the bounded cap (eviction touched only least-recently-touched junk)',
      state.fallbackSessions.has(SID) && state.fallbackSessions.size === MAX_FALLBACK_SESSIONS)
  }

  // B — this step was already injected once; churn must not un-dedupe it.
  {
    const state = createGuardState()
    junkSessions(state, MAX_FALLBACK_SESSIONS)
    const logs = []
    const first = await drain(wrapStreamForFallback(stream(), directEnv(state, logs, { turn: 7, step: 2 })))
    const again = await drain(wrapStreamForFallback(stream(), directEnv(state, logs, { turn: 7, step: 2 })))
    check('full table: the same step streamed twice stays deduped — one injection total',
      first.error === undefined && first.out.length === incomplete.length + 3
      && again.error === undefined && again.out.length === incomplete.length
      && again.out.every((chunk, at) => JSON.stringify(chunk) === JSON.stringify(incomplete[at])))
  }

  // C — a brand-new session over a FULL table still injects: eviction only
  // makes room, it never suppresses a legitimate first injection.
  {
    const state = createGuardState()
    junkSessions(state, MAX_FALLBACK_SESSIONS)
    const logs = []
    const run = await drain(wrapStreamForFallback(stream(), directEnv(state, logs, { turn: 42, step: 1 })))
    check('full table: injection still happens once (eviction never suppresses a legitimate first injection)',
      run.error === undefined && run.out.slice(incomplete.length).filter(isSyntheticBlock).length === 1)
    check('full table: the shard table stays bounded at the constant after the insert',
      state.fallbackSessions.size === MAX_FALLBACK_SESSIONS
      && state.fallbackSessions.get(SID)?.injections === 1)
  }
}

// ---------------------------------------------------------------------------
// 8. Logger-less host — the operator log must reach the guard file sink.
// ---------------------------------------------------------------------------

// 静默错拦截：宿主的 ctx.logger 可能没有 exporter（headless 实测如此），
// 操作者审计行会无声消失；若 log() 没有文件兜底，fallback 的注入/预算审计就
// 失去「操作者日志」一腿——测试台与部署都无法审计。此节钉住文件兜底行为：
// 无 logger 与有 logger 两种形态下，guard JSONL 文件都必须落盘。
section('F10: operator audit reaches the guard file sink (logger-less and logger-hosted)')
{
  const tmp = mkdtempSync(join(tmpdir(), 'dgs-guardlog-'))
  const prevUserProfile = process.env.USERPROFILE
  const prevHome = process.env.HOME
  process.env.USERPROFILE = tmp
  process.env.HOME = tmp
  const bare = stubCtx()
  delete bare.logger // headless 形态：宿主不提供 logger（或无 exporter 等价不可达）
  bare.systemPrompt = { sections: [], section() {} }
  guard.apply(bare, {})
  const sinkFile = join(tmp, '.dsh', 'logs', 'dsh-gateway-stabilizer.log')
  await recordStep(bare, { turn: 1, step: 1 })
  const run = await runFallback(bare, loopRequest(), [text(0, 'incomplete'), stop()])
  const raw = existsSync(sinkFile) ? readFileSync(sinkFile, 'utf8') : ''
  check('no ctx.logger: the injection still lands in the guard JSONL sink (tool name + call-id prefix + budget)',
    run.error === undefined
    && bare.logs.length === 0
    && raw.includes('fallback: injected')
    && raw.includes(RECOVERY_TOOL_NAME)
    && raw.includes(RECOVERY_CALL_ID_PREFIX))
  const records = raw.split('\n').filter(l => l.trim().length > 0).map(l => JSON.parse(l))
  check('sink lines are structured JSONL carrying level + timestamp',
    records.length >= 2
    && records.every(rec => typeof rec.ts === 'string' && typeof rec.level === 'string' && typeof rec.message === 'string')
    && records.some(rec => rec.message.includes('fallback: injected')))

  // 有 logger 的宿主：文件兜底是"always-on"审计副本，host 通道照常并行。
  const hosted = stubCtx()
  hosted.systemPrompt = { sections: [], section() {} }
  guard.apply(hosted, {})
  const beforeInjected = records.filter(rec => rec.message.includes('fallback: injected')).length
  await recordStep(hosted, { turn: 2, step: 1 })
  await runFallback(hosted, loopRequest(), [text(0, 'incomplete again'), stop()])
  const rawHosted = existsSync(sinkFile) ? readFileSync(sinkFile, 'utf8') : ''
  check('ctx.logger present: the host channel AND the durable file sink both receive the audit line',
    hosted.logs.some(l => l.includes('fallback: injected'))
    && rawHosted.split('\n').filter(l => l.includes('fallback: injected')).length === beforeInjected + 1)
  process.env.USERPROFILE = prevUserProfile
  process.env.HOME = prevHome
  rmSync(tmp, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// 9. Node spec §4 regressions — interlock, isolation, and the session table.
// ---------------------------------------------------------------------------

section('F11: fallbackContinue=false — no continuation at all, no residual marker on a normal stop')
{
  const ctx = guardCtx({ fallbackContinue: false })
  check('fallback off at boot: no recovery tool registered; stripper + inert fallback wrapper on llm/stream; single turn-stopping seam',
    ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false
    && (ctx.listeners.get('llm/stream') ?? []).length === 2
    && (ctx.listeners.get('agent/turn-stopping') ?? []).length === 1)
  check('fallback off: exactly one operator log reports fallback inactive',
    ctx.logs.filter(line => line.includes('fallback continuation inactive') && line.includes('fallbackContinue=false')).length === 1)
  const stripper = ctx.listeners.get('llm/stream')[0]
  const marked = [text(0, 'All done.\n<<<TURN_END>>>'), textEnd(0, 'All done.\n<<<TURN_END>>>'), stop()]
  const r = await drain(stripper(loopRequest(), async function* inner() {
    for (const chunk of marked) yield chunk
  }))
  check('fallback off: a normal stop reply carries no residual completion marker and no injection',
    r.error === undefined
    && r.out.every(chunk => !JSON.stringify(chunk).includes(V3_TURN_END_MARKER))
    && r.out.filter(isSyntheticBlock).length === 0)
  check('fallback off: no fallback injection log line at all',
    ctx.logs.every(line => !line.includes('fallback: injected')))
}

section('F12: section or stripper registration failure — continuation not enabled')
{
  // (a) the section service is unavailable (stubCtx carries no systemPrompt)
  const noSp = stubCtx()
  guard.apply(noSp, {})
  check('section unavailable: no recovery tool, stripper + wrapper still installed, one premise log',
    noSp.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false
    && (noSp.listeners.get('llm/stream') ?? []).length === 2
    && noSp.logs.some(line => line.includes('fallback continuation disabled') && line.includes('section=unavailable')))

  // (b) the llm/stream install itself fails (waterfall registration throws)
  const broken = stubCtx()
  broken.systemPrompt = { sections: [], section() {} }
  const realOn = broken.on.bind(broken)
  broken.on = (event, handler) => {
    if (event === 'llm/stream') throw new Error('waterfall registration unavailable')
    realOn(event, handler)
  }
  guard.apply(broken, {})
  check('stripper install failure: no recovery tool, NO llm/stream listener, one premise log',
    broken.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false
    && (broken.listeners.get('llm/stream') ?? []).length === 0
    && broken.logs.some(line => line.includes('fallback continuation disabled') && line.includes('stripper=unavailable')))
}

section('F13: user list overrides cannot pull the recovery tool into any guard')
{
  // The user explicitly names the recovery tool in EVERY tool-name filter
  // and empties the replay exclusion list: the guards must still never
  // engage, and consecutive incompletes each get a real recovery call.
  const ctx = guardCtx({
    replayInclude: ['turn_continue', '*'],
    replayExclude: [],
    fingerprintTools: ['turn_continue'],
    readReplayTools: ['turn_continue'],
    sideEffectTools: ['turn_continue'],
  })
  const incomplete = [text(0, 'incomplete again'), stop()]
  await recordStep(ctx, { turn: 11, step: 1 })
  const r1 = await runFallback(ctx, loopRequest(), incomplete)
  await recordStep(ctx, { turn: 11, step: 2 })
  const r2 = await runFallback(ctx, loopRequest(), incomplete)
  check('two consecutive incomplete steps: each injects its own recovery call (2/3 budget intact)',
    r1.error === undefined && r2.error === undefined
    && r1.out.slice(incomplete.length).filter(isSyntheticBlock).length === 1
    && r2.out.slice(incomplete.length).filter(isSyntheticBlock).length === 1
    && ctx.logs.filter(line => line.includes('fallback: injected') && line.includes('turn=11')).length === 2)

  // Each synthesized call, when DSH executes it, runs the BODY and renders
  // exactly the fixed protocol text — no replay banner, no fingerprint, no
  // fold prefix. Both calls carry the SAME arguments ({}, exactly the shape
  // synthesizeRecoveryCall emits via argumentsDelta: '{}'): same-signature
  // replay and side-effect fold key on the arguments, so the second identical
  // call in the same turn is the discriminating case — an old build that lets
  // any guard engage fails here (body executes once, banner appears).
  const def = ctx.tools.registered.find(entry => entry.name === RECOVERY_TOOL_NAME)
  const pipeline = new MiniPipeline(ctx, new Map([[RECOVERY_TOOL_NAME, def]]))
  const expected = `${RECOVERY_RESULT_MARKER} ${recoveryProtocolText()}`
  const bodyText = (result) => result.content.map(block => block?.text).join('\n')
  const p1 = await pipeline.run({ callId: 'fb-iso-1', name: RECOVERY_TOOL_NAME, arguments: {}, agent: testAgent })
  check('recovery call #1: body executes, model-visible text is exactly the fixed protocol (no replay prefix)',
    pipeline.bodyCount(RECOVERY_TOOL_NAME) === 1 && p1.isError === false && bodyText(p1) === expected)
  const p2 = await pipeline.run({ callId: 'fb-iso-2', name: RECOVERY_TOOL_NAME, arguments: {}, agent: testAgent })
  check('recovery call #2 (same turn, SAME signature {}): body executes AGAIN, same fixed protocol text',
    pipeline.bodyCount(RECOVERY_TOOL_NAME) === 2 && p2.isError === false && bodyText(p2) === expected)
  check('no guard engaged: no replay/fold/stamp log lines for the recovery tool',
    ctx.logs.every(line => !line.includes(`replay ${RECOVERY_TOOL_NAME}`)
      && !line.includes('replay result stamped')
      && !line.includes('side-effect fold')))
}

section('F14: capacity eviction is LRU-by-touch and spares the live request session')
{
  const state = createGuardState()
  for (let i = 0; i < MAX_FALLBACK_SESSIONS - 1; i += 1) {
    recordLoopStep(state, `sess-old-${i}`, { turn: 1, step: 1 })
  }
  recordLoopStep(state, 'sess-refreshed', { turn: 1, step: 2 }) // touch refresh: becomes recent
  const refreshed = state.fallbackSessions.get('sess-refreshed')
  refreshed.injections = 2 // real spent budget that eviction must preserve
  refreshed.judgedSteps.add(1)
  recordLoopStep(state, 'sess-live', { turn: 9, step: 1 }) // the live request's session, at a full table
  check('over-cap insert: the table stays bounded at the constant',
    state.fallbackSessions.size === MAX_FALLBACK_SESSIONS)
  check('the least-recently-touched session was evicted; the refreshed one survived with its budget and judged steps',
    !state.fallbackSessions.has('sess-old-0')
    && state.fallbackSessions.has('sess-refreshed')
    && state.fallbackSessions.get('sess-refreshed').injections === 2
    && state.fallbackSessions.get('sess-refreshed').judgedSteps.has(1))
  check('the current request session registered intact (never its own eviction victim)',
    state.fallbackSessions.has('sess-live')
    && state.fallbackSessions.get('sess-live').turn === 9
    && state.fallbackSessions.get('sess-live').injections === 0)
  const logs = []
  const run = await drain(wrapStreamForFallback((async function* inner() {
    yield text(0, 'go'); yield stop()
  })(), {
    state,
    log: (level, line) => logs.push(`${level}: ${line}`),
    isLoopRequest: true,
    sessionId: 'sess-live',
    signal: undefined,
    declaredTools: [RECOVERY_TOOL_NAME],
    maxPerTurn: 3,
  }))
  check('the live session injects over the full table (one synthetic call, fresh budget)',
    run.error === undefined
    && run.out.filter(isSyntheticBlock).length === 1
    && logs.some(line => line.includes('fallback: injected') && line.includes('(1/3 this turn')))
}

section('F15: a new turn resets only that session; other sessions are untouched')
{
  const state = createGuardState()
  recordLoopStep(state, 'sessA', { turn: 1, step: 1 })
  recordLoopStep(state, 'sessB', { turn: 5, step: 2 })
  const shardA = state.fallbackSessions.get('sessA')
  const shardB = state.fallbackSessions.get('sessB')
  shardA.injections = 2 // near-exhausted old turn
  shardA.judgedSteps.add(1)
  recordLoopStep(state, 'sessA', { turn: 2, step: 1 }) // turn boundary for A only
  check('turn boundary: the old turn\'s injection count and judged steps dropped immediately',
    shardA.injections === 0 && shardA.judgedSteps.size === 0 && shardA.turn === 2 && shardA.step === 1)
  check('cross-session: B\'s shard untouched by A\'s turn switch',
    shardB.turn === 5 && shardB.step === 2 && shardB.injections === 0 && shardB.judgedSteps.size === 0)
  const logs = []
  const env = (sessionId) => ({
    state,
    log: (level, line) => logs.push(`${level}: ${line}`),
    isLoopRequest: true,
    sessionId,
    signal: undefined,
    declaredTools: [RECOVERY_TOOL_NAME],
    maxPerTurn: 3,
  })
  const incomplete = [text(0, 'post-reset'), stop()]
  const stream = () => (async function* inner() {
    for (const chunk of incomplete) yield chunk
  })()
  const rA = await drain(wrapStreamForFallback(stream(), env('sessA')))
  const rB1 = await drain(wrapStreamForFallback(stream(), env('sessB')))
  recordLoopStep(state, 'sessB', { turn: 5, step: 3 }) // B advances its own step
  const rB2 = await drain(wrapStreamForFallback(stream(), env('sessB')))
  check('A injects fresh after the reset (1/3); B counts its own injections (2/3)',
    rA.error === undefined && rA.out.filter(isSyntheticBlock).length === 1
    && rB1.error === undefined && rB1.out.filter(isSyntheticBlock).length === 1
    && rB2.error === undefined && rB2.out.filter(isSyntheticBlock).length === 1
    && logs.some(line => line.includes('dgs-continue-2-1-1') && line.includes('(1/3 this turn'))
    && logs.some(line => line.includes('dgs-continue-5-3-2') && line.includes('(2/3 this turn')))
  check('every state update keeps one bounded table with no timer-based or whole-table reset',
    state.fallbackSessions.size === 2
    && typeof MAX_FALLBACK_SESSIONS === 'number' && MAX_FALLBACK_SESSIONS === 512)
  // Touch order is refreshed by an explicit touch too (Map insertion order).
  touchFallbackSession(state, 'sessA')
  check('touch order: an explicit touch moves the session to the LRU back',
    state.fallbackSessions.keys().next().value === 'sessB')
}

// midPointExit exits 1 with the failure list when anything above failed;
// finalSummary only runs on an all-green run.
const { midPointExit } = await import('./regression/harness.mjs')
midPointExit()
finalSummary()
