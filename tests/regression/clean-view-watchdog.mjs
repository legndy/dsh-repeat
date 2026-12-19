// v2.0.0 Feature A integration — settlement receipt / clean view (C31).
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guard, check, section, stubCtx } from './harness.mjs'
import { fakeUserMessage, fakeToolResult, fakeAssistantMessage, fakeToolUseBlock, findReceiptBlocks, findWatchdogNarratives, findSilentRepairs, freshMessages, makeFakeSession, runPreStep, triggerFinalWatch } from './fixtures.mjs'
// ---------------------------------------------------------------------------
// v2.0.0/3.6.1 — Feature A integration: settlement watchdog on pre-step + final request (C31)
// ---------------------------------------------------------------------------

section('C31: clean-view watchdog end-to-end on the pre-step + final request (Feature A)')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c31a-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const sess = makeFakeSession()
  const sessAgent = { id: 'agent-receipt', session: sess }
  sess.append('user/message', fakeUserMessage('u1', 'please read a.txt'))
  sess.append('assistant/message', { turn: 0, step: 0, message: fakeAssistantMessage('aX', [fakeToolUseBlock('call_X', 'read', { file_path: 'a.txt' })]) })
  sess.append('tool/call', { turn: 0, step: 0, callId: 'call_X', name: 'read', arguments: JSON.stringify({ file_path: 'a.txt' }) })
  // The gap: the result really settled, but it never reached the surface the
  // model's prefix derives from. v3.2.0 P0 fix: the watchdog NEVER writes
  // into the pre-step delta (the loop persists delta messages verbatim as
  // user/message events, so a tool-role repair there breaks restart/resume/
  // fork validation) — the gap stays operator-side: one log, aging, alert.
  sess.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('call_X', 'A-content') }, { surface: false })
  const decision = await runPreStep(ctx, { agent: sessAgent, messages: [] },
    { kind: 'enter', messages: sess.deriveMessages() })
  triggerFinalWatch(ctx, sess.deriveMessages(), sess.id)
  check('a settled result missing from the view is never written into the delta (no tool-role message)',
    decision.messages.every(m => m?.role !== 'tool')
      && !decision.messages.some(m => JSON.stringify(m?.content ?? []).includes('A-content')))
  check('no watchdog narrative enters the model context',
    findWatchdogNarratives(decision).length === 0 && findReceiptBlocks(decision).length === 0)
  check('the gap is logged operator-side exactly once',
    ctx.logs.filter(l => l.includes('settlement gap detected') && l.includes('call call_X')).length === 1)
  check('the watchdog left the session untouched (no repair event appended)',
    sess.events.length === 4)
  // The next pre-step sees the same gap: no injection, no re-log (dedup),
  // the model context stays clean — the gap lives only in operator telemetry.
  const delta2 = sess.deriveMessages()
  const decision2 = await runPreStep(ctx, { agent: sessAgent, messages: [] },
    { kind: 'enter', messages: delta2 })
  triggerFinalWatch(ctx, sess.deriveMessages(), sess.id)
  check('the same gap is never re-logged or injected on the next step (operator-side dedup)',
    freshMessages(decision2, delta2).every(m => m?.role !== 'tool')
      && ctx.logs.filter(l => l.includes('settlement gap detected') && l.includes('call call_X')).length === 1
      && findWatchdogNarratives(decision2).length === 0)
  // Empty recorded body: there is nothing real to replay — never fabricate.
  // The gap goes to the operator log only.
  sess.append('assistant/message', { turn: 0, step: 2, message: fakeAssistantMessage('aY', [fakeToolUseBlock('call_Y', 'read', { file_path: 'void' })]) })
  sess.append('tool/call', { turn: 0, step: 2, callId: 'call_Y', name: 'read', arguments: '{"file_path":"void"}' })
  sess.append('tool/result', { turn: 0, step: 2, message: fakeToolResult('call_Y', '') }, { surface: false })
  const decisionY = await runPreStep(ctx, { agent: sessAgent, messages: [] },
    { kind: 'enter', messages: sess.deriveMessages() })
  triggerFinalWatch(ctx, sess.deriveMessages(), sess.id)
  check('an empty recorded body is never fabricated into the model view (operator log only)',
    decisionY.messages.every(m => m?.role !== 'tool')
      && findWatchdogNarratives(decisionY).length === 0
      && ctx.logs.some(l => l.includes('settlement gap detected') && l.includes('call call_Y')))
  // Aging is operator-side: each unhealed gap logs its alert exactly once at
  // the ESCALATION_AGING_LIMIT step, and the model never sees the reason, a
  // counter, or a recovery ask (docs/CLEAN-VIEW-WATCHDOG.md §2).
  for (let i = 0; i < 2; i++) {
    await runPreStep(ctx, { agent: sessAgent, messages: [] },
      { kind: 'enter', messages: sess.deriveMessages() })
    triggerFinalWatch(ctx, sess.deriveMessages(), sess.id)
  }
  check('silent-retry exhaustion alerts the operator exactly once per gap; model context stays clean',
    ctx.logs.filter(l => l.includes('operator alert') && l.includes('call:call_X')).length === 1
    && ctx.logs.filter(l => l.includes('operator alert') && l.includes('call:call_Y')).length === 1)
  rmSync(tmp, { recursive: true, force: true })
}
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c31b-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const sess = makeFakeSession()
  const sessAgent = { id: 'agent-complete', session: sess }
  sess.append('user/message', fakeUserMessage('u1', 'go'))
  sess.append('assistant/message', { turn: 0, step: 0, message: fakeAssistantMessage('a1', [fakeToolUseBlock('cOK', 'read', { file_path: 'x' })]) })
  sess.append('tool/call', { turn: 0, step: 0, callId: 'cOK', name: 'read', arguments: '{"file_path":"x"}' })
  sess.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('cOK', 'x-content') })
  const decision = await runPreStep(ctx, { agent: sessAgent, messages: [] },
    { kind: 'enter', messages: sess.deriveMessages() })
  triggerFinalWatch(ctx, sess.deriveMessages(), sess.id)
  check('complete prefix → quiet round: no repair, no receipt, no narrative',
    findSilentRepairs(decision).length === 0 && findWatchdogNarratives(decision).length === 0)
  // Card-genericity: an ANSWERED card whose answer never reached the prefix is
  // a gap like any other — operator-side only; the answer payload must never
  // be pushed into the model view through the pre-step delta.
  sess.append('assistant/message', { turn: 0, step: 1, message: fakeAssistantMessage('aC', [fakeToolUseBlock('call_CARD', 'my_custom_card', { q: 'direction?' })]) })
  sess.append('tool/call', { turn: 0, step: 1, callId: 'call_CARD', name: 'my_custom_card', arguments: '{"q":"direction?"}' })
  sess.append('tool/result', {
    turn: 0, step: 1,
    message: fakeToolResult('call_CARD', JSON.stringify({ answers: [{ id: 'q', selected: ['north'] }] })),
  }, { surface: false })
  const decision3 = await runPreStep(ctx, { agent: sessAgent, messages: [] }, { kind: 'enter', messages: [] })
  triggerFinalWatch(ctx, sess.deriveMessages(), sess.id)
  check('a settled unknown-tool card answer missing from the view is logged operator-side, never injected (genericity)',
    decision3.messages.every(m => m?.role !== 'tool')
      && !decision3.messages.some(m => JSON.stringify(m?.content ?? []).includes('north'))
      && ctx.logs.some(l => l.includes('settlement gap detected') && l.includes('call call_CARD')))
  check('the card gap stays free of receipt narrative in the model context',
    findWatchdogNarratives(decision3).length === 0)
  // Persisted steer message missing from the prefix.
  sess.append('user/message', fakeUserMessage('u_steer', 'stop, run tests first'), { surface: false })
  const decision4 = await runPreStep(ctx, { agent: sessAgent, messages: [] }, { kind: 'enter', messages: [] })
  triggerFinalWatch(ctx, sess.deriveMessages(), sess.id)
  check('a persisted user steer missing from the view is logged operator-side, never injected',
    findWatchdogNarratives(decision4).length === 0
      && !decision4.messages.some(m => m?.id === 'u_steer')
      && ctx.logs.some(l => l.includes('settlement gap detected') && l.includes('user message u_steer')))
  rmSync(tmp, { recursive: true, force: true })
}
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c31c-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const sess = makeFakeSession()
  const sessAgent = { id: 'agent-shadow', session: sess }
  sess.append('user/message', fakeUserMessage('u1', 'go'))
  sess.append('tool/call', { turn: 0, step: 0, callId: 'cOld', name: 'read', arguments: '{}' })
  const resultSeq = sess.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('cOld', 'old') })
  sess.append('assistant/message', { turn: 0, step: 0, message: fakeAssistantMessage('aOld', [fakeToolUseBlock('cOld', 'read', {})]) })
  check('sanity: visible result means quiet round before compaction',
    (await runPreStep(ctx, { agent: sessAgent, messages: [] },
      { kind: 'enter', messages: sess.deriveMessages() })).messages
      .filter(m => m?.role === 'tool' && m?.source?.form === 'silent-repair').length === 0)
  sess.replace(resultSeq, resultSeq, 'compacted: earlier reads summarized')
  const decision = await runPreStep(ctx, { agent: sessAgent, messages: [] },
    { kind: 'enter', messages: sess.deriveMessages() })
  triggerFinalWatch(ctx, sess.deriveMessages(), sess.id)
  check('compaction-shadowed settlements are never repaired or reported (intentional absence)',
    findSilentRepairs(decision).length === 0 && findWatchdogNarratives(decision).length === 0
      && !ctx.logs.some(l => l.includes('settlement gap detected') && l.includes('cOld')))
  rmSync(tmp, { recursive: true, force: true })
}
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c31d-'))
  // off mode: gaps exist but the check is disabled entirely.
  const ctxOff = stubCtx(tmp)
  guard.apply(ctxOff, { receiptCheck: 'off' })
  const sessOff = makeFakeSession()
  sessOff.append('tool/call', { turn: 0, step: 0, callId: 'cGap', name: 'read', arguments: '{}' })
  sessOff.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('cGap', 'lost') }, { surface: false })
  const offDecision = await runPreStep(ctxOff, { agent: { id: 'agent-off', session: sessOff }, messages: [] }, { kind: 'enter', messages: [] })
  triggerFinalWatch(ctxOff, sessOff.deriveMessages(), sessOff.id)
  check('receiptCheck off: no silent repair and no gap log even with a live gap',
    findSilentRepairs(offDecision).length === 0
      && ctxOff.logs.every(l => !l.includes('settlement gap')))
  // reject passthrough: no receipt folding onto non-enter decisions.
  const ctxRej = stubCtx(tmp)
  guard.apply(ctxRej, {})
  const sessRej = makeFakeSession()
  sessRej.append('tool/call', { turn: 0, step: 0, callId: 'cGap2', name: 'read', arguments: '{}' })
  sessRej.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('cGap2', 'lost') }, { surface: false })
  const rejDecision = await runPreStep(ctxRej, { agent: { id: 'agent-rej', session: sessRej }, messages: [] }, { kind: 'reject' })
  check('reject decisions pass through without receipt folding',
    rejDecision.kind === 'reject' && rejDecision.messages === undefined)
  rmSync(tmp, { recursive: true, force: true })
}

section('C31e: final request is the watchdog authority (v3.6.1)')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c31e-'))
  // (a) The session still carries the result (old pre-step union would have
  // carried it too), but the FINAL request omits it — this is a real gap and
  // must now be reported. Pre-step alone no longer decides.
  {
    const ctx = stubCtx(tmp)
    guard.apply(ctx, {})
    const sess = makeFakeSession()
    const sessAgent = { id: 'agent-final-a', session: sess }
    sess.append('user/message', fakeUserMessage('u1', 'go'))
    sess.append('assistant/message', { turn: 0, step: 0, message: fakeAssistantMessage('aF', [fakeToolUseBlock('cFinal', 'read', { file_path: 'x' })]) })
    sess.append('tool/call', { turn: 0, step: 0, callId: 'cFinal', name: 'read', arguments: '{"file_path":"x"}' })
    sess.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('cFinal', 'lost-at-wire') })
    await runPreStep(ctx, { agent: sessAgent, messages: [] },
      { kind: 'enter', messages: sess.deriveMessages() })
    check('pre-step alone does not decide the gap (the final request is not built yet)',
      !ctx.logs.some(l => l.includes('settlement gap detected') && l.includes('cFinal')))
    const finalMessages = sess.deriveMessages().filter(m => m?.toolCallId !== 'cFinal')
    triggerFinalWatch(ctx, finalMessages, sess.id)
    check('final request omitting a settled result is a gap even when the pre-step union would carry it',
      ctx.logs.filter(l => l.includes('settlement gap detected') && l.includes('call cFinal')).length === 1)
  }
  // (b) The session surface has no result (old pre-step union had none), but
  // the final request carries a real tool result for the call — not a gap.
  {
    const ctx = stubCtx(tmp)
    guard.apply(ctx, {})
    const sess = makeFakeSession()
    const sessAgent = { id: 'agent-final-b', session: sess }
    sess.append('user/message', fakeUserMessage('u1', 'go'))
    sess.append('tool/call', { turn: 0, step: 0, callId: 'cSeen', name: 'read', arguments: '{"file_path":"x"}' })
    sess.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('cSeen', 'from-surface-false') }, { surface: false })
    await runPreStep(ctx, { agent: sessAgent, messages: [] },
      { kind: 'enter', messages: sess.deriveMessages() })
    triggerFinalWatch(ctx, [...sess.deriveMessages(), fakeToolResult('cSeen', 'seen')], sess.id)
    check('a final request that carries the settled result is quiet (pre-step surface gap alone is not enough)',
      !ctx.logs.some(l => l.includes('settlement gap detected') || l.includes('operator alert')))
  }
  rmSync(tmp, { recursive: true, force: true })
}

section('C31f: aging counts consecutive observed steps and resets on visibility; retries count once')
{
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c31f-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const sess = makeFakeSession()
  const sessAgent = { id: 'agent-aging-final', session: sess }
  sess.append('user/message', fakeUserMessage('u1', 'go'))
  sess.append('tool/call', { turn: 0, step: 0, callId: 'cAge', name: 'read', arguments: '{"file_path":"x"}' })
  sess.append('tool/result', { turn: 0, step: 0, message: fakeToolResult('cAge', 'lost') }, { surface: false })
  const missing = () => sess.deriveMessages()
  const visible = () => [...sess.deriveMessages(), fakeToolResult('cAge', 'back')]
  const step = async (finalMessages) => {
    await runPreStep(ctx, { agent: sessAgent, messages: [] }, { kind: 'enter', messages: sess.deriveMessages() })
    triggerFinalWatch(ctx, finalMessages, sess.id)
  }
  const alerts = () => ctx.logs.filter(l => l.includes('operator alert') && l.includes('call:cAge')).length

  await step(missing())
  triggerFinalWatch(ctx, missing(), sess.id) // same pre-step, second request attempt
  check('two request attempts inside one step count as one aging step (no alert yet)', alerts() === 0)
  await step(visible())
  await step(missing())
  await step(missing())
  check('a visible final request resets the consecutive count: two later unhealed steps still do not alert', alerts() === 0)
  await step(missing())
  check('a third consecutive observed missing step alerts exactly once', alerts() === 1)
  await step(missing())
  check('further missing steps do not re-alert the same gap', alerts() === 1)
  rmSync(tmp, { recursive: true, force: true })
}
