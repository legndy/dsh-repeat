#!/usr/bin/env node
/**
 * v3.5.0 — settings page & hot switches: offline invariant suite.
 *
 * Pins (node spec 设置页与开关 / 生效与验证):
 *   1. the settings projection picks EXACTLY the exposed switches plus the
 *      three env-fact diagnostics — nothing else becomes a form field;
 *   2. env precedence stays boot-time: TLG_V3 beats config v3Mode for the
 *      whole process, an invalid TLG_V3 warns and falls back, TLG_DISABLE=1
 *      installs nothing (zero listeners/tools);
 *   3. switching a switch OFF in the same process applies to the NEXT
 *     request/turn: fallback continue stops injecting (the spec's own
 *     example), the per-turn budget reads live, TURN_END off disengages the
 *     fallback and the v3 steer/compliance seam, replayExclude/replayMode/
 *     replayAfter and receiptCheck take effect without a remount;
 *   4. the client bundle registers the tool-ledger-guard settings.section in
 *     the minimal loader stub and drives the config-form read/write interface
 *     end-to-end (snapshot → derive → user action → form.set);
 *   5. the packaging face: exports["./client"], dsh.client (web + settings
 *     inject edge), and the boot-time env-fact expressions in the mount row.
 *
 * Run: node tests/settings.test.mjs   (exit 0 = all green)
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as pathJoin } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
// Home isolation FIRST (suite-home.mjs): apply() below always writes the
// operator audit under the (temp) home.
import './suite-home.mjs'
import { createVolatile, updateVolatile } from '@deepseek-ai/cosmokit'
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import {
  guard,
  check,
  section,
  stubCtx,
  MiniPipeline,
  makeTools,
  agent as testAgent,
  finalSummary,
} from './regression/harness.mjs'
import { runPreStep, makeFakeSession, fakeUserMessage, fakeAssistantMessage, fakeToolUseBlock, fakeToolResult, triggerFinalWatch } from './regression/fixtures.mjs'
import { Config } from '../plugin/lib/config.js'
import { RECOVERY_TOOL_NAME } from '../plugin/index.js'
import { V3_SECTION_TEXT } from '../plugin/lib/turn-end.js'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PLUGIN = pathJoin(HERE, '..', 'plugin')

/** A volatile-ref config: what apply() receives after a settings write. */
const live = (fields) => {
  const out = {}
  for (const [key, value] of Object.entries(fields)) out[key] = createVolatile(value)
  return out
}

/** Apply with the TURN_END premises in place (systemPrompt stand-in). */
function guardCtx(config = {}) {
  const ctx = stubCtx()
  ctx.systemPrompt = { sections: [], section(def) { this.sections.push(def) } }
  guard.apply(ctx, config)
  return ctx
}

const SID = 'sess-settings'
function recordStep(ctx, { turn, step }) {
  return runPreStep(ctx, {
    agent: { id: 'agent-settings', session: { id: SID } },
    messages: [],
    turn,
    step,
    signal: new AbortController().signal,
  }, { kind: 'enter', messages: [] })
}

function loopRequest(tools = ['turn_continue', 'read']) {
  return markAgentLoopRequest({
    provider: 'test', model: 'test-model', messages: [],
    tools: tools.map(name => ({ name, description: '', parameters: {} })),
    sessionId: SID,
  })
}

async function drain(generator) {
  const out = []
  try { for await (const chunk of generator) out.push(chunk) } catch (error) { return { out, error } }
  return { out, error: undefined }
}

async function runFallback(ctx, options, chunks) {
  const listener = ctx.listeners.get('llm/stream').at(-1)
  return drain(listener(options, async function* inner() {
    for (const chunk of chunks) yield chunk
  }))
}

const text = (str) => ({ type: 'text-delta', index: 0, text: str })
const stop = () => ({ type: 'finish', reason: { kind: 'stop' } })
const incomplete = [text('still going'), stop()]
const isSynthetic = (chunk) => chunk?.type === 'block-end' && chunk.block?.type === 'tool-call' && chunk.block?.name === 'turn_continue'

/** The loader's post-commit step, mimicked: hand each volatile path to the
 *  plugin's loader/volatile-update listeners exactly as cordis emits them. */
function emitVolatileUpdate(ctx, paths) {
  for (const cb of ctx.listeners.get('loader/volatile-update') ?? []) cb(paths)
}

// Minimal react stub for headless component rendering (S7). Defined before
// any suite runs: S7 executes while this module is still evaluating.
let hookCell
let hookCursor
function hookReset() { hookCell = {}; hookCursor = 0 }
// Re-render semantics: rewind the cursor but KEEP the state cells, so a fresh
// render reads the state written by earlier interactions (S7 uses this to
// observe the reset toast's local state).
function hookKeep() { hookCursor = 0 }
function minimalReact() {
  return {
    // React puts children on props; the walk keeps the kids array too.
    createElement(type, props, ...kids) {
      const merged = { ...(props ?? {}) }
      if (kids.length === 1) merged.children = kids[0]
      else if (kids.length > 1) merged.children = kids
      return { type, props: merged, kids }
    },
    useState(init) {
      const key = hookCursor++
      if (!(key in hookCell)) hookCell[key] = typeof init === 'function' ? init() : init
      return [hookCell[key], (next) => { hookCell[key] = typeof next === 'function' ? next(hookCell[key]) : next }]
    },
    useMemo(fn) { return fn() },
    useCallback(fn) { return fn },
    useEffect() { },
    useSyncExternalStore(_subscribe, get) { return get() },
  }
}
function collect(node, probe, out = []) {
  if (Array.isArray(node)) { for (const item of node) collect(item, probe, out); return out }
  if (node === null || typeof node !== 'object') return out
  if (probe(node)) out.push(node)
  for (const kid of node.kids ?? []) collect(kid, probe, out)
  return out
}
// Flush detached promise continuations (the write path's .then settles one
// microtask after form.set resolves) — a deterministic microtask drain, no
// timers involved.
const tick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }

// ---------------------------------------------------------------------------
// S1 — the settings projection: exactly the exposed switches + env facts.
// ---------------------------------------------------------------------------

section('S1: volatile projection set (what the settings page may edit)')
{
  const dict = Config.dict
  const projected = Object.keys(dict).filter(key => dict[key]?.meta?.volatile === true).sort()
  const expected = [
    'autoNudge', 'declarationLint', 'envLockDisable', 'envLockV3', 'envV3Mode',
    'fallbackContinue', 'fallbackMaxPerTurn', 'readReplayMode', 'receiptCheck',
    'replayAfter', 'replayExclude', 'replayMode', 'sideEffectPolicy', 'v3Mode',
  ].sort()
  check('exactly the 11 exposed switches + 3 env-fact diagnostics are volatile', JSON.stringify(projected) === JSON.stringify(expected))
  check('non-exposed knobs stay ordinary config (no auto form fields)',
    ['replayInclude', 'fingerprintTools', 'cardTools', 'reanchorAfter', 'v3MaxSteers']
      .every(key => dict[key]?.meta?.volatile !== true))
  check('observe carries no settings form field (volatile projection revoked)',
    dict.observe?.meta?.volatile !== true)
  check('env-fact diagnostics default inert (plain deployments see no hints)',
    dict.envLockV3.meta.default === false && dict.envLockDisable.meta.default === false
    && dict.envV3Mode?.meta?.default === '')
}

// ---------------------------------------------------------------------------
// S2 — env precedence stays boot-time.
// ---------------------------------------------------------------------------

section('S2: TLG_V3 / TLG_DISABLE boot-level precedence')
{
  const prev = process.env.TLG_V3
  const warnSpy = []
  const realWarn = console.warn
  console.warn = (message) => { warnSpy.push(String(message)); realWarn.call(console, message) }
  try {
    process.env.TLG_V3 = 'active'
    const ctx = guardCtx({ v3Mode: 'off' })
    check('TLG_V3 beats config v3Mode at boot (v3=active in the summary, protocol seam mounted)',
      ctx.logs.some(line => line.includes('active:') && line.includes('v3=active'))
      && (ctx.listeners.get('agent/turn-stopping') ?? []).length === 2)
    process.env.TLG_V3 = 'bogus'
    const ctx2 = guardCtx({})
    check('an invalid TLG_V3 warns once and falls back to the config value',
      warnSpy.filter(line => line.includes('TLG_V3="bogus" invalid')).length === 1
      && ctx2.logs.some(line => line.includes('active:') && line.includes('v3=shadow')))
  } finally {
    if (prev === undefined) delete process.env.TLG_V3
    else process.env.TLG_V3 = prev
  }
  const prevDisable = process.env.TLG_DISABLE
  try {
    process.env.TLG_DISABLE = '1'
    const ctx3 = stubCtx()
    guard.apply(ctx3, {})
    check('TLG_DISABLE=1: pass-through — no listeners, no recovery tool, one operator warn',
      ctx3.listeners.size === 0
      && ctx3.tools.registered.length === 0
      && warnSpy.filter(line => line.includes('TLG_DISABLE=1')).length === 1)
  } finally {
    if (prevDisable === undefined) delete process.env.TLG_DISABLE
    else process.env.TLG_DISABLE = prevDisable
    console.warn = realWarn
  }
  check('env facts surface in the boot summary when set (envV3=/envDisable=)',
    (() => {
      const prevV3 = process.env.TLG_V3
      try {
        process.env.TLG_V3 = 'shadow'
        const ctx = guardCtx({})
        return ctx.logs.some(line => line.includes('envV3=shadow') && line.includes('envDisable=false'))
      } finally {
        if (prevV3 === undefined) delete process.env.TLG_V3
        else process.env.TLG_V3 = prevV3
      }
    })())
}

// ---------------------------------------------------------------------------
// S3 — the spec's own example: same process, switch off ⇒ no longer injects.
// ---------------------------------------------------------------------------

section('S3: fallback continue hot off (volatile refs, no remount)')
{
  const refs = live({ fallbackContinue: true, fallbackMaxPerTurn: 3, v3Mode: 'shadow' })
  const ctx = guardCtx(refs)
  await recordStep(ctx, { turn: 1, step: 1 })
  const r1 = await runFallback(ctx, loopRequest(), incomplete)
  check('switch on: the incomplete step injects the recovery call',
    r1.error === undefined && r1.out.slice(incomplete.length).filter(isSynthetic).length === 1)

  updateVolatile(refs.fallbackContinue, createVolatile(false))
  emitVolatileUpdate(ctx, [['fallbackContinue']])
  await recordStep(ctx, { turn: 1, step: 2 })
  const r2 = await runFallback(ctx, loopRequest(), incomplete)
  check('switch flipped OFF in-process: the next incomplete step is NOT injected (stream byte-identical)',
    r2.error === undefined && r2.out.length === incomplete.length
    && ctx.logs.some(line => line.includes('volatile config updated: fallbackContinue')))
  check('switch flipped OFF in-process: the recovery tool leaves the request declarations (unregistered, no half-open state)',
    ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false
    && ctx.logs.some(line => line.includes('recovery tool unregistered (volatile-update)')))

  updateVolatile(refs.fallbackContinue, createVolatile(true))
  emitVolatileUpdate(ctx, [['fallbackContinue']])
  await recordStep(ctx, { turn: 1, step: 3 })
  const r3 = await runFallback(ctx, loopRequest(), incomplete)
  check('switch back ON (boot-registered machinery): injection resumes',
    r3.error === undefined && r3.out.slice(incomplete.length).filter(isSynthetic).length === 1)
  check('switch back ON in-process: the recovery tool re-registers (back in the declarations)',
    ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === true)

  updateVolatile(refs.fallbackMaxPerTurn, createVolatile(1))
  emitVolatileUpdate(ctx, [['fallbackMaxPerTurn']])
  await recordStep(ctx, { turn: 2, step: 1 })
  await runFallback(ctx, loopRequest(), incomplete)
  await recordStep(ctx, { turn: 2, step: 2 })
  const r5 = await runFallback(ctx, loopRequest(), incomplete)
  check('per-turn budget reads live (1): the second incomplete step ends the turn with the error',
    r5.error instanceof Error && r5.error.message.includes('fallback budget'))

  updateVolatile(refs.v3Mode, createVolatile('off'))
  emitVolatileUpdate(ctx, [['v3Mode']])
  await recordStep(ctx, { turn: 3, step: 1 })
  const r6 = await runFallback(ctx, loopRequest(), incomplete)
  check('TURN_END flipped OFF in-process: the fallback disengages with it (runtime premise)',
    r6.error === undefined && r6.out.length === incomplete.length)
  check('TURN_END flipped OFF in-process: the recovery tool leaves the declarations with it',
    ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false)
  updateVolatile(refs.v3Mode, createVolatile('shadow'))
  emitVolatileUpdate(ctx, [['v3Mode']])
  await recordStep(ctx, { turn: 3, step: 2 })
  const r7 = await runFallback(ctx, loopRequest(), incomplete)
  check('TURN_END back on: the fallback engages again (same process)',
    r7.error === undefined && r7.out.slice(incomplete.length).filter(isSynthetic).length === 1
    && ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === true)
}

// ---------------------------------------------------------------------------
// S3b — boot-off machinery assembles at runtime: 关→开无需重载（含提示段）。
// ---------------------------------------------------------------------------

section('S3b: boot-off TURN_END/fallback assembles on a runtime flip (no remount)')
{
  const refs = live({ fallbackContinue: false, fallbackMaxPerTurn: 3, v3Mode: 'off' })
  const ctx = guardCtx(refs)
  check('boot off: no recovery tool registered; the protocol section renders EMPTY text (off renders nothing)',
    ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false
    && ctx.systemPrompt.sections.length === 1
    && ctx.systemPrompt.sections[0].text() === '')
  await recordStep(ctx, { turn: 1, step: 1 })
  const r1 = await runFallback(ctx, loopRequest(), incomplete)
  check('boot off: an incomplete step is NOT injected',
    r1.error === undefined && r1.out.length === incomplete.length)
  updateVolatile(refs.v3Mode, createVolatile('shadow'))
  emitVolatileUpdate(ctx, [['v3Mode']])
  updateVolatile(refs.fallbackContinue, createVolatile(true))
  emitVolatileUpdate(ctx, [['fallbackContinue']])
  check('flipped ON in-process: the recovery tool joins the declarations and the section teaches the marker again',
    ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === true
    && ctx.systemPrompt.sections[0].text() === V3_SECTION_TEXT)
  await recordStep(ctx, { turn: 1, step: 2 })
  const r2 = await runFallback(ctx, loopRequest(), incomplete)
  check('flipped ON in-process: the next incomplete step IS injected (no restart, no reload)',
    r2.error === undefined && r2.out.slice(incomplete.length).filter(isSynthetic).length === 1)
  updateVolatile(refs.fallbackContinue, createVolatile(false))
  emitVolatileUpdate(ctx, [['fallbackContinue']])
  check('flipped OFF again: the recovery tool leaves the declarations (bidirectional, state consistent)',
    ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false)
}

// ---------------------------------------------------------------------------
// S3c — a failed recovery-tool register/dispose is visible and self-heals on
// the next pre-step (never waits for another manual settings change).
// ---------------------------------------------------------------------------

section('S3c: recovery assembly failures retry via microtask/next pre-step and report the real cause')
{
  {
    const ctx = stubCtx()
    ctx.systemPrompt = { sections: [], section(def) { this.sections.push(def) } }
    const realRegister = ctx.tools.register.bind(ctx.tools)
    let attempts = 0
    ctx.tools.register = (def) => {
      attempts += 1
      if (attempts <= 2) throw new Error('register boom')
      return realRegister(def)
    }
    guard.apply(ctx, {})
    check('boot registration failure: tool stays absent, boot log names the real cause (no empty reason list), no false toggle hint',
      ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false
      && ctx.logs.some(line => line.includes('recovery tool registration failed') && line.includes('register boom'))
      && ctx.logs.some(line => line.includes('recovery tool not registered') && line.includes('registration failed: register boom'))
      && !ctx.logs.some(line => line.includes('recovery tool not registered ()'))
      && !ctx.logs.some(line => line.includes('recovery tool registration failed') && line.includes('switching the switch/mode on re-registers')))
    await tick()
    check('the boot failure schedules exactly one microtask retry (it fails too, no self-spin)',
      attempts === 2 && ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false)
    await recordStep(ctx, { turn: 1, step: 1 })
    check('the next pre-step automatically retries registration and heals (tool declared, attempt 3)',
      attempts === 3 && ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === true
      && ctx.logs.some(line => line.includes('recovery tool registered (pre-step)')))
  }
  {
    const ctx = stubCtx()
    ctx.systemPrompt = { sections: [], section(def) { this.sections.push(def) } }
    const realRegister = ctx.tools.register.bind(ctx.tools)
    let disposeAttempts = 0
    let failFirstDispose = true
    ctx.tools.register = (def) => {
      const dispose = realRegister(def)
      return () => {
        disposeAttempts += 1
        if (failFirstDispose) {
          failFirstDispose = false
          throw new Error('dispose boom')
        }
        dispose()
      }
    }
    const refs = live({ fallbackContinue: true, fallbackMaxPerTurn: 3, v3Mode: 'shadow' })
    guard.apply(ctx, refs)
    check('boot: recovery tool registered before any failure', ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME))
    updateVolatile(refs.fallbackContinue, createVolatile(false))
    emitVolatileUpdate(ctx, [['fallbackContinue']])
    check('dispose throw: logged honestly, declaration may remain stale, unregistered line is NOT emitted',
      ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === true
      && disposeAttempts === 1
      && ctx.logs.some(line => line.includes('recovery tool disposal failed') && line.includes('dispose boom'))
      && !ctx.logs.some(line => line.includes('recovery tool unregistered')))
    await tick()
    check('the microtask retry succeeds before the next pre-step captures declarations (stale tool removed)',
      disposeAttempts === 2
      && ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false
      && ctx.logs.some(line => line.includes('recovery tool unregistered (retry)')))
    await recordStep(ctx, { turn: 1, step: 1 })
    check('a healed disposal is not repeated by the next pre-step',
      disposeAttempts === 2
      && ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false
      && !ctx.logs.some(line => line.includes('recovery tool unregistered (pre-step)')))
  }
  {
    const prev = process.env.TLG_V3
    try {
      process.env.TLG_V3 = 'off'
      const ctx = guardCtx({ fallbackContinue: false })
      check('TLG_V3=off + fallbackContinue=false boot hint names both causes (no incomplete unset-only instruction)',
        ctx.logs.some(line => line.includes('fallbackContinue=false') && line.includes('v3Mode=off')
          && line.includes('fallbackContinue is off') && line.includes('enable that switch')))
    } finally {
      if (prev === undefined) delete process.env.TLG_V3
      else process.env.TLG_V3 = prev
    }
  }
}

// ---------------------------------------------------------------------------
// S4 — replay switches hot (replayExclude / replayMode / replayAfter).
// ---------------------------------------------------------------------------

section('S4: replay switches read live')
{
  const demoTool = {
    name: 'demo_tool',
    output: { render: (_args, value) => [{ type: 'text', text: `demo:${value}` }] },
    async execute() { return 'body' },
  }
  const call = (pipeline, n) => pipeline.run({ callId: `d-${n}`, name: 'demo_tool', arguments: { x: 1 }, agent: testAgent })
  const bodies = (pipeline) => pipeline.bodyCount('demo_tool')

  {
    const refs = live({ replayExclude: ['wait_agent'] })
    const ctx = guardCtx(refs)
    const pipeline = new MiniPipeline(ctx, new Map([['demo_tool', demoTool]]))
    await call(pipeline, 1)
    await call(pipeline, 2)
    check('boot list: the 2nd same-signature call replays (body ran once)',
      bodies(pipeline) === 1 && ctx.logs.some(line => line.includes('replay demo_tool')))
    updateVolatile(refs.replayExclude, createVolatile(['demo_tool']))
    await call(pipeline, 3)
    await call(pipeline, 4)
    check('exclude list edited in-process: the tool leaves the replay path (body runs again)',
      bodies(pipeline) === 3)
    updateVolatile(refs.replayExclude, createVolatile(['wait_agent']))
    emitVolatileUpdate(ctx, [['replayExclude']])
    await call(pipeline, 5)
    await call(pipeline, 6)
    check('exclude list restored: the next same-signature call replays again (no new body run)',
      bodies(pipeline) === 3 && ctx.logs.some(line => line.includes('replay demo_tool (d-5) count=5')))
  }
  {
    const refs = live({ replayMode: 'all' })
    const ctx = guardCtx(refs)
    const pipeline = new MiniPipeline(ctx, new Map([['demo_tool', demoTool]]))
    await call(pipeline, 1)
    await call(pipeline, 2)
    check('mode all: replay on', bodies(pipeline) === 1)
    updateVolatile(refs.replayMode, createVolatile('off'))
    await call(pipeline, 3)
    await call(pipeline, 4)
    check('mode flipped off in-process: records only, never replays', bodies(pipeline) === 3)
    updateVolatile(refs.replayMode, createVolatile('mutating'))
    await call(pipeline, 5)
    await call(pipeline, 6)
    check('mode mutating: a non-mutator stays outside the replay path', bodies(pipeline) === 5)
  }
  {
    const refs = live({ replayAfter: 4 })
    const ctx = guardCtx(refs)
    const pipeline = new MiniPipeline(ctx, new Map([['demo_tool', demoTool]]))
    await call(pipeline, 1)
    await call(pipeline, 2)
    await call(pipeline, 3)
    check('threshold 4: three repeats still execute fresh', bodies(pipeline) === 3)
  updateVolatile(refs.replayAfter, createVolatile(2))
  await call(pipeline, 4)
  check('threshold lowered to 2 in-process: the 4th call replays', bodies(pipeline) === 3
    && ctx.logs.some(line => line.includes('replay demo_tool') && line.includes('count=4')))
  // m2: a runtime volatile update carrying an out-of-range integer keeps the
  // floor AND warns once per distinct value (enumReader precedent) — never a
  // silent floor.
  updateVolatile(refs.replayAfter, createVolatile(1))
  emitVolatileUpdate(ctx, [['replayAfter']])
  await call(pipeline, 5)
  await call(pipeline, 6)
  check('runtime replayAfter=1 (below min 2): floor 4 kept, one warn for the bad value',
    bodies(pipeline) === 3
    && ctx.logs.filter(line => line.includes('replayAfter "1" invalid — keeping 4')).length === 1)
  updateVolatile(refs.replayAfter, createVolatile(2))
  await call(pipeline, 7)
  updateVolatile(refs.replayAfter, createVolatile(0))
  await call(pipeline, 8)
  check('a good value re-arms the warn latch: the next distinct bad value warns again (one line per value)',
    ctx.logs.filter(line => line.includes('replayAfter "0" invalid — keeping 4')).length === 1
    && ctx.logs.filter(line => line.includes('"1" invalid')).length === 1)
}
}

// ---------------------------------------------------------------------------
// S5 — watchdog telemetry hot (receiptCheck).
// ---------------------------------------------------------------------------

section('S5: receiptCheck reads live')
{
  const refs = live({ receiptCheck: 'annotate' })
  const ctx = guardCtx(refs)
  const sess = makeFakeSession()
  const sessAgent = { id: 'agent-watch', session: sess }
  const gap = (callId) => {
    sess.append('assistant/message', { turn: 0, step: 0, message: fakeAssistantMessage(`a-${callId}`, [fakeToolUseBlock(callId, 'read', { file_path: 'x' })]) })
    sess.append('tool/call', { turn: 0, step: 0, callId, name: 'read', arguments: JSON.stringify({ file_path: 'x' }) })
    sess.append('tool/result', { turn: 0, step: 0, message: fakeToolResult(callId, 'lost') }, { surface: false })
  }
  gap('cA')
  await runPreStep(ctx, { agent: sessAgent, messages: [] }, { kind: 'enter', messages: sess.deriveMessages() })
  triggerFinalWatch(ctx, sess.deriveMessages(), sess.id)
  check('annotate: the gap is logged operator-side exactly once',
    ctx.logs.filter(l => l.includes('settlement gap detected') && l.includes('cA')).length === 1)
  updateVolatile(refs.receiptCheck, createVolatile('off'))
  gap('cB')
  await runPreStep(ctx, { agent: sessAgent, messages: [] }, { kind: 'enter', messages: sess.deriveMessages() })
  triggerFinalWatch(ctx, sess.deriveMessages(), sess.id)
  check('flipped off in-process: a NEW gap goes undetected (check fully disabled)',
    ctx.logs.every(l => !l.includes('cB')))
  updateVolatile(refs.receiptCheck, createVolatile('annotate'))
  gap('cC')
  await runPreStep(ctx, { agent: sessAgent, messages: [] }, { kind: 'enter', messages: sess.deriveMessages() })
  triggerFinalWatch(ctx, sess.deriveMessages(), sess.id)
  check('flipped back on: new gaps are seen again (same process)',
    ctx.logs.filter(l => l.includes('settlement gap detected') && l.includes('cC')).length === 1)
}

// ---------------------------------------------------------------------------
// S6 — TURN_END mode hot (compliance seam engages/disengages live).
// ---------------------------------------------------------------------------

section('S6: v3Mode reads live in the compliance seam')
{
  const refs = live({ v3Mode: 'shadow' })
  const ctx = guardCtx(refs)
  const stopStream = [text('All done.'), stop()]
  await recordStep(ctx, { turn: 1, step: 1 })
  // The v3 compliance facts are recorded by the STRIPPER listener (the
  // outermost llm/stream wrapper); drive it directly, exactly as F7 does.
  const stripper = ctx.listeners.get('llm/stream')[0]
  await drain(stripper(loopRequest(), async function* inner() {
    for (const chunk of stopStream) yield chunk
  }))
  const steerListener = ctx.listeners.get('agent/turn-stopping').at(-1)
  steerListener({ agent: { id: 'agent-v3', session: { id: SID } }, turn: 1, signal: new AbortController().signal })
  check('shadow: a clean stop without the marker is recorded (compliance miss)',
    ctx.logs.some(line => line.includes('v3 shadow: clean stop WITHOUT marker')))
  updateVolatile(refs.v3Mode, createVolatile('off'))
  emitVolatileUpdate(ctx, [['v3Mode']])
  await recordStep(ctx, { turn: 2, step: 1 })
  await drain(stripper(loopRequest(), async function* inner() {
    for (const chunk of stopStream) yield chunk
  }))
  steerListener({ agent: { id: 'agent-v3', session: { id: SID } }, turn: 2, signal: new AbortController().signal })
  check('flipped off in-process: the compliance seam stays silent (no shadow line for turn=2)',
    ctx.logs.filter(line => line.includes('v3 shadow: clean stop WITHOUT marker')).length === 1
    && ctx.logs.some(line => line.includes('volatile config updated: v3Mode')))
}

// ---------------------------------------------------------------------------
// S7 — the client bundle in the minimal loader stub: registration + the
//      snapshot → derive → user action → form.set round trip.
// ---------------------------------------------------------------------------

section('S7: client module registers the settings.section and writes via configForms')
{
  const code = readFileSync(pathJoin(PLUGIN, 'lib', 'client.js'), 'utf8')
  check('bundle format: lazy-CJS factory registered under the package name, React from the shared table',
    code.includes('window.__ModuleLoader__.load({ id: "@local/tool-ledger-guard", factory: (require) => {')
    && code.trim().endsWith('return module.exports; } });')
    && code.includes('require("react")'))
  check('bundle hygiene: no ESM syntax, no DSH private source paths',
    !/^import\s/m.test(code) && !/^export\s/m.test(code) && !code.includes("require('@deepseek-ai/") && !code.includes('require("@deepseek-ai/'))

  let loaded
  const writes = []
  const mutates = []
  let slotSpec
  let slotComponent
  let snapValue = {
    v3Mode: 'off', fallbackContinue: true, fallbackMaxPerTurn: 3,
    replayMode: 'all', replayAfter: 2, replayExclude: ['wait_agent', 'job_output'],
    readReplayMode: 'replay', sideEffectPolicy: 'fold',
    receiptCheck: 'annotate', declarationLint: true, autoNudge: true,
    envLockV3: false, envLockDisable: false, envV3Mode: '',
  }
  const formStub = {
    set: async (field, value) => { writes.push([field, value]); return true },
    unset: async (field) => { writes.push(['unset', field]); return true },
    mutate: async (ops) => { mutates.push(ops); return true },
    getSnapshot: () => ({ status: 'ready', value: snapValue, revision: 4, writable: true }),
    subscribe: () => () => undefined,
  }
  const owner = {
    get(name) { return name === 'configForms' ? { get: () => formStub } : name === 'slots' ? this.slots : undefined },
    slots: {
      inject(slot, factory) {
        if (slot !== 'settings.section') throw new Error(`unexpected slot ${slot}`)
        const dispose = factory()
        return () => (typeof dispose === 'function' ? dispose() : undefined)
      },
      register(spec, component) { slotSpec = spec; slotComponent = component; return () => {} },
    },
    effect(fn) { fn() },
  }
  // Deterministic fake timers for the reset toast (m2): the hide callback is
  // recorded for the assertions below, never run by wall-clock.
  const timers = []
  const sandbox = {
    window: { __ModuleLoader__: { load(record) { loaded = record } } },
    require: (spec) => {
      if (spec === 'react') return minimalReact()
      throw new Error(`unexpected require ${spec}`)
    },
    console: { warn: () => {} },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
    clearTimeout: (id) => { const cell = timers[id - 1]; if (cell) cell.cleared = true },
  }
  vm.runInNewContext(code, sandbox, { filename: 'plugin/lib/client.js' })
  check('registered under the package name with an apply export',
    loaded?.id === '@local/tool-ledger-guard' && typeof loaded?.factory === 'function')
  const client = loaded.factory(sandbox.require)
  check('client apply registers the section spec (id/order/label/inject) against the slots service',
    typeof client?.apply === 'function')
  client.apply({ inject(names, wire) { for (const name of names) wire(owner) } })
  check('settings.section spec names the plugin namespace with a Chinese display label',
    slotSpec?.name === 'settings.section' && slotSpec?.id === 'tool-ledger-guard'
    && slotSpec?.order === 70 && slotSpec?.label?.() === '工具护栏'
    && typeof slotSpec?.inject === 'function')
  check('the registered component is a function carrying the form holder via inject props',
    typeof slotComponent === 'function' && typeof slotSpec.inject().formRef === 'object')

  // Helper: map each rendered control by its aria-label/label prop.
  const controlMapOf = (root) => {
    const controls = collect(root, el => el?.props && typeof el.props.onWrite === 'function' && typeof el.props.label === 'string')
    return new Map(controls.map(el => [el.props.label, el]))
  }

  // Render the section once with the minimal react: the rows must mirror the
  // snapshot (dependency + values), and a user action must reach form.set.
  hookReset()
  const tree = slotComponent({ ...slotSpec.inject(), close: () => {} })
  const sections = collect(tree, el => el?.type === 'section')
  const titles = sections.map(sec => sec.kids[0]?.kids[0]?.props?.children)
  check('the 5 spec groups render in order (TURN_END / 残缺续走 / 同签名重放 / 看门狗遥测 / 宣告尾检查)',
    JSON.stringify(titles) === JSON.stringify(['TURN_END 协议', '残缺续走', '同签名重放', '看门狗遥测', '宣告尾检查']))
  const controlByLabel = controlMapOf(tree)
  check('TURN_END off renders the continue switch + cap DISABLED with the dependency hint',
    controlByLabel.get('启用残缺续走')?.props?.disabled === true
    && controlByLabel.get('每回合注入上限')?.props?.disabled === true
    // Per-face exact counts (m1 fix): the dependency phrase appears exactly
    // once as the group TAG and exactly once as the group DESC — a global
    // count would be shape-fragile, and >= 1 lets duplicates through.
    && collect(tree, el => el?.props?.className === 'tlg-tag' && el.props.children === '依赖 TURN_END 协议').length === 1
    && collect(tree, el => el?.props?.className === 'tlg-section-desc' && typeof el.props.children === 'string' && el.props.children.startsWith('依赖 TURN_END 协议')).length === 1)
  const modeSelect = controlByLabel.get('协议模式')
  check('the mode select mirrors the snapshot value and offers exactly the three modes',
    modeSelect?.props?.value === 'off' && JSON.stringify(modeSelect?.props?.options) === JSON.stringify(['off', 'shadow', 'active']))
  const excludeBox = controlByLabel.get('排除名单')
  check('the exclusion textarea renders one tool name per line',
    excludeBox?.props?.value === 'wait_agent\njob_output')
  const chainSelect = controlByLabel.get('链式重放')
  const readSelect = controlByLabel.get('读类窗口回放')
  const foldSelect = controlByLabel.get('副作用折叠')
  check('the same-signature family renders as page controls: chain + read-window + fold selects, honest option sets, values mirrored',
    chainSelect?.props?.value === 'all' && JSON.stringify(chainSelect?.props?.options) === JSON.stringify(['all', 'mutating', 'off'])
    && readSelect?.props?.value === 'replay' && JSON.stringify(readSelect?.props?.options) === JSON.stringify(['replay', 'annotate', 'off'])
    && foldSelect?.props?.value === 'fold' && JSON.stringify(foldSelect?.props?.options) === JSON.stringify(['fold', 'off']))
  check('the replay group states the truth: trigger count chains-only, exclusion family-wide, all-off = real execution',
    (() => {
      const hints = collect(tree, el => el?.props?.className === 'tlg-section-desc').map(el => el.props?.children)
      return hints.some(t => typeof t === 'string' && t.includes('触发次数只约束链式重放'))
        && hints.some(t => typeof t === 'string' && t.includes('排除名单同时约束链式重放、读类窗口回放与副作用折叠'))
        && hints.some(t => typeof t === 'string' && t.includes('全部真实执行'))
    })())
  const lintSwitch = controlByLabel.get('启用宣告尾检查')
  check('switches mirror boolean values', lintSwitch?.props?.checked === true)

  // 未改动就失焦/提交不得写配置（不产生显式覆盖、不推高修订号）：把文本列表
  // 与数字控件真正渲染一层（可执行 hooks 的最小 react），对内部节点原样
  // blur 一次，form.set 必须保持零调用。
  hookReset()
  excludeBox.type(excludeBox.props).props.onBlur()
  const numberEl = controlByLabel.get('链式触发次数')
  const numberInput = collect(numberEl.type(numberEl.props), el => el?.type === 'input')[0]
  numberInput.props.onBlur()
  check('unchanged blur/submit writes nothing (text list and number both stay silent)',
    writes.length === 0)

  // User actions → config-form writes.
  await modeSelect.props.onWrite('active')
  await lintSwitch.props.onWrite(false)
  await excludeBox.props.onWrite(['wait_agent', 'job_output', 'terminal_read'])
  await tick()
  check('user edits submit through form.set with the parsed field values',
    JSON.stringify(writes) === JSON.stringify([
      ['v3Mode', 'active'], ['declarationLint', false], ['replayExclude', ['wait_agent', 'job_output', 'terminal_read']],
    ]))

  // Reset button calls form.mutate with unset ops for overridden fields only.
  const resetBtn = collect(tree, el => el?.props?.className === 'tlg-reset-btn')[0]
  check('reset button is enabled when snapshot differs from defaults', resetBtn?.props?.disabled === false)
  resetBtn.props.onClick()
  await tick()
  check('reset button unsets only overridden fields via atomic mutate',
    mutates.length === 1
    && JSON.stringify(mutates[0]) === JSON.stringify([
      { op: 'unset', path: ['v3Mode'] },
      { op: 'unset', path: ['replayExclude'] },
    ]))
  // m2 (design-mock parity): reset SUCCESS surfaces the mock's 「已恢复默认配置」
  // toast via the page's own .tlg-toast mechanism, armed to auto-hide at 1200ms
  // and WITHOUT the refusal error paragraph on the success path. Re-renders
  // use hookKeep() so the toast's local state written by the click survives.
  hookKeep()
  const treeToast = slotComponent({ ...slotSpec.inject(), close: () => {} })
  check('reset success shows exactly one 「已恢复默认配置」 toast (role=status) with the 1200ms auto-hide armed',
    collect(treeToast, el => el?.props?.className === 'tlg-toast' && el.props.children === '已恢复默认配置' && el.props.role === 'status').length === 1
    && timers.length === 1 && timers[0].ms === 1200 && timers[0].cleared !== true)
  timers[0].fn()
  hookKeep()
  const treeToastGone = slotComponent({ ...slotSpec.inject(), close: () => {} })
  check('the toast auto-hides once its timer fires (re-render: no toast, no refusal error)',
    collect(treeToastGone, el => el?.props?.className === 'tlg-toast').length === 0
    && collect(treeToastGone, el => el?.props?.className === 'tlg-error').length === 0)
  const model = client.deriveGroups({ envLockDisable: true })
  check('TLG_DISABLE fact: one banner, every control disabled',
    model.allDisabled === true && typeof model.banner === 'string' && model.banner.includes('TLG_DISABLE=1')
    && model.groups.every(group => group.controls.every(control => control.disabled === true)))
  const envV3 = client.deriveGroups({ v3Mode: 'shadow', envLockV3: true })
  check('TLG_V3 fact: the mode select is disabled with the env-decides hint',
    envV3.groups[0].controls[0].disabled === true
    && envV3.groups[0].controls[0].desc.includes('环境变量决定'))
  const envOff = client.deriveGroups({ v3Mode: 'shadow', envLockV3: true, envV3Mode: 'off' })
  check('TLG_V3=off env fact: every dependency derives from the EFFECTIVE mode',
    envOff.groups[0].controls[0].value === 'off'
    && envOff.groups[0].controls[0].desc.includes('当前生效 off')
    && envOff.groups[1].controls.every(control => control.disabled === true)
    && envOff.groups[1].desc?.includes('依赖 TURN_END 协议') === true)
  const protoShadow = client.deriveGroups({ v3Mode: 'shadow', autoNudge: true })
  const protoOff = client.deriveGroups({ v3Mode: 'off', autoNudge: true })
  check('autoNudge mirrors its premise: inert (disabled + honest hint) while TURN_END is non-off, live when off',
    protoShadow.groups[4].controls[1].disabled === true
    && protoShadow.groups[4].controls[1].desc.includes('暂不生效')
    && protoOff.groups[4].controls[1].disabled === false)
  check('sub-control dependencies: fallback off disables cap, replay off disables trigger, lint off disables autoNudge',
    client.deriveGroups({ v3Mode: 'shadow', fallbackContinue: false }).groups[1].controls[1].disabled === true
    && client.deriveGroups({ replayMode: 'off' }).groups[2].controls[1].disabled === true
    && client.deriveGroups({ v3Mode: 'off', declarationLint: false }).groups[4].controls[1].disabled === true)
  check('tool-list parsing: one name per line, blanks dropped',
    JSON.stringify(client.parseToolList(' a\n\nb \nc\n')) === JSON.stringify(['a', 'b', 'c'])
    && client.isIntAtLeast(2, 2) && !client.isIntAtLeast(1.5, 1) && !client.isIntAtLeast(0, 1))
  check('unchanged-list decision: parsed == current effective value stays silent, any difference writes',
    client.textListEquals(['a', 'b'], ['a', 'b']) === true
    && client.textListEquals(['a', 'b'], ['b', 'a']) === false
    && client.textListEquals(['a'], ['a', 'b']) === false
    && client.textListEquals(['a'], undefined) === false)
  check('isDefaultValue detects both value diffs and explicit user-layer overrides',
    client.isDefaultValue(client.DEFAULT_CFG) === true
    && client.isDefaultValue(client.DEFAULT_CFG, { v3Mode: 'shadow' }) === false
    && client.isDefaultValue({ ...client.DEFAULT_CFG, replayAfter: 3 }) === false)

  // Render-level display truth (m1/m3): an env-locked off must drive the page
  // from the effective mode; a non-off protocol must show the nudge as inert.
  snapValue = {
    v3Mode: 'shadow', fallbackContinue: true, fallbackMaxPerTurn: 3,
    replayMode: 'all', replayAfter: 2, replayExclude: [],
    readReplayMode: 'replay', sideEffectPolicy: 'fold',
    receiptCheck: 'annotate', declarationLint: true, autoNudge: true,
    envLockV3: true, envLockDisable: false, envV3Mode: 'off',
  }
  hookReset()
  const treeEnv = slotComponent({ ...slotSpec.inject(), close: () => {} })
  const ctlEnv = controlMapOf(treeEnv)
  const descsEnv = collect(treeEnv, el => el?.props?.className === 'tlg-desc' || el?.props?.className === 'tlg-section-desc')
    .map(el => el.props?.children)
  check('env-locked TLG_V3=off renders the truth: select shows effective off, continue group unavailable + dep hint',
    ctlEnv.get('协议模式')?.props?.value === 'off' && ctlEnv.get('协议模式')?.props?.disabled === true
    && ctlEnv.get('启用残缺续走')?.props?.disabled === true
    && ctlEnv.get('每回合注入上限')?.props?.disabled === true
    && descsEnv.some(t => typeof t === 'string' && t.includes('依赖 TURN_END 协议'))
    && descsEnv.some(t => typeof t === 'string' && t.includes('当前生效 off')))
  snapValue = {
    v3Mode: 'shadow', fallbackContinue: true, fallbackMaxPerTurn: 3,
    replayMode: 'all', replayAfter: 2, replayExclude: [],
    readReplayMode: 'replay', sideEffectPolicy: 'fold',
    receiptCheck: 'annotate', declarationLint: true, autoNudge: true,
    envLockV3: false, envLockDisable: false, envV3Mode: '',
  }
  hookReset()
  const treeShadow = slotComponent({ ...slotSpec.inject(), close: () => {} })
  const ctlShadow = controlMapOf(treeShadow)
  const descsShadow = collect(treeShadow, el => el?.props?.className === 'tlg-desc')
    .map(el => el.props?.children)
  check('non-off protocol renders the nudge switch inert (disabled + honest hint), continue stays available',
    ctlShadow.get('自动提醒')?.props?.disabled === true
    && descsShadow.some(t => typeof t === 'string' && t.includes('暂不生效'))
    && ctlShadow.get('启用残缺续走')?.props?.disabled === false
    && ctlShadow.get('协议模式')?.props?.disabled === false)
}

// ---------------------------------------------------------------------------
// S8 — packaging face: exports/dsh.client declaration + env-fact expressions.
// ---------------------------------------------------------------------------

section('S8: package declaration and boot-time env facts')
{
  const pkg = JSON.parse(readFileSync(pathJoin(PLUGIN, 'package.json'), 'utf8'))
  check('exports expose ./client and dsh.client declares the web platform with the settings inject edge',
    pkg.exports['./client'] === './lib/client.js'
    && pkg.dsh?.client?.platform === 'web'
    && Array.isArray(pkg.dsh?.client?.inject)
    && pkg.dsh?.client?.inject.includes('@deepseek-ai/dsh-client-ui-settings'))
  const patch = readFileSync(pathJoin(PLUGIN, 'cordis.patch.yml'), 'utf8')
  check('mount row carries boot-time env-fact expressions for TLG_V3 (lock + value) and TLG_DISABLE',
    patch.includes('envLockV3:') && patch.includes('envLockDisable:') && patch.includes('envV3Mode:')
    && patch.includes('process.env.TLG_V3') && patch.includes("process.env.TLG_DISABLE === '1'")
    && patch.includes('__jsExpr'))
  check('env-fact expressions evaluate as the host would (new Function + with + eval)',
    (() => {
      const evaluate = new Function('ctx', 'expr', 'with (ctx) { return eval(expr) }')
      const prevV3 = process.env.TLG_V3
      const prevOff = process.env.TLG_DISABLE
      try {
        process.env.TLG_V3 = ' active '
        process.env.TLG_DISABLE = '1'
        const v3Expr = patch.match(/envLockV3:\s*\n\s*__jsExpr: "(.+)"/)[1]
        const modeExpr = patch.match(/envV3Mode:\s*\n\s*__jsExpr: "(.+)"/)[1]
        const offExpr = patch.match(/envLockDisable:\s*\n\s*__jsExpr: "(.+)"/)[1]
        const locked = evaluate({}, v3Expr) === true && evaluate({}, offExpr) === true
          && evaluate({}, modeExpr) === 'active'
        process.env.TLG_V3 = 'unset-value'
        process.env.TLG_DISABLE = '0'
        return locked && evaluate({}, v3Expr) === false && evaluate({}, offExpr) === false
          && evaluate({}, modeExpr) === ''
      } finally {
        if (prevV3 === undefined) delete process.env.TLG_V3
        else process.env.TLG_V3 = prevV3
        if (prevOff === undefined) delete process.env.TLG_DISABLE
        else process.env.TLG_DISABLE = prevOff
      }
    })())
  check('version bumped for the settings family + v3.6.1 watchdog/assembly fixes',
    pkg.version === '3.6.1' && pkg.description.includes('settings page')
    && pkg.description.includes('bidirectional') && pkg.description.includes('v3.6.1'))
}

// ---------------------------------------------------------------------------
// S9 — 同签名重放全族：三条路径分别被页面开关关闭后真实执行；排除名单同时
//      挡住链式、窗口回放、折叠；开→关与关→开都在同进程生效。
// ---------------------------------------------------------------------------

section('S9: same-signature family — every path hot via its page switch, exclusion family-wide')
{
  const call = (pipe, n, name, args) => pipe.run({ callId: `${name}-${n}`, name, arguments: args, agent: testAgent })
  const demoTool = {
    name: 'demo_tool',
    output: { render: (_args, value) => [{ type: 'text', text: `demo:${value}` }] },
    async execute() { return 'body' },
  }
  const noBanner = (result) => !JSON.stringify(result?.content).includes('replayed: NOT re-executed')
    && !JSON.stringify(result?.content).includes('side-effect fold')

  // (1) 链式重放 off：连续同签名全部真实执行。
  {
    const refs = live({ replayMode: 'all' })
    const ctx = guardCtx(refs)
    const pipe = new MiniPipeline(ctx, new Map([['demo_tool', demoTool]]))
    await call(pipe, 1, 'demo_tool', { x: 1 })
    await call(pipe, 2, 'demo_tool', { x: 1 })
    check('chain replay on: the 2nd same-signature call replays (body ran once)', pipe.bodyCount('demo_tool') === 1)
    updateVolatile(refs.replayMode, createVolatile('off'))
    emitVolatileUpdate(ctx, [['replayMode']])
    const r3 = await call(pipe, 3, 'demo_tool', { x: 1 })
    const r4 = await call(pipe, 4, 'demo_tool', { x: 1 })
    check('chain switched OFF via the page: repeats all really execute, no replay banner',
      pipe.bodyCount('demo_tool') === 3 && noBanner(r3) && noBanner(r4))
  }

  // (2) 读类窗口回放 off / on 双向：A-B-A 形状随开关真实执行或回放。
  {
    const tmp = mkdtempSync(pathJoin(tmpdir(), 'tlg-s9-read-'))
    writeFileSync(pathJoin(tmp, 'a.txt'), 'A'); writeFileSync(pathJoin(tmp, 'b.txt'), 'B'); writeFileSync(pathJoin(tmp, 'c.txt'), 'C')
    const refs = live({ replayMode: 'off', readReplayMode: 'replay', sideEffectPolicy: 'off', replayExclude: [] })
    const ctx = stubCtx(tmp)
    guard.apply(ctx, refs)
    const pipe = new MiniPipeline(ctx, makeTools(tmp))
    await call(pipe, 1, 'read', { file_path: 'a.txt' })
    await call(pipe, 2, 'read', { file_path: 'b.txt' })
    const r3 = await call(pipe, 3, 'read', { file_path: 'a.txt' })
    check('read window on: the A-B-A re-read replays without re-executing (chain broken, window path)',
      pipe.bodyCount('read') === 2 && !noBanner(r3))
    updateVolatile(refs.readReplayMode, createVolatile('off'))
    emitVolatileUpdate(ctx, [['readReplayMode']])
    const r4 = await call(pipe, 4, 'read', { file_path: 'c.txt' })
    const r5 = await call(pipe, 5, 'read', { file_path: 'a.txt' })
    check('read window switched OFF via the page: the re-read executes fresh, no banner',
      pipe.bodyCount('read') === 4 && noBanner(r5))
    updateVolatile(refs.readReplayMode, createVolatile('replay'))
    emitVolatileUpdate(ctx, [['readReplayMode']])
    // b.txt settled at call 2 (window still open); the chain is broken by the
    // interleaved a/c reads — only the window path can replay it now.
    const r6 = await call(pipe, 6, 'read', { file_path: 'b.txt' })
    check('read window switched back ON in-process: the window path replays again (关→开 same process)',
      pipe.bodyCount('read') === 4 && !noBanner(r6))
    rmSync(tmp, { recursive: true, force: true })
  }

  // (3) 副作用折叠 off / on 双向 + 排除名单挡折叠。
  {
    const refs = live({ replayMode: 'off', readReplayMode: 'off', sideEffectPolicy: 'fold', replayExclude: [] })
    const ctx = guardCtx(refs)
    const tmp = mkdtempSync(pathJoin(tmpdir(), 'tlg-s9-fold-'))
    const pipe = new MiniPipeline(ctx, makeTools(tmp))
    await call(pipe, 1, 'bash', { command: 'echo hi' })
    await call(pipe, 2, 'bash', { command: 'echo world' })
    const r3 = await call(pipe, 3, 'bash', { command: 'echo hi' })
    check('side-effect fold on: the interleaved duplicate folds to the first outcome (two bodies: hi, world; the 2nd hi folded)',
      pipe.bodyCount('bash') === 2 && !noBanner(r3))
    updateVolatile(refs.sideEffectPolicy, createVolatile('off'))
    emitVolatileUpdate(ctx, [['sideEffectPolicy']])
    const r4 = await call(pipe, 4, 'bash', { command: 'echo hi' })
    check('fold switched OFF via the page: the same-signature duplicate really executes, no fold banner',
      pipe.bodyCount('bash') === 3 && noBanner(r4))
    updateVolatile(refs.sideEffectPolicy, createVolatile('fold'))
    emitVolatileUpdate(ctx, [['sideEffectPolicy']])
    await call(pipe, 5, 'bash', { command: 'echo fresh' }) // settle
    await call(pipe, 6, 'bash', { command: 'echo other' }) // interleave
    const r7 = await call(pipe, 7, 'bash', { command: 'echo fresh' })
    check('fold switched back ON in-process: the fold path folds again (关→开 same process)',
      pipe.bodyCount('bash') === 5 && !noBanner(r7))
    updateVolatile(refs.replayExclude, createVolatile(['bash']))
    emitVolatileUpdate(ctx, [['replayExclude']])
    await call(pipe, 8, 'bash', { command: 'echo fresh' })
    await call(pipe, 9, 'bash', { command: 'echo other' })
    const r10 = await call(pipe, 10, 'bash', { command: 'echo fresh' })
    check('exclusion list blocks the fold path too: the excluded tool is never folded',
      pipe.bodyCount('bash') === 8 && noBanner(r10))
    rmSync(tmp, { recursive: true, force: true })
  }

  // (4) 排除名单挡读类窗口回放（链式已在 S4 覆盖）。
  {
    const tmp = mkdtempSync(pathJoin(tmpdir(), 'tlg-s9-exc-'))
    writeFileSync(pathJoin(tmp, 'a.txt'), 'A'); writeFileSync(pathJoin(tmp, 'b.txt'), 'B')
    const refs = live({ replayMode: 'off', readReplayMode: 'replay', sideEffectPolicy: 'off', replayExclude: [] })
    const ctx = stubCtx(tmp)
    guard.apply(ctx, refs)
    const pipe = new MiniPipeline(ctx, makeTools(tmp))
    await call(pipe, 1, 'read', { file_path: 'a.txt' })
    await call(pipe, 2, 'read', { file_path: 'b.txt' })
    updateVolatile(refs.replayExclude, createVolatile(['read']))
    emitVolatileUpdate(ctx, [['replayExclude']])
    const r3 = await call(pipe, 3, 'read', { file_path: 'a.txt' })
    check('exclusion list blocks the read window path too: the excluded read executes fresh',
      pipe.bodyCount('read') === 3 && noBanner(r3))
    rmSync(tmp, { recursive: true, force: true })
  }

  // (5) 三条路径全 off：同签名重复调用全部真实执行（无回放/折叠横幅）。
  {
    const tmp = mkdtempSync(pathJoin(tmpdir(), 'tlg-s9-alloff-'))
    writeFileSync(pathJoin(tmp, 'a.txt'), 'A'); writeFileSync(pathJoin(tmp, 'b.txt'), 'B')
    const refs = live({ replayMode: 'off', readReplayMode: 'off', sideEffectPolicy: 'off', replayExclude: [] })
    const ctx = stubCtx(tmp)
    guard.apply(ctx, refs)
    const pipe = new MiniPipeline(ctx, makeTools(tmp))
    await call(pipe, 1, 'read', { file_path: 'a.txt' })
    await call(pipe, 2, 'read', { file_path: 'b.txt' })
    const r3 = await call(pipe, 3, 'read', { file_path: 'a.txt' })
    await call(pipe, 4, 'bash', { command: 'echo hi' })
    await call(pipe, 5, 'bash', { command: 'echo world' })
    const r6 = await call(pipe, 6, 'bash', { command: 'echo hi' })
    const r7 = await call(pipe, 7, 'demo_tool', { x: 1 })
    const r8 = await call(pipe, 8, 'demo_tool', { x: 1 })
    check('all three family switches off: every same-signature repeat really executes (read/bash/chain), zero banners',
      pipe.bodyCount('read') === 3 && pipe.bodyCount('bash') === 3 && pipe.bodyCount('demo_tool') === 2
      && noBanner(r3) && noBanner(r6) && noBanner(r7) && noBanner(r8))
    rmSync(tmp, { recursive: true, force: true })
  }
}

// midPointExit exits 1 with the failure list when anything above failed;
// finalSummary only runs on an all-green run.
const { midPointExit } = await import('./regression/harness.mjs')
midPointExit()
finalSummary()
