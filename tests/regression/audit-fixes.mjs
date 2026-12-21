// Audit regressions — covers the core guard, stream, and card fixes.
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guard, check, section, stubCtx, MiniPipeline, makeTools } from './harness.mjs'
import { wrapStreamForMarker } from '../../plugin/lib/turn-end.js'

const drain = async (iter) => {
  const out = []
  let error
  try {
    for await (const chunk of iter) out.push(chunk)
  } catch (err) {
    error = err
  }
  return { out, error }
}

const makeEmitCtx = (cwd) => {
  const listeners = new Map()
  const logs = []
  const ctx = {
    workingDirectory: cwd ? { get: () => cwd } : undefined,
    systemPrompt: { section() {} },
    logger: {
      info: (m) => logs.push(String(m)),
      warn: (m) => logs.push(String(m)),
      error: (m) => logs.push(String(m)),
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {}
    },
    async emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) await fn(...args)
    },
    listeners,
    logs,
  }
  return ctx
}

section('Audit: signature, side-effect fold, in-flight dedup, pre-execute deny')
{
  const tmp = mkdtempSync(join(tmpdir(), 'dgs-audit-'))
  try {
    const dirA = join(tmp, 'dirA')
    const dirB = join(tmp, 'dirB')
    mkdirSync(dirA)
    mkdirSync(dirB)
    check('fingerprintFileSync returns undefined for directories (no collision)',
      guard.fingerprintFileSync(dirA) === undefined && guard.fingerprintFileSync(dirB) === undefined)
    check('fingerprintLine returns undefined for directories',
      guard.fingerprintLine(dirA) === undefined)

    const binPath = join(tmp, 'raw.bin')
    const raw = Buffer.from([0xff, 0xfe, 0x00, 0x0a, 0x80])
    writeFileSync(binPath, raw)
    const rawMd5 = createHash('md5').update(raw).digest('hex')
    const binLine = guard.fingerprintLine(binPath)
    check('fingerprintLine hashes raw bytes rather than decoded UTF-8',
      typeof binLine === 'string' && binLine.includes(`md5: ${rawMd5}`))

    // Side-effect fold freshness gate (write v1 -> write v2 -> write v1 must execute v1 again).
    const file = join(tmp, 'revert.txt')
    const ctx = stubCtx(tmp)
    guard.apply(ctx, {})
    let writes = 0
    const tools = makeTools(tmp)
    tools.set('write', {
      name: 'write',
      output: { render: (_a, v) => [{ type: 'text', text: String(v) }] },
      async execute(args) {
        writes += 1
        writeFileSync(file, args.content)
        return `wrote:${args.content}`
      },
    })
    const pipe = new MiniPipeline(ctx, tools)
    const a1 = { id: 'audit-fold' }
    await pipe.run({ callId: 'w1', name: 'write', arguments: { file_path: file, content: 'v1' }, agent: a1 })
    await pipe.run({ callId: 'w2', name: 'write', arguments: { file_path: file, content: 'v2' }, agent: a1 })
    const r3 = await pipe.run({ callId: 'w3', name: 'write', arguments: { file_path: file, content: 'v1' }, agent: a1 })
    check('side-effect fold refuses to swallow revert when on-disk fingerprint changed',
      writes === 3 && readFileSync(file, 'utf8') === 'v1' && !JSON.stringify(r3).includes('side-effect fold'))

    // Side-effect fold A-B-A attaches P1b fingerprint suffix.
    await pipe.run({ callId: 'b-sep', name: 'bash', arguments: { command: 'echo sep' }, agent: a1 })
    const r4 = await pipe.run({ callId: 'w4', name: 'write', arguments: { file_path: file, content: 'v1' }, agent: a1 })
    check('side-effect fold attaches P1b fingerprint on unchanged mutator fold',
      writes === 3
        && JSON.stringify(r4).includes('side-effect fold')
        && JSON.stringify(r4).includes('[fingerprint]'))

    // Parallel duplicate side-effect bash runs body once; thrown first call releases slot.
    let bashRuns = 0
    let shouldThrow = false
    tools.set('bash', {
      name: 'bash',
      output: { render: (_a, v) => [{ type: 'text', text: String(v) }] },
      async execute(args) {
        bashRuns += 1
        await new Promise((r) => setTimeout(r, 20))
        if (shouldThrow) throw new Error('transient boom')
        return `ran:${args.command}`
      },
    })
    const [p1, p2] = await Promise.all([
      pipe.run({ callId: 'par1', name: 'bash', arguments: { command: 'echo par' }, agent: a1 }),
      pipe.run({ callId: 'par2', name: 'bash', arguments: { command: 'echo par' }, agent: a1 }),
    ])
    check('parallel duplicate bash executes once and folds sibling',
      bashRuns === 1 && !p1.isError && JSON.stringify(p2).includes('side-effect fold'))

    bashRuns = 0
    shouldThrow = true
    const aThrow = { id: 'audit-throw' }
    await pipe.run({ callId: 'th1', name: 'bash', arguments: { command: 'echo retry' }, agent: aThrow })
    shouldThrow = false
    const retryOk = await pipe.run({ callId: 'th2', name: 'bash', arguments: { command: 'echo retry' }, agent: aThrow })
    check('failed in-flight call cleans up slot so next call runs fresh',
      bashRuns === 2 && retryOk.isError === false && JSON.stringify(retryOk).includes('ran:echo retry'))

    // External pre-execute deny never poisons replay ledger.
    const ctxDeny = stubCtx(tmp)
    let denyNext = false
    ctxDeny.on('tools/pre-execute', async (_exec, next) =>
      denyNext ? { kind: 'deny', reason: 'USER_DENIED_ONCE' } : next())
    guard.apply(ctxDeny, {})
    let dRuns = 0
    const denyTools = new Map([['bash', {
      name: 'bash',
      output: { render: (_a, v) => [{ type: 'text', text: String(v) }] },
      async execute() { dRuns += 1; return 'allowed-ok' },
    }]])
    const denyPipe = new MiniPipeline(ctxDeny, denyTools)
    const aDeny = { id: 'audit-deny' }
    await denyPipe.run({ callId: 'dn1', name: 'bash', arguments: { command: 'echo ok' }, agent: aDeny })
    denyNext = true
    const dn2 = await denyPipe.run({ callId: 'dn2', name: 'bash', arguments: { command: 'echo ok' }, agent: aDeny })
    denyNext = false
    const dn3 = await denyPipe.run({ callId: 'dn3', name: 'bash', arguments: { command: 'echo ok' }, agent: aDeny })
    check('pre-execute denial does not poison ledger or replay onto next allowed call',
      dRuns === 1 && dn2.isError === true && dn3.isError === false && !JSON.stringify(dn3).includes('USER_DENIED_ONCE'))

    // Non-array base content in post-execute stampDecision.
    const ctxStr = makeEmitCtx(tmp)
    guard.apply(ctxStr, {})
    const stExec = { callId: 'st1', name: 'read', arguments: { file_path: file }, agent: aDeny }
    await ctxStr.listeners.get('tools/execute')[0](stExec, async () => ({ isError: false, content: 'raw-string' }))
    const rawDecision = await ctxStr.listeners.get('tools/post-execute')[0](
      stExec,
      { isError: false, content: 'raw-string' },
      async () => ({ kind: 'accept', content: 'raw-string' }),
    )
    check('stampDecision handles non-array content safely',
      Array.isArray(rawDecision.content) && rawDecision.content[0] === 'raw-string')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

section('Audit: streams, turn-end isolation, volatile guards')
{
  // v3StreamRecords ignores auxiliary requests (e.g. purpose: 'title').
  const ctx = makeEmitCtx()
  guard.apply(ctx, { fallbackContinue: false })
  const llm = ctx.listeners.get('llm/stream')[0]
  await drain(llm(markAgentLoopRequest({ sessionId: 's-aux', messages: [] }), async function* () {
    yield { type: 'text-delta', index: 0, text: 'done <<<TURN_END>>>' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }))
  await drain(llm({ sessionId: 's-aux', messages: [], purpose: 'title' }, async function* () {
    yield { type: 'text-delta', index: 0, text: 'Title Text' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }))
  await ctx.listeners.get('agent/turn-stopping')[0](
    { agent: { id: 'a-aux', session: { id: 's-aux' } }, turn: 1 },
    async () => {},
  )
  check('turn-end compliance ignores non-loop auxiliary title requests',
    ctx.logs.some((line) => line.includes('marker-compliant stop (turn=1)')))

  // wrapStreamForMarker flushes withheld tail before finish, handles block-start tool-call, rejects prose marker.
  const recTail = { hadMarker: false, hadToolCall: false }
  const tailRun = await drain(wrapStreamForMarker((async function* () {
    yield { type: 'text-delta', index: 0, text: 'hello <<' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), recTail))
  const finishIdx = tailRun.out.findIndex((c) => c.type === 'finish')
  const tailIdx = tailRun.out.findIndex((c) => c.type === 'text-delta' && c.text.endsWith('<<'))
  check('wrapStreamForMarker flushes withheld tail before finish chunk',
    tailIdx >= 0 && finishIdx > tailIdx)

  const recTc = { hadMarker: false, hadToolCall: false }
  await drain(wrapStreamForMarker((async function* () {
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'tc1', name: 'read', arguments: '{}' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), recTc))
  check('wrapStreamForMarker detects tool-call blocks without tool-call-delta', recTc.hadToolCall === true)

  const recProse = { hadMarker: false, hadToolCall: false }
  const proseRun = await drain(wrapStreamForMarker((async function* () {
    yield { type: 'text-delta', index: 0, text: 'print `<<<TURN_END>>>` when finished' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'print `<<<TURN_END>>>` when finished' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), recProse))
  const proseDeltas = proseRun.out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  const proseEnd = proseRun.out.find((c) => c.type === 'block-end')?.block?.text
  check('wrapStreamForMarker rejects mid-prose marker mention as stop closing', recProse.hadMarker === false)
  check('wrapStreamForMarker preserves mid-prose backticked marker in deltas and block-end',
    proseDeltas === 'print `<<<TURN_END>>>` when finished'
    && proseEnd === 'print `<<<TURN_END>>>` when finished')

  const recSplitProse = { hadMarker: false, hadToolCall: false }
  const splitProseRun = await drain(wrapStreamForMarker((async function* () {
    yield { type: 'text-delta', index: 0, text: '没带 `<<<TURN_END>>>' }
    yield { type: 'text-delta', index: 0, text: '` 时会注入 turn_continue' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '没带 `<<<TURN_END>>>` 时会注入 turn_continue' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), recSplitProse))
  const splitProseDeltas = splitProseRun.out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  check('wrapStreamForMarker preserves marker when split right before closing backtick',
    recSplitProse.hadMarker === false
    && splitProseDeltas === '没带 `<<<TURN_END>>>` 时会注入 turn_continue'
    && splitProseRun.out.find((c) => c.type === 'block-end')?.block?.text === '没带 `<<<TURN_END>>>` 时会注入 turn_continue')

  const recBoth = { hadMarker: false, hadToolCall: false }
  const bothRun = await drain(wrapStreamForMarker((async function* () {
    yield { type: 'text-delta', index: 0, text: '结尾请写 `<<<TURN_END>>>`。\n<<<TURN_END>>>' }
    yield { type: 'text-delta', index: 0, text: '  \n' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '结尾请写 `<<<TURN_END>>>`。\n<<<TURN_END>>>  \n' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), recBoth))
  const bothDeltas = bothRun.out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  check('wrapStreamForMarker strips only trailing marker and preserves earlier mention',
    recBoth.hadMarker === true
    && bothDeltas === '结尾请写 `<<<TURN_END>>>`。\n'
    && bothRun.out.find((c) => c.type === 'block-end')?.block?.text === '结尾请写 `<<<TURN_END>>>`。\n')

  const recTwoSplit = { hadMarker: false, hadToolCall: false }
  const twoSplitRun = await drain(wrapStreamForMarker((async function* () {
    yield { type: 'text-delta', index: 0, text: 'first <<<TURN_END>>>' }
    yield { type: 'text-delta', index: 0, text: '  \n<<<' }
    yield { type: 'text-delta', index: 0, text: 'TURN_END>>>' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'first <<<TURN_END>>>  \n<<<TURN_END>>>' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), recTwoSplit))
  const twoSplitDeltas = twoSplitRun.out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  check('wrapStreamForMarker preserves first marker when a second split marker closes the block',
    recTwoSplit.hadMarker === true
    && twoSplitDeltas === 'first <<<TURN_END>>>  \n'
    && twoSplitRun.out.find((c) => c.type === 'block-end')?.block?.text === 'first <<<TURN_END>>>  \n')

  const recDeltaOnlyTail = { hadMarker: false, hadToolCall: false }
  const deltaOnlyTailRun = await drain(wrapStreamForMarker((async function* () {
    yield { type: 'text-delta', index: 0, text: 'Done.\n<<<TURN_END>>>' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), recDeltaOnlyTail))
  const deltaOnlyTailText = deltaOnlyTailRun.out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  check('wrapStreamForMarker drops trailing marker in delta-only stream before finish',
    recDeltaOnlyTail.hadMarker === true && deltaOnlyTailText === 'Done.\n')

  const recTickClose = { hadMarker: false, hadToolCall: false }
  const tickCloseRun = await drain(wrapStreamForMarker((async function* () {
    yield { type: 'text-delta', index: 0, text: 'Done.\n`<<<TURN_END>>>`' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), recTickClose))
  const tickCloseText = tickCloseRun.out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  check('wrapStreamForMarker strips trailing backtick-wrapped marker in delta-only stream',
    recTickClose.hadMarker === true && tickCloseText === 'Done.\n')

  const recMismatch = { hadMarker: false, hadToolCall: false }
  const mismatchRun = await drain(wrapStreamForMarker((async function* () {
    yield { type: 'text-delta', index: 0, text: 'foo <<<TURN_END>>>' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'foo <<<TURN_END>>> bar' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), recMismatch))
  const mismatchDeltas = mismatchRun.out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  check('wrapStreamForMarker preserves held marker when authoritative block-end continues past it',
    recMismatch.hadMarker === false
    && mismatchDeltas === 'foo <<<TURN_END>>>'
    && mismatchRun.out.find((c) => c.type === 'block-end')?.block?.text === 'foo <<<TURN_END>>> bar')

  check('recovery tool description and protocol text forbid direct model calls',
    guard.RECOVERY_TOOL_DESCRIPTION.includes('Do NOT call this tool yourself')
    && guard.recoveryProtocolText().includes(`Do NOT call ${guard.RECOVERY_TOOL_NAME} directly`))

  // wrapStreamForFallback re-checks isEngaged() after stream completes and guards non-string text.
  const stateFb = guard.createGuardState()
  guard.recordLoopStep(stateFb, 's-fb', { turn: 1, step: 1 })
  let engaged = true
  const fbRun = await drain(guard.wrapStreamForFallback((async function* () {
    yield { type: 'text-delta', index: 0, text: undefined }
    yield { type: 'text-delta', index: 0, text: 'print <<<TURN_END>>> when done' }
    engaged = false
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), {
    state: stateFb,
    log() {},
    isLoopRequest: true,
    isEngaged: () => engaged,
    sessionId: 's-fb',
    declaredTools: [guard.RECOVERY_TOOL_NAME],
    maxPerTurn: 3,
  }))
  check('wrapStreamForFallback skips injection when disengaged mid-stream',
    fbRun.error === undefined && fbRun.out.every((c) => c.type !== 'tool-call-delta'))

  engaged = true
  guard.recordLoopStep(stateFb, 's-fb2', { turn: 1, step: 1 })
  const fbProse = await drain(guard.wrapStreamForFallback((async function* () {
    yield { type: 'text-delta', index: 0, text: undefined }
    yield { type: 'text-delta', index: 0, text: 'remember <<<TURN_END>>> later' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), {
    state: stateFb,
    log() {},
    isLoopRequest: true,
    isEngaged: () => engaged,
    sessionId: 's-fb2',
    declaredTools: [guard.RECOVERY_TOOL_NAME],
    maxPerTurn: 3,
  }))
  check('wrapStreamForFallback ignores prose-only marker and triggers recovery',
    fbProse.error === undefined && fbProse.out.some((c) => c.type === 'tool-call-delta' && c.name === guard.RECOVERY_TOOL_NAME))

  // loader/volatile-update string element safety + boolReader rejects 'false' string.
  const ctxVol = makeEmitCtx()
  let fbVal = true
  guard.apply(ctxVol, {
    fallbackContinue: { get: () => fbVal },
    receiptCheck: 'off',
  })
  fbVal = 'false'
  let volThrew = false
  try {
    await ctxVol.emit('loader/volatile-update', ['fallbackContinue'])
  } catch {
    volThrew = true
  }
  check('loader/volatile-update handles string path elements without throwing', !volThrew)
  await ctxVol.listeners.get('agent/pre-step')[0](
    { agent: { id: 'a-b', session: { id: 's-b' } }, messages: [], turn: 1, step: 1 },
    async () => ({ kind: 'enter', messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] }] }),
  )
  check('boolReader ignores non-boolean string "false" and preserves boolean floor',
    ctxVol.logs.some((line) => line.includes('fallbackContinue "false" invalid')))
  await ctxVol.emit('dispose')
}

section('Audit: card-similarity edge cases')
{
  // card-similarity: id-less multi-question pairing + sibling preservation + rewritten id.
  const mapped = guard.mapAnsweredCard(
    { questions: [{ question: 'Q1', options: [{ label: 'Alpha' }] }, { question: 'Q2', options: [{ label: 'Beta' }] }] },
    { answers: [{ selected: ['Alpha'] }, { selected: ['Beta'] }], note: 'keep-me' },
    { questions: [{ id: 'n1', question: 'Q1', options: [{ label: 'Alpha!' }] }, { id: 'n2', question: 'Q2', options: [{ label: 'Beta!' }] }] },
    { minSimilarity: 0.2 },
  )
  check('mapAnsweredCard pairs id-less questions positionally and adopts target ids',
    mapped !== undefined
      && mapped.value.answers[0].id === 'n1'
      && mapped.value.answers[1].id === 'n2'
      && mapped.value.answers[1].selected[0] === 'Beta!')
  const parsedCard = guard.parseAnsweredCard({ value: { answers: [{ id: 'q', selected: ['A'] }], meta: 42 }, content: [] })
  check('parseAnsweredCard preserves sibling fields on canonical value', parsedCard?.value?.meta === 42)
}

section('Audit: in-flight final outcome, legacy config warn, retry watchdog')
{
  // When tools/post-execute blocks the leader of a concurrent duplicate batch,
  // waiters must NOT receive a fake success or fold banner.
  const ctxBlk = makeEmitCtx()
  let blkRuns = 0
  ctxBlk.on('tools/post-execute', async (exec, _res, next) => {
    if (exec.callId === 'blk-1') return { kind: 'block', feedback: [{ type: 'text', text: 'policy vetoed' }] }
    return next()
  })
  guard.apply(ctxBlk, { receiptCheck: 'off' })
  const blkTools = new Map([['bash', {
    name: 'bash',
    output: { render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(args) {
      blkRuns += 1
      await new Promise((r) => setTimeout(r, 20))
      return `ran:${args.command}`
    },
  }]])
  const blkPipe = new MiniPipeline(ctxBlk, blkTools)
  const aBlk = { id: 'audit-inflight-block' }
  const [b1, b2] = await Promise.all([
    blkPipe.run({ callId: 'blk-1', name: 'bash', arguments: { command: 'echo veto' }, agent: aBlk }),
    blkPipe.run({ callId: 'blk-2', name: 'bash', arguments: { command: 'echo veto' }, agent: aBlk }),
  ])
  check('in-flight waiter does not fold to success when leader is blocked by post-execute',
    blkRuns === 2 && b1.isError === true && b2.isError === false && !JSON.stringify(b2).includes('side-effect fold'))

  // Deprecated legacy keys trigger an explicit operator warn at boot.
  const ctxLegacy = makeEmitCtx()
  guard.apply(ctxLegacy, { v3Mode: 'shadow', autoNudge: true, receiptCheck: 'off' })
  check('removed legacy config keys emit a deprecation warning at boot',
    ctxLegacy.logs.some((line) => line.includes('deprecated config key(s) ignored') && line.includes('v3Mode') && line.includes('autoNudge')))

  // Watchdog indexes human retry messages (source.kind === 'retry').
  const gap = guard.detectSettlementGaps(
    [],
    [{ type: 'user/message', seq: 1, time: 1000, data: { message: { id: 'retry-1', source: { kind: 'retry' } } } }],
  )
  check('watchdog detects missing source.kind === "retry" human retry messages',
    gap !== undefined && gap.allItems.some((item) => item.id === 'retry-1'))
}
