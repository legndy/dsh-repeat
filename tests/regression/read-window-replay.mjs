// v2.0.0 Feature B — read-class windowed replay integration (C24-C30).
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guard, check, section, stubCtx, MiniPipeline, agent, makeTools } from './harness.mjs'
import { runPreStep } from './fixtures.mjs'
// ---------------------------------------------------------------------------
// v2.0.0 — Feature B: read-class windowed replay (integration, C24-C30)
// ---------------------------------------------------------------------------

section('C24: Feature B — read-class window replay across a broken chain (A-B-A)')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c24-'))
  writeFileSync(join(tmp, 'a.txt'), 'A'); writeFileSync(join(tmp, 'b.txt'), 'B')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'w1', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  await pipe.run({ callId: 'w2', name: 'read', arguments: { file_path: 'b.txt' }, agent })
  const r3 = await pipe.run({ callId: 'w3', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  check('read A-B-A: the third call replays WITHOUT re-executing (the 09:37 scene)',
    pipe.bodyCount('read') === 2)
  check('window replay carries the standard banner first',
    r3.content[0]?.type === 'text' && r3.content[0].text.startsWith('[tool-ledger-guard] replayed: NOT re-executed.'))
  check('banner names the original settlement and stays faithful to its content',
    r3.content[0].text.includes('original_call_id: w1') && JSON.stringify(r3.content).includes('A'))
  rmSync(tmp, { recursive: true, force: true })
}

section('C25: Feature B — window expiry forces a fresh execution')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c25-'))
  writeFileSync(join(tmp, 'a.txt'), 'A'); writeFileSync(join(tmp, 'b.txt'), 'B')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { readReplayWindowMs: 1000 })
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'x1', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  await pipe.run({ callId: 'x2', name: 'read', arguments: { file_path: 'b.txt' }, agent })
  // Expire the window deterministically: the guard compares the settlement
  // against Date.now(), so jump the test clock past the 1000ms window.
  const originalDateNow = Date.now
  try {
    Date.now = () => originalDateNow() + 1500
    const r3 = await pipe.run({ callId: 'x3', name: 'read', arguments: { file_path: 'a.txt' }, agent })
    check('expired window executes the read fresh', pipe.bodyCount('read') === 3)
    check('expired-window result carries no banner', !JSON.stringify(r3.content).includes('replayed: NOT re-executed'))
  } finally {
    Date.now = originalDateNow
  }
  rmSync(tmp, { recursive: true, force: true })
}

section('C26: Feature B — freshness gate holds on the window path')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c26-'))
  writeFileSync(join(tmp, 'a.txt'), 'v1'); writeFileSync(join(tmp, 'b.txt'), 'B')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'y1', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  await pipe.run({ callId: 'y2', name: 'read', arguments: { file_path: 'b.txt' }, agent })
  writeFileSync(join(tmp, 'a.txt'), 'v2-externally-changed')
  const r3 = await pipe.run({ callId: 'y3', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  check('externally changed target releases a fresh read even inside the window',
    pipe.bodyCount('read') === 3)
  check('fresh read sees the new content and no banner',
    r3.isError === false && JSON.stringify(r3.content).includes('v2-externally-changed')
      && !JSON.stringify(r3.content).includes('replayed: NOT re-executed'))
  rmSync(tmp, { recursive: true, force: true })
}

section('C27: Feature B — red lines: mutating-class exclusion and replayExclude priority')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c27a-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { readReplayTools: ['bash'], sideEffectPolicy: 'off' })
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'z1', name: 'bash', arguments: { command: 'echo hi' }, agent })
  await pipe.run({ callId: 'z2', name: 'bash', arguments: { command: 'echo world' }, agent })
  const r3 = await pipe.run({ callId: 'z3', name: 'bash', arguments: { command: 'echo hi' }, agent })
  check('shell tools stay outside the window path even when explicitly listed',
    pipe.bodyCount('bash') === 3)
  check('shell A-B-A result carries no banner', !JSON.stringify(r3.content).includes('replayed: NOT re-executed'))
  rmSync(tmp, { recursive: true, force: true })
}
{
  // Shipped default: the bash A-B-A shape folds via the Feature F side-effect
  // window (shell is side-effect class) — one execution per intent.
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c27a2-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'zf1', name: 'bash', arguments: { command: 'echo hi' }, agent })
  await pipe.run({ callId: 'zf2', name: 'bash', arguments: { command: 'echo world' }, agent })
  const r3 = await pipe.run({ callId: 'zf3', name: 'bash', arguments: { command: 'echo hi' }, agent })
  check('shell A-B-A folds to the first outcome under the default side-effect window',
    pipe.bodyCount('bash') === 2
      && r3.content.some(block => block.type === 'text'
        && block.text.includes('side-effect fold') && block.text.includes('original_call_id: zf1')))
  rmSync(tmp, { recursive: true, force: true })
}
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c27b-'))
  writeFileSync(join(tmp, 'a.txt'), 'A'); writeFileSync(join(tmp, 'b.txt'), 'B')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { replayExclude: ['read'] })
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'aa1', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  await pipe.run({ callId: 'aa2', name: 'read', arguments: { file_path: 'b.txt' }, agent })
  const r3 = await pipe.run({ callId: 'aa3', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  check('replayExclude outranks the window path (read listed-excluded executes fresh)',
    pipe.bodyCount('read') === 3)
  check('excluded read result carries no banner', !JSON.stringify(r3.content).includes('replayed: NOT re-executed'))
  rmSync(tmp, { recursive: true, force: true })
}

section('C28: Feature B — off mode restores consecutive-chain-only semantics')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c28-'))
  writeFileSync(join(tmp, 'a.txt'), 'A'); writeFileSync(join(tmp, 'b.txt'), 'B')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { readReplayMode: 'off' })
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'ab1', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  await pipe.run({ callId: 'ab2', name: 'read', arguments: { file_path: 'b.txt' }, agent })
  const r3 = await pipe.run({ callId: 'ab3', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  check('off mode: A-B-A executes fresh (P1a chain-only, as before v2.0.0)',
    pipe.bodyCount('read') === 3)
  check('off mode: no banner on the interleaved re-read', !JSON.stringify(r3.content).includes('replayed: NOT re-executed'))
  rmSync(tmp, { recursive: true, force: true })
}

section('C29: Feature B — annotate mode stamps the read-repeat warning without replaying')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c29-'))
  writeFileSync(join(tmp, 'a.txt'), 'A'); writeFileSync(join(tmp, 'b.txt'), 'B')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { readReplayMode: 'annotate' })
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'ac1', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  const r2 = await pipe.run({ callId: 'ac2', name: 'read', arguments: { file_path: 'b.txt' }, agent })
  const r3 = await pipe.run({ callId: 'ac3', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  check('annotate mode still executes the read fresh', pipe.bodyCount('read') === 3)
  check('the repeated read result carries the read-repeat stamp',
    r3.content.some(block => block.type === 'text' && block.text.includes('[tool-ledger-guard] read-repeat:')))
  check('the stamp names the original call and warns against identical re-reads',
    JSON.stringify(r3.content).includes('ac1') && !JSON.stringify(r2.content).includes('read-repeat'))
  rmSync(tmp, { recursive: true, force: true })
}

section('C30: Feature B — user interjection gates the window path')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c30-'))
  writeFileSync(join(tmp, 'a.txt'), 'A'); writeFileSync(join(tmp, 'b.txt'), 'B')
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const pipe = new MiniPipeline(ctx, makeTools(tmp))
  await pipe.run({ callId: 'ad1', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  await runPreStep(ctx, {
    agent,
    messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'go on' }], source: { kind: 'user' } }],
  }, { kind: 'enter', messages: [] })
  const r2 = await pipe.run({ callId: 'ad2', name: 'read', arguments: { file_path: 'a.txt' }, agent })
  check('a repeat after fresh user input executes fresh (intent, not a lost loop)',
    pipe.bodyCount('read') === 2)
  check('post-interjection re-read carries no banner', !JSON.stringify(r2.content).includes('replayed: NOT re-executed'))
  rmSync(tmp, { recursive: true, force: true })
}
