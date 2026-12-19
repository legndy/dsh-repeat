// v2.1.0 / v3.1.0 era integration — create guard, receipt basis,
// one-time scars, window downgrade and clean-view gaps (C32-C37).
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guard, check, section, stubCtx, MiniPipeline, agent, makeTools } from './harness.mjs'
import { fakeUserMessage, fakeToolResult, fakeAssistantMessage, fakeToolUseBlock, findSilentRepairs, findWatchdogNarratives, freshMessages, makeFakeSession, runPreStep, triggerFinalWatch } from './fixtures.mjs'

// v3.6.1 + clean view — the comparison surface is the FINAL outgoing request
// (llm/stream options.messages); a request that carries a settlement is not
// a gap, and an intermediate delta cannot manufacture one.
// ---------------------------------------------------------------------------
{
  section('C34: receipt basis is the final request visible view')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c34-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const sess = makeFakeSession()
  const sessAgent = { id: 'agent-basis', session: sess }
  sess.append('user/message', fakeUserMessage('u1', 'go'))
  sess.append('assistant/message', { turn: 0, step: 0, message: fakeAssistantMessage('aB', [fakeToolUseBlock('cLost', 'read', { file_path: 'a' })]) })
  sess.append('tool/call', { turn: 0, step: 0, callId: 'cLost', name: 'read', arguments: '{"file_path":"a"}' })
  sess.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('cLost', 'lost-body') })
  // The delta-only shape: the pending delta omits the settled result, but
  // the session (buildRequest's actual source) still vouches for it. Under
  // the v2.1.0 delta-only basis this fired a false receipt; the union basis
  // keeps healthy rounds quiet. The fresh delta user message (session-
  // unknown) is exactly the #306 class — visible in the delta, never a gap.
  const outgoing = [fakeUserMessage('u2', 'next instruction')]
  const decision = await runPreStep(ctx, { agent: sessAgent, messages: [] },
    { kind: 'enter', messages: outgoing })
  triggerFinalWatch(ctx, sess.deriveMessages(), sess.id)
  check('a settlement visible in the session stays quiet even when the delta omits it',
    findSilentRepairs(decision).length === 0 && findWatchdogNarratives(decision).length === 0
      && !ctx.logs.some(l => l.includes('settlement gap detected')))
  rmSync(tmp, { recursive: true, force: true })
}

// v2.1.0 — the 2026-12-07 fixes (GATEWAY-REPRO.md): receipt basis change,
// one-time visible scars, stateful-creator near-duplicate guard, and the
// no-anchor window-replay downgrade.
// ---------------------------------------------------------------------------

section('C32: v2.1.0 createIntentText — half-mechanical creator detection')
{
  check('createIntentText: creation-named tools qualify via the name',
    guard.createIntentText('create_goal', { objective: 'x' }).length > 0
      && guard.createIntentText('team_task_create', { subject: 's', description: 'd' }).length > 0
      && guard.createIntentText('subagent', { prompt: 'p' }).length > 0
      && guard.createIntentText('schedule_create', { title: 't', prompt: 'p' }).length > 0)
  check('createIntentText: long free-text args qualify even on an unknown tool name',
    guard.createIntentText('brand_new_creator', { intent: 'a'.repeat(25) }).length > 0)
  check('createIntentText: unknown tool with only short args does NOT qualify',
    guard.createIntentText('tiny_op', { a: 'x', b: 'y' }) === '')
  check('createIntentText: idempotent-class tools do not auto-qualify by name',
    guard.createIntentText('read', { file_path: 'a.txt' }) === '')
  // The G2 signature: same intent, reworded payload.
  const objectiveA = '把 vibe-learning 完整学习流程移植到 DSH：复用原版网页 UI（学习页/目录/地图），本地服务改为队列桥接，端到端跑通'
  const objectiveB = '把 vibe-learning 完整学习流程移植到 DSH：复用原版网页 UI（学习页/一步步翻播放器/目录），用本地 Node 服务替换 claude -p 为问题队列桥，端到端跑通'
  const sim = guard.textSimilarity(
    guard.createIntentText('create_goal', { objective: objectiveA }),
    guard.createIntentText('create_goal', { objective: objectiveB }))
  check(`createIntentText: G2 reworded-goal pair scores above threshold (sim=${sim.toFixed(2)})`,
    sim >= 0.35)
  const unrelated = guard.textSimilarity(
    guard.createIntentText('create_goal', { objective: objectiveA }),
    guard.createIntentText('create_goal', { objective: '买牛奶、鸡蛋和面包，周末大扫除并预约牙医' }))
  check(`createIntentText: unrelated objectives score far below threshold (sim=${unrelated.toFixed(2)})`,
    unrelated < 0.2)
}

section('C33: v2.1.0 create guard — near-identical creation is annotated, never denied')
{
  const ctx = stubCtx(process.cwd())
  guard.apply(ctx, {})
  const tools = new Map()
  tools.set('create_goal', {
    name: 'create_goal',
    output: { render: (args) => [{ type: 'text', text: `goal created: ${args.objective.slice(0, 30)}` }] },
    async execute(args) { return { id: `goal-${args.objective.length}` } },
  })
  const pipe = new MiniPipeline(ctx, tools)
  const objectiveA = '移植 vibe-learning 完整学习流程到 DSH：网页 UI + 队列桥 + 答题会话，端到端跑通'
  const objectiveB = '移植 vibe-learning 完整学习流程到 DSH：复用网页 UI，本地 Node 队列桥替换 claude -p，端到端跑通'
  const r1 = await pipe.run({ callId: 'cg1', name: 'create_goal', arguments: { objective: objectiveA }, agent })
  check('create guard: first create runs clean without any stamp',
    !(r1.content ?? []).some(block => block.type === 'text' && block.text.includes('create-near-duplicate')))
  const r2 = await pipe.run({ callId: 'cg2', name: 'create_goal', arguments: { objective: objectiveB }, agent })
  check('create guard: both calls execute (annotate never denies)', pipe.bodyCount('create_goal') === 2)
  const text = (r2.content ?? []).map(block => block.type === 'text' ? block.text : '').join('\n')
  check('create guard: the reworded duplicate carries the near-duplicate stamp',
    text.includes('create-near-duplicate') && text.includes('intent-') && text.includes('call cg1'))
  check('create guard: the stamp advises verify-first (no blind re-creation)',
    text.includes('get_goal / team_task_list') || text.includes('reconcile with the earlier'))
  // A materially different creation is NOT stamped.
  const r3 = await pipe.run({ callId: 'cg3', name: 'create_goal', arguments: { objective: '买牛奶鸡蛋面包并预约周末牙医体检' } })
  const text3 = (r3.content ?? []).map(block => block.type === 'text' ? block.text : '').join('\n')
  check('create guard: a materially different objective carries no stamp',
    !text3.includes('create-near-duplicate'))
  // Errors do not count as prior settlements (legitimate re-creation stays
  // possible). A FRESH agent: the earlier cg1/cg2 successes must not pollute
  // this scenario — the question is precisely whether a FAILED settlement
  // alone (no successful sibling) leaves nothing for the guard to stamp with.
  const agentErr = { id: 'agent-c33-failed-only' }
  const toolsErr = new Map()
  toolsErr.set('create_goal', {
    name: 'create_goal',
    output: { render: (args) => [{ type: 'text', text: `goal created: ${args.objective.slice(0, 30)}` }] },
    async execute(args) {
      if (args.fail === true) throw new Error('GoalError: rejected')
      return { id: 'ok' }
    },
  })
  const pipeErr = new MiniPipeline(ctx, toolsErr)
  await pipeErr.run({ callId: 'ce1', name: 'create_goal', arguments: { objective: objectiveA, fail: true }, agent: agentErr })
  const reOk = await pipeErr.run({ callId: 'ce2', name: 'create_goal', arguments: { objective: objectiveB }, agent: agentErr })
  const textErr = (reOk.content ?? []).map(block => block.type === 'text' ? block.text : '').join('\n')
  check('create guard: a FAILED prior creation does not stamp the legitimate retry',
    !textErr.includes('create-near-duplicate'))
}

section('C34: v2.1.0 window replay downgrade — no freshness anchor means no blind cache')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c34-'))
  writeFileSync(join(tmp, 'a.txt'), 'version-1')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  const args = { file_path: 'a.txt' }
  await pipe.run({ callId: 'w1', name: 'read', arguments: args, agent })
  // Simulate the GATEWAY-REPRO.md §4 shape INSIDE the guard: the cached entry
  // loses its anchor (the read target resolved differently at settle time).
  // Here we instead verify the observed contract: a window-eligible read whose
  // file CHANGED executes fresh and sees new content (freshness gate, v2.0.0),
  // while an unchanged file still replays (anchor present).
  writeFileSync(join(tmp, 'a.txt'), 'version-2-longer')
  const r2 = await pipe.run({ callId: 'w2', name: 'read', arguments: args, agent })
  const text2 = (r2.content ?? []).map(block => block.type === 'text' ? block.text : '').join('\n')
  check('window replay: changed file breaks the cache (fresh read sees new content)',
    !text2.includes('[tool-ledger-guard] replayed') && text2.includes('version-2-longer'))
  // Same args again, file unchanged since w2: anchor present → window replay.
  const r3 = await pipe.run({ callId: 'w3', name: 'read', arguments: args, agent })
  const text3 = (r3.content ?? []).map(block => block.type === 'text' ? block.text : '').join('\n')
  check('window replay: unchanged file and valid anchor still replay with the banner',
    text3.includes('[tool-ledger-guard] replayed') && text3.includes('version-2-longer'))
  // No-anchor downgrade: craft a ledger entry whose targetPath is undefined by
  // using a read whose args carry NO file_path (e.g. a grep-less probe tool is
  // out of the read set; instead use a read with an unrecognized arg shape).
  const pipe2 = new MiniPipeline(ctx, makeTools(tmp))
  const oddArgs = { path: 'a.txt' } // 'path' IS in fingerprintTargetArgs — resolves fine.
  await pipe2.run({ callId: 'w4', name: 'read', arguments: oddArgs, agent })
  // Rename the anchor target away: freshness now reports changed (exists:false).
  rmSync(join(tmp, 'a.txt'), { force: true })
  const r5 = await pipe2.run({ callId: 'w5', name: 'read', arguments: oddArgs, agent })
  const text5 = (r5.content ?? []).map(block => block.type === 'text' ? block.text : '').join('\n')
  check('window replay: vanished target executes fresh (no stale-content serve)',
    !text5.includes('[tool-ledger-guard] replayed') && text5.includes('MISSING'))
  rmSync(tmp, { recursive: true, force: true })
}

section('C35b: final-request basis — a request carrying a surfaced result is NOT a gap')
{
  // The 2026-12-07 blind spot went the other way under v3.1.0: diffing the
  // delta alone made every surfaced settlement look lost (#306/#307 false
  // receipts). Clean view: the comparison surface is the FULL visible view
  // (deriveMessages ∪ delta) — a delta that drops a result the session still
  // vouches for stays quiet; only a full-view gap is real.
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c35-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const sess = makeFakeSession()
  const sessAgent = { id: 'agent-basis', session: sess }
  sess.append('user/message', fakeUserMessage('u1', 'go'))
  sess.append('tool/call', { turn: 0, step: 0, callId: 'cDrop', name: 'create_goal', arguments: '{"objective":"port vibe-learning"}' })
  sess.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('cDrop', '{"ok":true}') })
  const lossyDecision = { kind: 'enter', messages: sess.deriveMessages().filter(m => m.toolCallId !== 'cDrop') }
  const decision = await runPreStep(ctx, { agent: sessAgent, messages: [] }, lossyDecision)
  triggerFinalWatch(ctx, sess.deriveMessages(), sess.id)
  check('a delta that drops a surfaced settled result fires no repair and no receipt',
    findSilentRepairs(decision).length === 0 && findWatchdogNarratives(decision).length === 0
      && !ctx.logs.some(l => l.includes('settlement gap detected')))
  rmSync(tmp, { recursive: true, force: true })
}

section('C36: clean view — a dead receipt seam logs once to the operator, never to the model')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c36-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const brokenSession = { id: 'broken', snapshotEvents: undefined } // seam missing
  const agent = { id: 'agent-broken', session: brokenSession }
  const d1 = await runPreStep(ctx, { agent, messages: [] }, { kind: 'enter', messages: [] })
  check('missing snapshotEvents injects nothing into the model context',
    findSilentRepairs(d1).length === 0 && findWatchdogNarratives(d1).length === 0
      && !d1.messages.some(m => m?.source?.form === 'notice'))
  check('the dead seam logged exactly one operator warning',
    ctx.logs.filter(l => l.startsWith('warn:') && l.includes('snapshotEvents missing')).length === 1)
  const d2 = await runPreStep(ctx, { agent, messages: [] }, { kind: 'enter', messages: [] })
  check('the unavailable warning fires exactly once (no per-step nagging)',
    ctx.logs.filter(l => l.startsWith('warn:') && l.includes('snapshotEvents missing')).length === 1
      && findWatchdogNarratives(d2).length === 0)
  rmSync(tmp, { recursive: true, force: true })
}

section('C37: card answer gaps are operator-side only — the user\'s choice never leaks through the delta')
{
  // The bst-code 2026-12-07 incident: a card WAS answered (the user chose
  // 「不存在」) but the model stayed blind exactly where it hurt. v3.2.0 P0
  // fix: the watchdog must NOT push the answer payload into the model view —
  // the pre-step delta is persisted verbatim as user/message events, so any
  // tool-role write there poisons the session. The gap stays operator-side.
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c37-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const sess = makeFakeSession()
  const sessAgent = { id: 'agent-card', session: sess }
  sess.append('user/message', fakeUserMessage('u1', 'check the disk state please'))
  sess.append('assistant/message', { turn: 0, step: 0, message: fakeAssistantMessage('aCard', [fakeToolUseBlock('call_CARD2', 'ask_user_question', { q: 'disk state' })]) })
  sess.append('tool/call', { turn: 0, step: 0, callId: 'call_CARD2', name: 'ask_user_question', arguments: '{"questions":[{"header":"磁盘状态","id":"neurad_state","options":[{"label":"存在且有完整内容"},{"label":"存在但为空/残留"},{"label":"不存在"}],"question":"工具结果传不回来，麻烦看一眼磁盘上的实际状态"}]}' })
  sess.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('call_CARD2', '{"answers":[{"id":"neurad_state","selected":["不存在"]}]}') }, { surface: false })
  const decision = await runPreStep(ctx, { agent: sessAgent, messages: [] },
    { kind: 'enter', messages: sess.deriveMessages() })
  triggerFinalWatch(ctx, sess.deriveMessages(), sess.id)
  check('lost card answer is never injected into the delta (no tool-role message, payload absent)',
    decision.messages.every(m => m?.role !== 'tool')
      && !decision.messages.some(m => JSON.stringify(m?.content ?? []).includes('不存在')))
  check('the card gap is logged operator-side (the choice survives for the operator)',
    ctx.logs.some(l => l.includes('settlement gap detected') && l.includes('call call_CARD2')))
  check('the model view carries no receipt narrative',
    findWatchdogNarratives(decision).length === 0)
  // No in-context write exists (v3.2.0 P0 fix): a second real gap (a plain
  // read with a sensitive body) stays operator-side too — no delta write may
  // carry it, whatever the body.
  sess.append('tool/call', { turn: 0, step: 1, callId: 'call_READ', name: 'read', arguments: '{"file_path":"secret.txt"}' })
  sess.append('assistant/message', { turn: 0, step: 1, message: fakeAssistantMessage('aRead', [fakeToolUseBlock('call_READ', 'read', { file_path: 'secret.txt' })]) })
  sess.append('tool/result', { turn: 0, step: 1, message: fakeToolResult('call_READ', 'SECRET-BODY-MUST-NOT-LEAK') }, { surface: false })
  const delta2 = sess.deriveMessages()
  const decision2 = await runPreStep(ctx, { agent: sessAgent, messages: [] },
    { kind: 'enter', messages: delta2 })
  triggerFinalWatch(ctx, sess.deriveMessages(), sess.id)
  const fresh2 = freshMessages(decision2, delta2)
  check('both gaps stay out of the model view; each is logged operator-side once',
    fresh2.every(m => m?.role !== 'tool')
      && !decision2.messages.some(m => JSON.stringify(m?.content ?? []).includes('SECRET-BODY-MUST-NOT-LEAK'))
      && ctx.logs.filter(l => l.includes('settlement gap detected')).length === 2
      && findWatchdogNarratives(decision2).length === 0)
  rmSync(tmp, { recursive: true, force: true })
}
