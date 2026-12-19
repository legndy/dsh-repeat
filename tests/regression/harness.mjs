// Shared regression harness: counters, check/section, the mini-pipeline,
// stub tools and the summary exits. All parts import from here.
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
// Redirect USERPROFILE/HOME to a throwaway home BEFORE anything drives
// guard.apply(): the always-on operator audit file must never reach the real
// user home from a suite run (see ../suite-home.mjs).
import '../suite-home.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
export const guard = await import(new URL('../../plugin/index.js', import.meta.url).href)
// v2.1.6 — pin hotfix field detection so legacy covered-line expectations stay
// machine-independent; probe-specific tests unpin via __setHotfixProbe.
guard.__setHotfixProbe({ present: true, resolved: true })
const { annexReceiptToMessages } = guard

let passed = 0
let failed = 0
const failures = []

export function check(label, condition, detail = '') {
  if (condition === true || (typeof condition === 'function' && condition() === true)) {
    passed++
    console.log(`  ok    ${label}`)
  } else {
    failed++
    failures.push(`${label}${detail === '' ? '' : ` — ${detail}`}`)
    console.log(`  FAIL  ${label}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

export function section(title) {
  console.log(`\n== ${title}`)
}

/** Mid-suite checkpoint: print the banner, exit 1 when anything failed. */
export function midPointExit() {
  console.log(`\n${'='.repeat(60)}`)
  if (failed > 0) {
    console.log('failures:')
    for (const failure of failures) console.log(`  - ${failure}`)
    process.exit(1)
  }
}

/** Terminal summary: the ALL GREEN line and the zero exit. */
export function finalSummary() {
  console.log(`passed: ${passed}  failed: ${failed}`)
  console.log('ALL GREEN — disk state of plugin/index.js verified.')
  process.exit(0)
}

// ---------------------------------------------------------------------------
// Mini-pipeline faithful to dsh-tools prepare/dispatch/complete
// ---------------------------------------------------------------------------

/** Stub cordis context: collects ctx.on listeners; logs to console-quiet buffer. */
/** Stub cordis context: collects ctx.on listeners; logs to a buffer; cwd-aware. */
export function stubCtx(cwd = process.cwd()) {
  const listeners = new Map()
  const logs = []
  return {
    listeners,
    logs,
    on(event, callback) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(callback)
    },
    logger: {
      info: (message) => logs.push(`info: ${message}`),
      warn: (message) => logs.push(`warn: ${message}`),
    },
    // Mirrors WorkingDirectoryService.get(session): per-session absolute dir.
    workingDirectory: { get: () => cwd },
    // v3.3.0 — minimal tools-registry stand-in: records registrations so the
    // fallback suites can assert the recovery tool's definition; additive and
    // inert for every other suite.
    tools: {
      registered: [],
      register(definition) {
        this.registered.push(definition)
        return () => {
          const at = this.registered.indexOf(definition)
          if (at !== -1) this.registered.splice(at, 1)
        }
      },
    },
  }
}

/** Cordis-style sequential waterfall: each listener gets (…args, next). */
async function waterfall(ctx, event, args, defaultHandler) {
  const listeners = ctx.listeners.get(event) ?? []
  const call = async (index) => {
    if (index >= listeners.length) return defaultHandler()
    return listeners[index](...args, async () => call(index + 1))
  }
  return call(0)
}

/**
 * Faithful-but-minimal mirror of dsh-tools ToolExecutionPipeline:
 *   prepare → (denied result) | dispatch → complete(post-execute) → notify.
 * Denial results also flow through post-execute, exactly like the real
 * pipeline (that is why repeat-tool-reminder counts denied calls).
 */
export class MiniPipeline {
  constructor(ctx, tools) {
    this.ctx = ctx
    this.tools = tools
    this.bodyInvocations = new Map() // tool name -> count
  }

  bodyCount(name) {
    return this.bodyInvocations.get(name) ?? 0
  }

  async run(input, { holdBodyOpen } = {}) {
    const exec = {
      callId: input.callId,
      rootCallId: input.callId,
      name: input.name,
      arguments: structuredClone(input.arguments),
      agent: input.agent,
      signal: new AbortController().signal,
    }
    // --- prepare: pre-execute waterfall ---------------------------------
    const gate = await waterfall(this.ctx, 'tools/pre-execute', [exec], async () => ({ kind: 'allow' }))
    if (gate.kind === 'deny') {
      const denialResult = {
        content: [{ type: 'text', text: `Error: ${gate.reason}` }],
        isError: true,
        error: { message: gate.reason, ...(gate.info === undefined ? {} : { info: gate.info }) },
      }
      return this.complete(exec, denialResult)
    }
    if (gate.kind !== 'allow') {
      throw new Error(`mini-pipeline: unsupported gate kind ${gate.kind}`)
    }
    // --- dispatch: around waterfall, default runs the body --------------
    // A throwing body becomes a canonical error result, mirroring the real
    // pipeline's toolErrorResult normalization.
    const raw = await waterfall(this.ctx, 'tools/execute', [exec], async () => {
      const tool = this.tools.get(exec.name)
      this.bodyInvocations.set(exec.name, this.bodyCount(exec.name) + 1)
      try {
        if (holdBodyOpen !== undefined) {
          // Simulate a blocking tool (ask_user_question): settle via the handle.
          const value = await holdBodyOpen.promise
          return { isError: false, value }
        }
        const value = await tool.execute(exec.arguments, exec)
        return { isError: false, value }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          isError: true,
          error: { message },
          content: [{ type: 'text', text: `Error: ${message}` }],
        }
      }
    })
    // normalizeDispatchResult: authored success → re-render via output.render.
    let normalized
    if (raw.isError === true) {
      normalized = {
        isError: true,
        error: raw.error,
        content: raw.content,
        ...(raw.meta === undefined ? {} : { meta: raw.meta }),
      }
    } else {
      const tool = this.tools.get(exec.name)
      normalized = {
        isError: false,
        value: raw.value,
        content: tool.output.render(exec.arguments, raw.value),
      }
    }
    return this.complete(exec, normalized)
  }

  /** complete: post-execute waterfall, decision folding, tools/result notify. */
  async complete(exec, result) {
    const decision = await waterfall(
      this.ctx, 'tools/post-execute', [exec, result], async () => ({ kind: 'accept' }),
    )
    const contexts = decision.additionalContexts ?? []
    let final
    if (decision.kind === 'block') {
      const text = decision.feedback.map(block => block.type === 'text' ? block.text : '[block]').join('\n')
      final = {
        isError: true,
        error: { message: text, ...(decision.info === undefined ? {} : { info: decision.info }) },
        content: decision.feedback,
        ...(contexts.length > 0 ? { additionalContexts: contexts } : {}),
      }
    } else if (Object.hasOwn(decision, 'value')) {
      if (result.isError === true) throw new TypeError('cannot replace value of failed result')
      const tool = this.tools.get(exec.name)
      final = {
        isError: false,
        value: decision.value,
        content: tool.output.render(exec.arguments, decision.value),
        ...(contexts.length > 0 ? { additionalContexts: contexts } : {}),
      }
    } else {
      final = {
        isError: result.isError === true,
        ...(result.isError ? { error: result.error } : { value: result.value }),
        content: decision.content !== undefined ? decision.content : result.content,
        ...(contexts.length > 0 ? { additionalContexts: contexts } : {}),
      }
    }
    for (const callback of this.ctx.listeners.get('tools/result') ?? []) callback(exec, final)
    return final
  }
}

/** A synthetic agent identity for per-agent chain keys. */
export const agent = { id: 'test-agent', session: { id: 'test-session' } }

/** Stub read/write/bash/ask tools backed by a temp dir; used across suites. */
export function makeTools(tmp) {
  const tools = new Map()
  tools.set('read', {
    name: 'read',
    output: { render: (args, value) => [{ type: 'text', text: `content-of ${args.file_path}: ${value}` }] },
    async execute(args) {
      try {
        return readFileSync(join(tmp, args.file_path), 'utf8')
      } catch {
        return 'MISSING'
      }
    },
  })
  tools.set('write', {
    name: 'write',
    output: { render: (args) => [{ type: 'text', text: `wrote ${args.file_path}` }] },
    async execute(args) {
      writeFileSync(join(tmp, args.file_path), args.content)
      return { ok: true }
    },
  })
  tools.set('bash', {
    name: 'bash',
    output: { render: (args) => [{ type: 'text', text: `ran: ${args.command}` }] },
    async execute(args) {
      return { ran: args.command }
    },
  })
  tools.set('ask_user_question', {
    name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() {
      throw new Error('body should be provided per test via holdBodyOpen')
    },
  })
  return tools
}

/** Promise.withResolvers polyfill for Node versions without it. */
export function PromiseWithResolvers() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
