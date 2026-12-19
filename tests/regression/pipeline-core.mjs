// Tier C — plugin integration on the mini-pipeline (C1-C11).
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guard, check, section, stubCtx, MiniPipeline, agent, makeTools, PromiseWithResolvers } from './harness.mjs'
// ---------------------------------------------------------------------------
// Tier C — plugin integration on the mini-pipeline
// ---------------------------------------------------------------------------

section('Tier C: replay, freshness, fingerprint, cards, destructive guard, re-anchor')

// C1 — replay: 2nd identical call is served from the ledger, body not re-run.
{
  section('C1: same-signature replay without re-execution')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c1-'))
  writeFileSync(join(tmp, 'a.txt'), 'hello')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  const args = { file_path: 'a.txt' }
  const r1 = await pipe.run({ callId: 'c1', name: 'read', arguments: args, agent })
  const r2 = await pipe.run({ callId: 'c2', name: 'read', arguments: args, agent })
  check('first call executes the body once', pipe.bodyCount('read') === 1)
  check('first call has no banner', !JSON.stringify(r1.content).includes('tool-ledger-guard'))
  check('second call does NOT re-execute the body', pipe.bodyCount('read') === 1)
  console.log('DBG-C1-r2:', JSON.stringify(r2))
  check('second call isError=false with same rendered content', r2.isError === false && JSON.stringify(r2.content).includes('hello'))
  check('second call carries the replay banner first',
    r2.content[0]?.type === 'text' && r2.content[0].text.startsWith('[tool-ledger-guard] replayed: NOT re-executed.'))
  check('banner names first_executed_at and original_call_id',
    r2.content[0].text.includes('first_executed_at:') && r2.content[0].text.includes('original_call_id: c1'))
  rmSync(tmp, { recursive: true, force: true })
}

// C2 — freshness: target changed on disk ⇒ re-execute instead of replay.
{
  section('C2: freshness escape on changed target')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c2-'))
  writeFileSync(join(tmp, 'b.txt'), 'v1')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  const args = { file_path: 'b.txt' }
  await pipe.run({ callId: 'd1', name: 'read', arguments: args, agent })
  writeFileSync(join(tmp, 'b.txt'), 'v2-longer')
  const r2 = await pipe.run({ callId: 'd2', name: 'read', arguments: args, agent })
  check('changed target re-executes the body', pipe.bodyCount('read') === 2)
  check('re-executed call sees fresh content, no banner',
    r2.isError === false && JSON.stringify(r2.content).includes('v2-longer')
      && !JSON.stringify(r2.content).includes('tool-ledger-guard'))
  rmSync(tmp, { recursive: true, force: true })
}

// C3 — fingerprint: mutating tool result carries md5/bytes/lines.
{
  section('C3: mutation fingerprint stamp')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c3-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  const args = { file_path: 'w.txt', content: 'one\ntwo\n' }
  const r1 = await pipe.run({ callId: 'e1', name: 'write', arguments: args, agent })
  const text = r1.content.map(block => block.type === 'text' ? block.text : '').join('\n')
  const expectedMd5 = createHash('md5').update('one\ntwo\n').digest('hex')
  check('write result carries a fingerprint line',
    text.includes(`[fingerprint] ${join(tmp, 'w.txt')} | md5: ${expectedMd5}`))
  check('fingerprint reports bytes and lines',
    text.includes('bytes:') && /lines: 2/.test(text))
  // A second identical write is a replay (body skipped) AND its banner leads.
  const r2 = await pipe.run({ callId: 'e2', name: 'write', arguments: args, agent })
  check('identical write is replayed, not re-executed', pipe.bodyCount('write') === 1)
  check('replayed write keeps the fingerprint line after the banner',
    r2.content[0].text.startsWith('[tool-ledger-guard] replayed')
      && r2.content.some(block => block.type === 'text' && block.text.startsWith('[fingerprint]')))
  rmSync(tmp, { recursive: true, force: true })
}

// C4 — write-class A-B-A: the read-class window path still never touches
// write-class tools (the v2.0.0 red line, asserted with the side-effect fold
// off), and the shipped Feature F side-effect window folds the
// amplifier-duplicate shape (A, B, A) to the first outcome without
// re-execution (v2.2.0 default).
{
  section('C4: write-class A-B-A — read-window red line holds; side-effect fold applies')
  {
    const tmp = mkdtempSync(join(tmpdir(), 'tlg-c4-'))
    writeFileSync(join(tmp, 'a.txt'), 'A'); writeFileSync(join(tmp, 'b.txt'), 'B')
    const ctx = stubCtx(tmp)
    guard.apply(ctx, { readReplayTools: ['read', 'write'], sideEffectPolicy: 'off' })
    const pipe = new MiniPipeline(ctx, makeTools(tmp))
    await pipe.run({ callId: 'f1', name: 'write', arguments: { file_path: 'a.txt', content: 'A' }, agent })
    await pipe.run({ callId: 'f2', name: 'write', arguments: { file_path: 'b.txt', content: 'B' }, agent })
    const r3 = await pipe.run({ callId: 'f3', name: 'write', arguments: { file_path: 'a.txt', content: 'A' }, agent })
    check('write-class stays outside the read window path even when explicitly listed', pipe.bodyCount('write') === 3)
    check('write re-execution carries no replay banner', !JSON.stringify(r3.content).includes('replayed: NOT re-executed'))
    rmSync(tmp, { recursive: true, force: true })
  }
  {
    const tmp = mkdtempSync(join(tmpdir(), 'tlg-c4b-'))
    writeFileSync(join(tmp, 'a.txt'), 'A'); writeFileSync(join(tmp, 'b.txt'), 'B')
    const ctx = stubCtx(tmp)
    guard.apply(ctx, {})
    const pipe = new MiniPipeline(ctx, makeTools(tmp))
    await pipe.run({ callId: 'f1', name: 'write', arguments: { file_path: 'a.txt', content: 'A' }, agent })
    await pipe.run({ callId: 'f2', name: 'write', arguments: { file_path: 'b.txt', content: 'B' }, agent })
    const r3 = await pipe.run({ callId: 'f3', name: 'write', arguments: { file_path: 'a.txt', content: 'A' }, agent })
    check('interleaved same-content write folds to the first outcome (side-effect window)', pipe.bodyCount('write') === 2)
    check('fold result stamps the already-ran banner naming the original call',
      r3.content.some(block => block.type === 'text'
        && block.text.includes('already ran') && block.text.includes('original_call_id: f1')))
    rmSync(tmp, { recursive: true, force: true })
  }
}

// C5 — polling tools excluded: identical repeats always re-execute.
{
  section('C5: replayExclude keeps polling/control tools live')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c5-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'g1', name: 'ask_user_question', arguments: { q: '?' }, agent })
  await pipe.run({ callId: 'g2', name: 'ask_user_question', arguments: { q: '?' }, agent })
  check('ask_user_question re-executes (excluded from replay ledger path)', pipe.bodyCount('ask_user_question') === 2)
  rmSync(tmp, { recursive: true, force: true })
}

// C6 — card idempotency: a pending card suppresses a second issue.
{
  section('C6: pending ask_user_question card is not double-issued')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c6-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const tools = makeTools(tmp)
  let release
  const hold = new PromiseWithResolvers()
  tools.set('ask_user_question', {
    name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() { return hold.promise },
  })
  const pipe = new MiniPipeline(ctx, tools)
  const first = pipe.run({ callId: 'h1', name: 'ask_user_question', arguments: { q: 'color?' }, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  const second = await pipe.run({ callId: 'h2', name: 'ask_user_question', arguments: { q: 'color?' }, agent })
  check('second card call denied while pending',
    second.isError === true && JSON.stringify(second.content).includes("already awaiting the user's response"))
  check('denial carries CARD_ALREADY_PENDING identity',
    second.error?.info?.code === 'CARD_ALREADY_PENDING')
  release = undefined
  hold.resolve({ choice: 'blue' })
  const firstResult = await first
  check('first card completes normally with the answer',
    firstResult.isError === false && JSON.stringify(firstResult.content).includes('blue'))
  // After the answer, a fresh identical ask executes (P3 only guards the
  // pending window) — it blocks again on the new hold.
  const hold2 = new PromiseWithResolvers()
  tools.get('ask_user_question').execute = async () => hold2.promise
  const thirdRun = pipe.run({ callId: 'h3', name: 'ask_user_question', arguments: { q: 'color?' }, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  check('post-answer identical ask is allowed to execute again', pipe.bodyCount('ask_user_question') >= 1)
  hold2.resolve({ choice: 'red' })
  const third = await thirdRun
  check('third call result delivered', third.isError === false && JSON.stringify(third.content).includes('red'))
  rmSync(tmp, { recursive: true, force: true })
}

// C7 — destructive near-duplicate: annotate mode stamps, deny mode refuses.
{
  section('C7: destructive near-duplicate guard')
  {
    const tmp = mkdtempSync(join(tmpdir(), 'tlg-c7a-'))
    const ctx = stubCtx(tmp)
    guard.apply(ctx, { destructiveGuard: 'annotate' })
    const pipe = new MiniPipeline(ctx, makeTools(tmp))
    await pipe.run({ callId: 'i1', name: 'bash', arguments: { command: 'rm -rf /tmp/build-x' }, agent })
    const r2 = await pipe.run({ callId: 'i2', name: 'bash', arguments: { command: 'rm  -rf   /tmp/build-x' }, agent })
    check('annotate mode lets the near-duplicate run',
      pipe.bodyCount('bash') === 2 && r2.isError === false)
    check('annotate mode stamps the warning into the result',
      r2.content.some(block => block.type === 'text' && block.text.startsWith('[destructive-near-duplicate]')))
    const r3 = await pipe.run({ callId: 'i3', name: 'bash', arguments: { command: 'grep -n needle file.txt' }, agent })
    check('unrelated command is not annotated',
      !JSON.stringify(r3.content).includes('destructive-near-duplicate'))
    rmSync(tmp, { recursive: true, force: true })
  }
  {
    const tmp = mkdtempSync(join(tmpdir(), 'tlg-c7b-'))
    const ctx = stubCtx(tmp)
    guard.apply(ctx, { destructiveGuard: 'deny' })
    const pipe = new MiniPipeline(ctx, makeTools(tmp))
    await pipe.run({ callId: 'j1', name: 'bash', arguments: { command: 'git reset --hard HEAD~1' }, agent })
    const r2 = await pipe.run({ callId: 'j2', name: 'bash', arguments: { command: 'git  reset --hard HEAD~1' }, agent })
    check('deny mode refuses the near-duplicate destructive command',
      r2.isError === true && r2.error?.info?.code === 'DESTRUCTIVE_NEAR_DUPLICATE'
        && pipe.bodyCount('bash') === 1)
    rmSync(tmp, { recursive: true, force: true })
  }
}

// C8 — re-anchor escalation is operator-side only (clean view): the replay
// streak past reanchorAfter logs ONE warning; the model receives nothing but
// the replayed outcomes (no re-anchor notice in additionalContexts).
{
  section('C8: re-anchor signal stays in the operator log (model context clean)')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c8-'))
  writeFileSync(join(tmp, 'c.txt'), 'stable')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { reanchorAfter: 4 })
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  const args = { file_path: 'c.txt' }
  await pipe.run({ callId: 'k1', name: 'read', arguments: args, agent })
  for (let i = 2; i <= 5; i++) {
    const r = await pipe.run({ callId: `k${i}`, name: 'read', arguments: args, agent })
    check(`call #${i} (replayStreak ${i - 1}) adds no model-facing re-anchor context`, (r.additionalContexts ?? []).length === 0)
  }
  const reanchorWarns = ctx.logs.filter(l => l.startsWith('warn:') && l.includes('re-anchor'))
  check('call #5 (replayStreak 4 >= reanchorAfter) logged exactly one re-anchor signal for the operator',
    reanchorWarns.length === 1 && reanchorWarns[0].includes('model context untouched'))
  check('the re-anchor signal never carries the old delivery-loss diagnosis', !reanchorWarns[0].includes('delivery loss'))
  check('body still executed exactly once across the whole streak', pipe.bodyCount('read') === 1)
  rmSync(tmp, { recursive: true, force: true })
}

// C9 — user interjection resets the chain.
{
  section('C9: user interjection resets the repetition chain')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c9-'))
  writeFileSync(join(tmp, 'd.txt'), 'data')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  const args = { file_path: 'd.txt' }
  await pipe.run({ callId: 'l1', name: 'read', arguments: args, agent })
  await pipe.run({ callId: 'l2', name: 'read', arguments: args, agent })
  check('second identical call was replayed', pipe.bodyCount('read') === 1)
  // Simulate agent/pre-step with a user message in the claimed batch.
  const preStepListeners = ctx.listeners.get('agent/pre-step') ?? []
  for (const listener of preStepListeners) {
    await listener({ agent, messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'go on' }], source: { kind: 'user' } }] }, async () => ({ kind: 'enter', messages: [] }))
  }
  const r3 = await pipe.run({ callId: 'l3', name: 'read', arguments: args, agent })
  check('after user interjection the same call executes fresh', pipe.bodyCount('read') === 2)
  check('post-interjection result has no banner', !JSON.stringify(r3.content).includes('tool-ledger-guard'))
  rmSync(tmp, { recursive: true, force: true })
}

// C10 — agentless calls bypass the guard entirely.
{
  section('C10: agent-less dispatches are untouched')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c10-'))
  writeFileSync(join(tmp, 'e.txt'), 'x')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  const args = { file_path: 'e.txt' }
  await pipe.run({ callId: 'n1', name: 'read', arguments: args })
  const r2 = await pipe.run({ callId: 'n2', name: 'read', arguments: args })
  check('agent-less repeats execute normally', pipe.bodyCount('read') === 2)
  check('agent-less results carry no banner', !JSON.stringify(r2.content).includes('tool-ledger-guard'))
  rmSync(tmp, { recursive: true, force: true })
}

// C11 — variant replay through the ledger: different args ⇒ different key.
{
  section('C11: variant arguments are never served from the ledger')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c11-'))
  writeFileSync(join(tmp, 'f1.txt'), 'one')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'o1', name: 'bash', arguments: { command: 'echo hello' }, agent })
  const r2 = await pipe.run({ callId: 'o2', name: 'bash', arguments: { command: 'echo hello world' }, agent })
  check('variant command executes (ledger key differs)', pipe.bodyCount('bash') === 2)
  check('variant command result is normal', r2.isError === false && JSON.stringify(r2.content).includes('world'))
  rmSync(tmp, { recursive: true, force: true })
}
