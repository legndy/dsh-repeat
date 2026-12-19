#!/usr/bin/env node
/**
 * tool-ledger-guard regression suite + native P0 pairing assertions.
 *
 * Delivery workspace: /wh-barn2/zhaohan.xue/data/dsh_repeat
 * Run: node tests/regression.mjs   (exit 0 = all green; non-zero = red)
 *
 * Red after a DSH upgrade means the fix was washed out or a native guarantee
 * regressed — follow FIX_RUNBOOK.md to re-apply / re-verify.
 *
 * Tiers:
 *   A — pure helper units (no harness);
 *   B — NATIVE dangling-pair repair (real @deepseek-ai/dsh-session import):
 *       P0 guarantee "every tool_use gets a tool_result (synthetic if lost)";
 *   C — plugin integration on a faithful mini-pipeline mirroring
 *       dsh-tools/src/pipeline.ts decision folding (prepare/dispatch/complete);
 *   D — fail-loud config validation.
 *
 * The suite imports the DISK state of plugin/index.js — it verifies what is
 * actually on disk, never what anyone remembers writing.
 *
 * This file is the orchestrator: it runs the suite parts from ./regression/
 * in order and owns the summary exits. Each part lives in its own module:
 *
 *   regression/harness.mjs          — counters, check/section, mini-pipeline, stub tools
 *   regression/fixtures.mjs         — message/session fixtures, clean-view tripwires
 *   regression/pure-helpers.mjs     — Tier A pure helper units
 *   regression/native-pairing.mjs   — Tier B native dangling-pair repair
 *   regression/pipeline-core.mjs    — Tier C integration C1-C11
 *   regression/card-replay.mjs      — P2-A card-answer replay + v1.3.0 label mapping
 *   regression/config-validation.mjs— Tier D fail-loud validation
 *   regression/receipt-fold.mjs     — v2.0.0 Feature A fold/receipt pure checks
 *   regression/read-window-replay.mjs — v2.0.0 Feature B window replay C24-C30
 *   regression/clean-view-watchdog.mjs — v2.0.0 Feature A integration C31
 *   regression/integration-v210.mjs — v2.1.0/v3.1.0 era integration C32-C37
 *   regression/hotfix-v216.mjs      — v2.1.6 hotfix probe + receipt lines
 */

// Part order matches the historical single-file execution order; each await
// import fully evaluates before the next starts.
await import('./regression/harness.mjs')
await import('./regression/pure-helpers.mjs')
await import('./regression/native-pairing.mjs')
await import('./regression/pipeline-core.mjs')
await import('./regression/card-replay.mjs')
await import('./regression/config-validation.mjs')
await import('./regression/receipt-fold.mjs')
await import('./regression/read-window-replay.mjs')
await import('./regression/clean-view-watchdog.mjs')
await import('./regression/integration-v210.mjs')

// Mid-suite checkpoint: anything failed so far exits 1 before the hotfix
// probes run (the v2.1.6 block flips the probe pin, so it stays last).
const { midPointExit } = await import('./regression/harness.mjs')
midPointExit()

await import('./regression/hotfix-v216.mjs')

const { finalSummary } = await import('./regression/harness.mjs')
finalSummary()
