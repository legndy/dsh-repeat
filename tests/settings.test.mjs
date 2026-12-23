#!/usr/bin/env node
/**
 * v3.5.0 — settings page & hot switches: offline invariant suite.
 *
 * Pins (node spec 设置页与开关 / 生效与验证):
 *   1. the settings projection picks EXACTLY the 8 exposed switches plus the
 *      envLockDisable diagnostic — nothing else becomes a form field;
 *   2. env precedence stays boot-time: DGS_DISABLE=1 disables apply() for
 *      the whole process (zero listeners/tools);
 *   3. switching a switch OFF in the same process applies to the NEXT
 *      request/turn: fallback continue stops injecting, the per-turn budget
 *      reads live, and replayExclude/replayMode/replayAfter/receiptCheck take
 *      effect without a remount;
 *   4. the client bundle registers the dsh-gateway-stabilizer settings.section in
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
    'envLockDisable',
    'fallbackContinue', 'fallbackMaxPerTurn', 'readReplayMode', 'receiptCheck',
    'replayAfter', 'replayExclude', 'replayMode', 'sideEffectPolicy',
  ].sort()
  check('exactly the 8 exposed switches + 1 env-fact diagnostic are volatile', JSON.stringify(projected) === JSON.stringify(expected))
  check('non-exposed knobs stay ordinary config (no auto form fields)',
    ['replayInclude', 'fingerprintTools', 'cardTools', 'reanchorAfter']
      .every(key => dict[key]?.meta?.volatile !== true))
  check('env-fact diagnostic defaults inert (plain deployments see no banner)',
    dict.envLockDisable.meta.default === false)
}

// ---------------------------------------------------------------------------
// S2 — DGS_DISABLE env kill-switch stays boot-time.
// ---------------------------------------------------------------------------

section('S2: DGS_DISABLE boot-level precedence')
{
  const warnSpy = []
  const realWarn = console.warn
  console.warn = (message) => { warnSpy.push(String(message)); realWarn.call(console, message) }
  const prevDisable = process.env.DGS_DISABLE
  try {
    process.env.DGS_DISABLE = '1'
    const ctx3 = stubCtx()
    guard.apply(ctx3, {})
    check('DGS_DISABLE=1: pass-through — no listeners, no recovery tool, one operator warn',
      ctx3.listeners.size === 0
      && ctx3.tools.registered.length === 0
      && warnSpy.filter(line => line.includes('DGS_DISABLE=1')).length === 1)
  } finally {
    if (prevDisable === undefined) delete process.env.DGS_DISABLE
    else process.env.DGS_DISABLE = prevDisable
    console.warn = realWarn
  }
  check('envDisable=false surfaces in the boot summary when unset',
    guardCtx({}).logs.some(line => line.includes('envDisable=false')))
}

// ---------------------------------------------------------------------------
// S3 — the spec's own example: same process, switch off ⇒ no longer injects.
// ---------------------------------------------------------------------------

section('S3: fallback continue hot off/on (volatile refs, no remount)')
{
  const refs = live({ fallbackContinue: true, fallbackMaxPerTurn: 3 })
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
}

// ---------------------------------------------------------------------------
// S3b — boot-off fallback assembles at runtime: 关→开无需重载。
// ---------------------------------------------------------------------------

section('S3b: boot-off fallback assembles on a runtime flip (no remount)')
{
  const refs = live({ fallbackContinue: false, fallbackMaxPerTurn: 3 })
  const ctx = guardCtx(refs)
  check('boot off: no recovery tool registered; the always-on TURN_END protocol section still renders',
    ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false
    && ctx.systemPrompt.sections.length === 1
    && ctx.systemPrompt.sections[0].text() === V3_SECTION_TEXT)
  await recordStep(ctx, { turn: 1, step: 1 })
  const r1 = await runFallback(ctx, loopRequest(), incomplete)
  check('boot off: an incomplete step is NOT injected',
    r1.error === undefined && r1.out.length === incomplete.length)
  updateVolatile(refs.fallbackContinue, createVolatile(true))
  emitVolatileUpdate(ctx, [['fallbackContinue']])
  check('flipped ON in-process: the recovery tool joins the declarations',
    ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === true)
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
    check('the next pre-step automatically retries registration and heals (attempt 3 = recovery, 4 = completion; both declared, atomic pair)',
      attempts === 4 && ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === true
      && ctx.tools.registered.some(def => def.name === 'turn_end') === true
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
    const refs = live({ fallbackContinue: true, fallbackMaxPerTurn: 3 })
    guard.apply(ctx, refs)
    check('boot: recovery + completion tools registered before any failure',
      ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME)
      && ctx.tools.registered.some(def => def.name === 'turn_end'))
    updateVolatile(refs.fallbackContinue, createVolatile(false))
    emitVolatileUpdate(ctx, [['fallbackContinue']])
    check('dispose throw: logged honestly, declaration may remain stale, unregistered line is NOT emitted',
      ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === true
      && disposeAttempts === 1
      && ctx.logs.some(line => line.includes('recovery tool disposal failed') && line.includes('dispose boom'))
      && !ctx.logs.some(line => line.includes('recovery tool unregistered')))
    await tick()
    check('the microtask retry succeeds before the next pre-step captures declarations (stale tool removed)',
      disposeAttempts === 3
      && ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false
      && ctx.tools.registered.some(def => def.name === 'turn_end') === false
      && ctx.logs.some(line => line.includes('recovery tool unregistered (retry)')))
    await recordStep(ctx, { turn: 1, step: 1 })
    check('a healed disposal is not repeated by the next pre-step',
      disposeAttempts === 3
      && ctx.tools.registered.some(def => def.name === RECOVERY_TOOL_NAME) === false
      && !ctx.logs.some(line => line.includes('recovery tool unregistered (pre-step)')))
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
// S6 — TURN_END compliance log (always-on single mode).
// ---------------------------------------------------------------------------

section('S6: always-on turn-end compliance logging')
{
  const ctx = guardCtx({})
  const stopStream = [text('All done.'), stop()]
  await recordStep(ctx, { turn: 1, step: 1 })
  const stripper = ctx.listeners.get('llm/stream')[0]
  await drain(stripper(loopRequest(), async function* inner() {
    for (const chunk of stopStream) yield chunk
  }))
  const complianceListener = ctx.listeners.get('agent/turn-stopping').at(-1)
  complianceListener({ agent: { id: 'agent-v3', session: { id: SID } }, turn: 1, signal: new AbortController().signal })
  check('always-on mode: a clean stop without the marker is recorded (compliance miss)',
    ctx.logs.some(line => line.includes('turn-end: clean stop WITHOUT marker')))
}

// ---------------------------------------------------------------------------
// S7 — the client bundle in the minimal loader stub: registration + the
//      snapshot → derive → user action → form.set round trip.
// ---------------------------------------------------------------------------

section('S7: client module registers the settings.section and writes via configForms')
{
  const code = readFileSync(pathJoin(PLUGIN, 'lib', 'client.js'), 'utf8')
  check('bundle format: lazy-CJS factory registered under the package name, React from the shared table',
    code.includes('window.__ModuleLoader__.load({ id: "@local/dsh-gateway-stabilizer", factory: (require) => {')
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
    fallbackContinue: false, fallbackMaxPerTurn: 3,
    replayMode: 'all', replayAfter: 2, replayExclude: ['wait_agent', 'job_output'],
    readReplayMode: 'replay', sideEffectPolicy: 'fold',
    receiptCheck: 'annotate', envLockDisable: false,
  }
  const formStub = {
    set: async (field, value) => {
      writes.push([field, value])
      snapValue = { ...snapValue, [field]: value }
      return true
    },
    unset: async (field) => {
      writes.push(['unset', field])
      const next = { ...snapValue }
      delete next[field]
      snapValue = next
      return true
    },
    mutate: async (ops) => {
      mutates.push(ops)
      const next = { ...snapValue }
      for (const op of ops) {
        if (op.op === 'set') next[op.path[0]] = op.value
        else if (op.op === 'unset') delete next[op.path[0]]
      }
      snapValue = next
      return true
    },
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
    loaded?.id === '@local/dsh-gateway-stabilizer' && typeof loaded?.factory === 'function')
  const client = loaded.factory(sandbox.require)
  check('client apply registers the section spec (id/order/label/inject) against the slots service',
    typeof client?.apply === 'function')
  client.apply({ inject(names, wire) { for (const name of names) wire(owner) } })
  check('settings.section spec names the plugin namespace with a Chinese display label',
    slotSpec?.name === 'settings.section' && slotSpec?.id === 'dsh-gateway-stabilizer'
    && slotSpec?.order === 70 && slotSpec?.label?.() === '网关稳态仪'
    && typeof slotSpec?.inject === 'function')
  check('the registered component is a function carrying the form holder via inject props',
    typeof slotComponent === 'function' && typeof slotSpec.inject().formRef === 'object')

  // Helper: map each rendered control by its aria-label/label prop.
  const controlMapOf = (root) => {
    const controls = collect(root, el => el?.props && typeof el.props.onWrite === 'function' && typeof el.props.label === 'string')
    return new Map(controls.map(el => [el.props.label, el]))
  }

  // Render the section once with the minimal react: collapsed by default with
  // 3 cards (重复调用去重 / 残缺续走 / 高级), master switches in headers.
  hookReset()
  const tree = slotComponent({ ...slotSpec.inject(), close: () => {} })
  const sections = collect(tree, el => el?.type === 'section')
  const sectionKeys = sections.map(sec => sec.props?.['data-section'])
  check('the 3 collapsible cards render in order (replay / fallback / advanced) and start collapsed',
    JSON.stringify(sectionKeys) === JSON.stringify(['replay', 'fallback', 'advanced'])
    && collect(tree, el => typeof el?.props?.className === 'string' && el.props.className.includes('dgs-card-body')).length === 0)
  const cardTitles = collect(tree, el => el?.props?.className === 'dgs-card-title').map(el => el.props?.children)
  check('card titles match the Option A hierarchy (重复调用去重 / 残缺续走 / 高级)',
    JSON.stringify(cardTitles) === JSON.stringify(['重复调用去重', '残缺续走', '高级']))
  const headerControlMap = controlMapOf(tree)
  check('master switches stay accessible when collapsed and reflect the snapshot',
    headerControlMap.get('启用重复调用去重')?.props?.checked === true
    && headerControlMap.get('启用续走')?.props?.checked === false)
  check('TURN_END always-on badge renders on the fallback card and override pill marks non-default exclusions',
    collect(tree, el => typeof el?.props?.className === 'string' && el.props.className.includes('dgs-tag'))
      .map(el => el.props?.children)
      .every(t => typeof t === 'string' && t.length > 0)
    && collect(tree, el => typeof el?.props?.className === 'string' && el.props.className.includes('dgs-tag'))
      .some(el => el.props?.children === 'TURN_END 协议常驻')
    && collect(tree, el => typeof el?.props?.className === 'string' && el.props.className.includes('dgs-tag'))
      .some(el => el.props?.children === '已自定义 1 项'))
  check('option labels stay concise Chinese without parenthetical English tags',
    Object.values(client.OPTION_LABELS).every(map =>
      Object.values(map).every(text => typeof text === 'string' && text.length > 0 && !/[()（）]/.test(text))))

  // Expand all 3 cards to inspect inner controls & interactions.
  const toggles = collect(tree, el => el?.props?.className === 'dgs-card-toggle')
  for (const toggle of toggles) toggle.props.onClick()
  hookKeep()
  const expandedTree = slotComponent({ ...slotSpec.inject(), close: () => {} })
  const controlByLabel = controlMapOf(expandedTree)
  check('expanding reveals all 3 card bodies',
    collect(expandedTree, el => typeof el?.props?.className === 'string' && el.props.className.includes('dgs-card-body')).length === 3)
  check('fallbackContinue off disables the per-turn cap control and shows quiet note',
    controlByLabel.get('启用续走')?.props?.checked === false
    && controlByLabel.get('每回合上限')?.props?.disabled === true
    && collect(expandedTree, el => el?.props?.className === 'dgs-card-note')
      .some(el => String(el.props?.children).includes('turn_continue')))
  const excludeBox = controlByLabel.get('排除名单')
  check('the exclusion textarea lives inside the advanced card, one tool name per line',
    excludeBox?.props?.value === 'wait_agent\njob_output')
  const chainSelect = controlByLabel.get('链式重放')
  const readSelect = controlByLabel.get('读类窗口回放')
  const foldSelect = controlByLabel.get('副作用折叠')
  check('the same-signature family renders inside the replay card: chain + read-window + fold selects, honest option sets, values mirrored',
    chainSelect?.props?.value === 'all' && JSON.stringify(chainSelect?.props?.options) === JSON.stringify(['all', 'mutating', 'off'])
    && readSelect?.props?.value === 'replay' && JSON.stringify(readSelect?.props?.options) === JSON.stringify(['replay', 'annotate', 'off'])
    && foldSelect?.props?.value === 'fold' && JSON.stringify(foldSelect?.props?.options) === JSON.stringify(['fold', 'off']))
  check('the trigger count control states it applies only to chain replay',
    collect(expandedTree, el => el?.props?.className === 'dgs-desc')
      .some(el => typeof el.props?.children === 'string' && el.props.children.includes('仅作用于链式重放')))

  hookReset()
  excludeBox.type(excludeBox.props).props.onBlur()
  const numberEl = controlByLabel.get('触发次数')
  const numberTree = numberEl.type(numberEl.props)
  const numberInput = collect(numberTree, el => el?.type === 'input')[0]
  const stepBtns = collect(numberTree, el => el?.props?.className === 'dgs-step-btn')
  numberInput.props.onBlur()
  check('unchanged blur/submit writes nothing (text list and number both stay silent)',
    writes.length === 0)
  check('stepper buttons prevent blur race on mousedown',
    stepBtns.length === 2 && stepBtns.every(btn => typeof btn.props?.onMouseDown === 'function'))

  // Master batch-switch OFF sets all three replay policy fields atomically;
  // toggling it back ON restores the user's prior customized combination.
  hookReset()
  await chainSelect.props.onWrite('mutating')
  await tick()
  writes.length = 0
  const mutTree = slotComponent({ ...slotSpec.inject(), close: () => {} })
  await controlMapOf(mutTree).get('启用重复调用去重').props.onWrite(false)
  await tick()
  check('replay master switch OFF updates all three replay policy fields atomically via mutate',
    mutates.length === 1
    && JSON.stringify(mutates[0]) === JSON.stringify([
      { op: 'set', path: ['replayMode'], value: 'off' },
      { op: 'set', path: ['readReplayMode'], value: 'off' },
      { op: 'set', path: ['sideEffectPolicy'], value: 'off' },
    ]))
  mutates.length = 0
  hookKeep()
  const offTree = slotComponent({ ...slotSpec.inject(), close: () => {} })
  const offControls = controlMapOf(offTree)
  await offControls.get('启用重复调用去重').props.onWrite(true)
  await tick()
  check('replay master switch ON restores the last active customized policy instead of resetting to defaults',
    mutates.length === 1
    && JSON.stringify(mutates[0]) === JSON.stringify([
      { op: 'set', path: ['replayMode'], value: 'mutating' },
      { op: 'set', path: ['readReplayMode'], value: 'replay' },
      { op: 'set', path: ['sideEffectPolicy'], value: 'fold' },
    ]))
  mutates.length = 0

  // User actions → config-form writes.
  await controlByLabel.get('启用续走').props.onWrite(true)
  await excludeBox.props.onWrite(['wait_agent', 'job_output', 'terminal_read'])
  await tick()
  check('user edits submit through form.set with the parsed field values',
    JSON.stringify(writes) === JSON.stringify([
      ['fallbackContinue', true], ['replayExclude', ['wait_agent', 'job_output', 'terminal_read']],
    ]))

  // Reset button calls form.mutate with unset ops for overridden fields only.
  hookKeep()
  const preResetTree = slotComponent({ ...slotSpec.inject(), close: () => {} })
  const resetBtn = collect(preResetTree, el => el?.props?.className === 'dgs-reset-btn')[0]
  check('reset button is enabled when snapshot differs from defaults and guards blur->click race',
    resetBtn?.props?.disabled === false && typeof resetBtn?.props?.onMouseDown === 'function')
  resetBtn.props.onClick()
  await tick()
  check('reset button unsets only overridden fields via atomic mutate',
    mutates.length === 1
    && JSON.stringify(mutates[0]) === JSON.stringify([
      { op: 'unset', path: ['replayMode'] },
      { op: 'unset', path: ['replayExclude'] },
    ]))
  hookKeep()
  const treeToast = slotComponent({ ...slotSpec.inject(), close: () => {} })
  check('reset success shows exactly one 「已恢复默认配置」 toast (role=status) with the 1200ms auto-hide armed',
    collect(treeToast, el => el?.props?.className === 'dgs-toast' && el.props.children === '已恢复默认配置' && el.props.role === 'status').length === 1
    && timers.length === 1 && timers[0].ms === 1200 && timers[0].cleared !== true)
  timers[0].fn()
  hookKeep()
  const treeToastGone = slotComponent({ ...slotSpec.inject(), close: () => {} })
  check('the toast auto-hides once its timer fires (re-render: no toast, no refusal error)',
    collect(treeToastGone, el => el?.props?.className === 'dgs-toast').length === 0
    && collect(treeToastGone, el => el?.props?.className === 'dgs-error').length === 0)
  const model = client.deriveGroups({ envLockDisable: true })
  check('DGS_DISABLE fact: one banner, every control and master switch disabled',
    model.allDisabled === true && typeof model.banner === 'string' && model.banner.includes('DGS_DISABLE=1')
    && model.groups.every(group =>
      (group.master === null || group.master.disabled === true)
      && group.controls.every(control => control.disabled === true)))
  check('sub-control dependencies: fallback off disables cap, replay chain off disables trigger, all replay off disables master',
    client.deriveGroups({ fallbackContinue: false }).groups[1].controls[0].disabled === true
    && client.deriveGroups({ replayMode: 'off' }).groups[0].controls[1].disabled === true
    && client.deriveGroups({ replayMode: 'off', readReplayMode: 'off', sideEffectPolicy: 'off' }).groups[0].master.checked === false)
  check('tool-list parsing: one name per line, blanks dropped',
    JSON.stringify(client.parseToolList(' a\n\nb \nc\n')) === JSON.stringify(['a', 'b', 'c'])
    && client.isIntAtLeast(2, 2) && !client.isIntAtLeast(1.5, 1) && !client.isIntAtLeast(0, 1))
  check('unchanged-list decision: parsed == current effective value stays silent, any difference writes',
    client.textListEquals(['a', 'b'], ['a', 'b']) === true
    && client.textListEquals(['a', 'b'], ['b', 'a']) === false
    && client.textListEquals(['a'], ['a', 'b']) === false
    && client.textListEquals(['a'], undefined) === false)
  check('overriddenFields respects snapshot.user when provided and ignores inherited base diffs',
    client.overriddenFields(client.DEFAULT_CFG).length === 0
    && client.overriddenFields(client.DEFAULT_CFG, { fallbackContinue: true }).includes('fallbackContinue')
    && client.overriddenFields({ ...client.DEFAULT_CFG, replayAfter: 3 }).includes('replayAfter')
    && client.overriddenFields({ ...client.DEFAULT_CFG, replayAfter: 3 }, {}).length === 0
    && client.deriveGroups({ ...client.DEFAULT_CFG, replayAfter: 3 }, {}).groups[0].tag === null)
  const roModel = client.deriveGroups(client.DEFAULT_CFG, {}, { writable: false })
  check('read-only snapshot disables every control and shows a read-only banner',
    roModel.allDisabled === true
    && typeof roModel.banner === 'string' && roModel.banner.includes('只读')
    && roModel.groups.every(g => (g.master === null || g.master.disabled === true) && g.controls.every(c => c.disabled === true)))
  const annotateOnly = client.deriveGroups({ replayMode: 'off', readReplayMode: 'annotate', sideEffectPolicy: 'off' }, {})
  check('annotate-only read replay is not reported as dedup enabled and stays editable',
    annotateOnly.groups[0].master.checked === false
    && annotateOnly.groups[0].tag === '仅标注警告'
    && annotateOnly.groups[0].controls.find(c => c.field === 'readReplayMode')?.disabled === false)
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
  check('mount row carries boot-time env-fact expression for DGS_DISABLE only',
    patch.includes('envLockDisable:') && !patch.includes('envLockV3:') && !patch.includes('envV3Mode:')
    && patch.includes("process.env.DGS_DISABLE === '1'") && patch.includes('__jsExpr'))
  check('env-fact expression evaluates as the host would (new Function + with + eval)',
    (() => {
      const evaluate = new Function('ctx', 'expr', 'with (ctx) { return eval(expr) }')
      const prevOff = process.env.DGS_DISABLE
      try {
        process.env.DGS_DISABLE = '1'
        const offExpr = patch.match(/envLockDisable:\s*\n\s*__jsExpr: "(.+)"/)[1]
        const locked = evaluate({}, offExpr) === true
        process.env.DGS_DISABLE = '0'
        return locked && evaluate({}, offExpr) === false
      } finally {
        if (prevOff === undefined) delete process.env.DGS_DISABLE
        else process.env.DGS_DISABLE = prevOff
      }
    })())
  check('version bumped to 3.9.0 for the deterministic recovery closing (turn_end routed by the recovery text)',
    pkg.version === '3.9.0' && pkg.description.includes('TURN_END'))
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
    const tmp = mkdtempSync(pathJoin(tmpdir(), 'dgs-s9-read-'))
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
    const tmp = mkdtempSync(pathJoin(tmpdir(), 'dgs-s9-fold-'))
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
    const tmp = mkdtempSync(pathJoin(tmpdir(), 'dgs-s9-exc-'))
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
    const tmp = mkdtempSync(pathJoin(tmpdir(), 'dgs-s9-alloff-'))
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
