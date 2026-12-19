#!/usr/bin/env node
/**
 * run.mjs — 本地真 DSH 测试台单入口（CLI 编排层）。
 *
 * 用真实 DSH（版本钉死 0.3.0-rc.3，不符即明确失败）headless 跑一个健康工具
 * 回合：模型与网关替换为本仓的本地 OpenAI 兼容假模型（fake-model.mjs，固定
 * seed、零抖动），每次运行使用完全隔离的 DSH home、profile、用户目录与工作
 * 目录；插件从 `npm pack` 打包产物经 `dsh plugin add` 安装（真实安装路径，
 * 不挂源码目录）。
 *
 * A/B 两臂其余配置逐字节一致，唯一差异：
 *   enabled  — 插件安装并启用；
 *   disabled — 同一安装，仅 env TLG_DISABLE=1（插件自带 v2.3.0 A/B 总开关，
 *              apply() 变 no-op）。
 * 可选第三臂 prefix（--arms enabled,disabled,prefix）：安装指定 git 修订打包
 * 的插件 tgz（--plugin-tgz），用于把已知会误报的旧版当作检测器的阳性对照。
 *
 * 采集：DSH 发出的每个模型请求（假模型落盘）、最终模型可见请求、headless
 * NDJSON 事件流与 stderr、DSH 会话记录 JSONL、插件观测日志、进程退出码。
 * 汇总为结构化观察结果；--json 时打印到 stdout（人类日志走 stderr）。
 *
 * 隔离核查：对真实用户 home 的高危落点（真实 profile 文件、插件 stream 日志）
 * 在运行前后各记一次 exists/size/mtimeMs 快照并比对，任何变化即报告为
 * isolation breach。
 *
 * 实现：场景注册表与三面证据断言（lib/scenarios.mjs）、单臂执行与恢复 leg
 * （lib/arm.mjs）、假模型/假网关（lib/fakes.mjs）、隔离核查（lib/isolation.mjs）、
 * 采集与分析（lib/capture.mjs、lib/analysis.mjs）、证据与断言求值（lib/evidence.mjs）、
 * 运行时支撑（lib/runtime.mjs）、共享常量（lib/constants.mjs）；本文件只保留
 * CLI 参数解析、编排（main）与退出码口径。
 *
 * 用法：node tools/testbed/run.mjs --scenario <名字> [--json]
 *       [--out <dir>] [--arms enabled,disabled] [--plugin-tgz <path>]
 *       [--dsh <installDir>] [--timeout-ms N]
 * 场景列表与剧本说明见 tools/testbed/README.md；duplicate-tool-call（网关复
 * 制同一工具调用）与 failure-sequence（--fault-seq 按请求序数编排多种故障、
 * 最终正常收尾）走同一个单入口。退出码口径（与实现一致）：
 *   2 = 参数/基础设施错误（未知场景或臂、空臂列表或 --arms 缺值、--plugin-tgz 路径不存在、DSH 目录
 *       缺失、版本门禁不过（含 --version 本身失败）、任一臂插件安装未完成
 *       ——healthy 与故障场景同一口径；原因见 stderr 的 FAIL 行）；
 *   1 = 断言或基线不符（healthy 回合未完成或静默断言漂移、故障场景断言偏离
 *       实测基线），以及测试台自身失败（npm pack、未捕获异常——FAIL 行给
 *       出原因；同属「非通过」，不与参数/基础设施门禁混淆）；
 *   0 = 通过：
 *       healthy = 版本钉死通过、两臂安装与回合完成（completed）、产物齐全，
 *       且健康回合静默断言全部成立（两臂零恢复调用、零 fallback 信号、模型
 *       可见面真实收到 read 结果）；A/B 观察差异是数据，不影响退出码，但静
 *       默断言漂移即非零退出（healthy 不再只是「测试台自身运行成功」）；
 *       故障场景 = 基础设施完整且全部三证据断言与实测基线一致（断言失败 =
 *       行为相对基线漂移的信号，非零退出）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PLUGIN_DIR, DSH_VERSION_PIN, DEFAULT_DSH_DIR, TASK_TEXT, FIXTURE_TEXT, ARMS, REPO_ROOT } from './lib/constants.mjs';
import { SCENARIOS } from './lib/scenarios.mjs';
import { log, fail, runCapture, packPlugin, readJsonSafe } from './lib/runtime.mjs';
import { snapshotRealHome, diffSnapshots } from './lib/isolation.mjs';
import { runArm } from './lib/arm.mjs';
import { buildEvidence, evaluateAssertions } from './lib/evidence.mjs';

// ---------------------------------------------------------------- 参数与基础

const argv = process.argv.slice(2);
function flag(name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
function hasFlag(name) {
  return argv.includes(name);
}

const scenario = flag('--scenario', '');
const scenarioCfg = SCENARIOS[scenario];
if (!scenarioCfg) {
  console.error(`run.mjs: --scenario must be one of ${Object.keys(SCENARIOS).join(', ')} (got ${JSON.stringify(scenario)}); see tools/testbed/README.md`);
  process.exit(2);
}
const asJson = hasFlag('--json');
// --arms 只对 healthy 有意义（A/B 对照）；故障场景固定单臂 enabled。
const armsProvided = hasFlag('--arms');
if (armsProvided) {
  const at = argv.indexOf('--arms');
  const value = argv[at + 1];
  if (value === undefined || value.startsWith('--')) {
    console.error('run.mjs: --arms requires a comma-separated value (enabled,disabled[,prefix])');
    process.exit(2);
  }
}
const arms = scenario === 'healthy' || armsProvided
  ? (flag('--arms', ARMS.join(',')) ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  : scenarioCfg.arms;
if (arms.length === 0) {
  console.error('run.mjs: --arms must name at least one arm');
  process.exit(2);
}
for (const arm of arms) {
  if (!ARMS.includes(arm) && arm !== 'prefix') {
    console.error(`run.mjs: unknown arm ${JSON.stringify(arm)}; known: ${ARMS.join(',')},prefix`);
    process.exit(2);
  }
}
if (scenario !== 'healthy' && JSON.stringify(arms) !== JSON.stringify(scenarioCfg.arms)) {
  console.error(`run.mjs: scenario ${scenario} runs arms ${scenarioCfg.arms.join(',')} only`);
  process.exit(2);
}
const dshDir = path.resolve(flag('--dsh', process.env.DSH_TESTBED_DSH ?? DEFAULT_DSH_DIR));
const timeoutMs = Number.parseInt(flag('--timeout-ms', '180000'), 10);
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const runRoot = path.resolve(flag('--out', path.join(REPO_ROOT, '.tmp', 'testbed', `${stamp}-${scenario}`)));

const dshBin = path.join(dshDir, 'lib', 'bin.js');
if (!fs.existsSync(dshBin)) {
  fail(`dsh install not found: ${dshBin} (pass --dsh <dir>)`, 2);
}

async function main() {
  const t0 = Date.now();
  fs.mkdirSync(runRoot, { recursive: true });
  log(`run root: ${runRoot}`);

  // ---- 1. 版本门禁：真实 DSH，钉死版本，不符即明确失败 -------------------
  const versionOut = await runCapture(process.execPath, [dshBin, '--version'], { timeoutMs: 30000, label: 'dsh --version' });
  const dshVersion = versionOut.stdout.trim();
  if (versionOut.code !== 0) fail(`dsh --version exited ${versionOut.code}: ${versionOut.stderr.trim() || versionOut.stdout.trim()}`, 2);
  if (dshVersion !== DSH_VERSION_PIN) {
    fail(`dsh version mismatch: need ${DSH_VERSION_PIN}, found ${dshVersion} at ${dshDir} — refusing to run (spec pins the runtime)`, 2);
  }
  log(`dsh ${dshVersion} at ${dshDir}`);

  // ---- 2. 打包插件（真实安装路径的输入） ---------------------------------
  const pluginTgzProvided = hasFlag('--plugin-tgz');
  let pluginTgz = flag('--plugin-tgz', null);
  let pluginMeta = null;
  if (pluginTgz) {
    pluginTgz = path.resolve(pluginTgz);
    if (!fs.existsSync(pluginTgz)) fail(`--plugin-tgz not found: ${pluginTgz}`, 2);
    pluginMeta = readJsonSafe(path.join(PLUGIN_DIR, 'package.json')) ?? { note: 'tgz built elsewhere; repo package.json shown for reference' };
  } else {
    const packed = await packPlugin(runRoot);
    pluginTgz = packed.tgz;
    pluginMeta = packed.meta;
  }
  log(`plugin artifact: ${pluginTgz}`);

  // ---- 3. 真实 home 快照（运行前） ---------------------------------------
  const realHome = path.join(os.homedir(), '.dsh');
  const before = snapshotRealHome(realHome);

  // ---- 4. A/B 两臂 ---------------------------------------------------------
  const results = {};
  const durations = {};
  for (const arm of arms) {
    const tArm = Date.now();
    results[arm] = await runArm(arm, scenarioCfg, {
      runRoot,
      scenario,
      pluginTgz,
      dshDir,
      dshVersion,
      timeoutMs,
      fixtureText: FIXTURE_TEXT,
      taskText: TASK_TEXT,
    });
    durations[arm] = { wallMs: Date.now() - tArm };
    const ev = buildEvidence(results[arm]);
    results[arm].assertions = evaluateAssertions(scenarioCfg, ev);
    results[arm].gatewayStats = ev.gateway
      ? { fault: scenarioCfg.gateway?.fault ?? null, faultSeq: scenarioCfg.gateway?.faultSeq ?? null, dir: ev.gateway.dir, agentAttempts: ev.gateway.agentAttempts, appliedRequestIds: ev.gateway.index.filter((e) => e.applied).map((e) => e.n) }
      : null;
    results[arm].sessionFacts = ev.session;
    results[arm].streamClasses = ev.operator.streamLog.classes;
    log(`arm ${arm}: wall ${durations[arm].wallMs}ms, headless exit ${results[arm].headless.exitCode}${results[arm].assertions ? `, assertions ${results[arm].assertions.filter((a) => a.pass).length}/${results[arm].assertions.length} pass` : ''}`);
  }

  // ---- 5. 隔离核查（运行后） ---------------------------------------------
  const after = snapshotRealHome(realHome);
  const breaches = diffSnapshots(before, after);

  // summary.plugin 的版本口径：installedVersion 从各臂安装后的 profile
  // node_modules 回读（实际安装产物）；--plugin-tgz 模式下仓库 package.json
  // 只是参考值，移入 repoReference 并注明，避免被误读为装了当前版。
  const installedVersions = [...new Set(arms.map((a) => results[a]?.install?.installedVersion).filter(Boolean))];
  const pluginSection = {
    tgz: pluginTgz,
    installedVersion: installedVersions.length <= 1 ? (installedVersions[0] ?? null) : installedVersions,
    versionSource: 'read back from each arm profile node_modules/@local/tool-ledger-guard/package.json after `dsh plugin add`',
  };
  if (pluginTgzProvided) {
    pluginSection.repoReference = pluginMeta;
    pluginSection.repoReferenceNote = 'tgz built elsewhere — repo plugin/package.json shown for reference only, not what was installed';
  } else {
    Object.assign(pluginSection, pluginMeta);
  }

  const summary = {
    scenario,
    scenarioMeta: {
      description: scenarioCfg.description,
      trigger: scenarioCfg.trigger ?? null,
      dshVisibility: scenarioCfg.dshVisibility ?? null,
      boundary: scenarioCfg.boundary ?? null,
      gatewayFault: scenarioCfg.gateway?.fault ?? null,
      gatewayFaultSeq: scenarioCfg.gateway?.faultSeq ?? null,
      modelArgs: scenarioCfg.modelArgs ?? [],
      arms,
    },
    dsh: { dir: dshDir, version: dshVersion, bin: dshBin },
    plugin: pluginSection,
    arms: results,
    isolation: {
      realDshHome: realHome,
      probeCount: Object.keys(after).length,
      breaches,
      verdict: breaches.length === 0 ? 'clean' : 'BREACHED',
    },
    durations: { ...durations, totalMs: Date.now() - t0 },
    runRoot,
  };
  fs.writeFileSync(path.join(runRoot, 'summary.json'), JSON.stringify(summary, null, 2));

  const failedAssertions = arms.flatMap((arm) => (results[arm].assertions ?? []).filter((a) => !a.pass).map((a) => ({ arm, id: a.id, scope: a.scope, observed: a.observed })));
  // 退出码门禁：任一臂安装/基础设施未完成 = 2（healthy 与故障场景同一口径，
  // 见头部注释）；回合未完成或断言/基线不符 = 1。
  if (scenario === 'healthy') {
    const infraBroken = arms.filter((arm) => results[arm].install?.exitCode !== 0 || results[arm].install?.error);
    if (infraBroken.length > 0) fail(`scenario healthy: arm infrastructure incomplete: ${infraBroken.join(', ')} (see install.log under ${runRoot})`, 2);
    const allCompleted = arms.every((arm) => results[arm].headless.completed === true);
    if (!allCompleted) fail(`not all arms completed their healthy round: ${arms.map((a) => `${a}=${results[a].headless.completed}`).join(' ')}`, 1);
    // 健康回合的静默断言（零恢复调用、零 fallback 信号）是插件行为要求：
    // 违反即基线漂移，healthy 不再只是「测试台自身运行成功」。
    const failedQuiet = arms.flatMap((arm) => (results[arm].assertions ?? []).filter((a) => !a.pass).map((a) => `${arm}/${a.id}`));
    if (failedQuiet.length > 0) fail(`scenario healthy: quiet-round assertions diverge (fallback triggered in a healthy round?): ${failedQuiet.join(', ')}`, 1);
  } else {
    const infraBroken = arms.filter((arm) => results[arm].install?.exitCode !== 0 || results[arm].install?.error);
    if (infraBroken.length > 0) fail(`scenario ${scenario}: arm infrastructure incomplete: ${infraBroken.join(', ')} (see install.log under ${runRoot})`, 2);
    if (failedAssertions.length > 0) fail(`scenario ${scenario}: ${failedAssertions.length} assertion(s) diverge from the recorded baseline: ${failedAssertions.map((a) => `${a.arm}/${a.id}`).join(', ')}`, 1);
  }

  if (asJson) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  else {
    for (const arm of arms) {
      const r = results[arm];
      process.stderr.write(`\n=== arm ${arm} ===\n`);
      process.stderr.write(`headless exit=${r.headless.exitCode} completed=${r.headless.completed} session=${r.headless.sessionId}\n`);
      process.stderr.write(`final request: ${r.finalRequest?.final?.file ?? '(none)'}\n`);
      process.stderr.write(`watchdog receipt injection: ${r.analysis.receiptInFinalRequest} — ${r.analysis.falseAlarmVerdict}\n`);
      process.stderr.write(`receipt-named items visibility: ${JSON.stringify(r.analysis.receiptItems)}\n`);
      process.stderr.write(`plugin injections in final request: ${JSON.stringify(r.analysis.pluginInjectionsFinal.map((h) => h.markers))}\n`);
      process.stderr.write(`session proof: ${JSON.stringify(r.analysis.sessionProof)}\n`);
      for (const a of r.assertions ?? []) {
        process.stderr.write(`assertion [${a.scope}] ${a.id}: ${a.pass ? 'PASS' : 'FAIL'} — ${a.expect}\n`);
        if (!a.pass) process.stderr.write(`  observed: ${JSON.stringify(a.observed)}\n`);
      }
    }
    process.stderr.write(`\nisolation: ${summary.isolation.verdict} (${summary.isolation.probeCount} probes) — details in ${path.join(runRoot, 'summary.json')}\n`);
  }
}

main().catch((error) => {
  fail(String(error?.stack ?? error));
});
