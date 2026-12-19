// arm.mjs — 单臂执行：隔离现场装配（假模型/假网关/profile/插件安装与断言）+ headless 回合 + 采集分析，含 --session-id 真实恢复 leg。
import fs from 'node:fs';
import path from 'node:path';
import { log, runCapture, runStreaming, readJsonSafe } from './runtime.mjs';
import { parseJsonLine, captureSessionLog, captureOptional } from './capture.mjs';
import { analyzeSessionLegality, settledCallIdsOf, visibleToolResultsIn, countRecoveryCalls, countGuardFallbackLines, analyzeRequests, analyzeArm } from './analysis.mjs';
import { startFakeModel, stopFakeModel, startFakeGateway, stopFakeGateway } from './fakes.mjs';
import { writeProfile } from './profile.mjs';
// ---------------------------------------------------------------- 一臂执行

async function runArm(arm, scenarioCfg, { runRoot, scenario, pluginTgz, dshDir, dshVersion, timeoutMs: timeout, fixtureText, taskText }) {
  const armDir = path.join(runRoot, `arm-${arm}`);
  const dshHome = path.join(armDir, 'dsh-home');
  const profileDir = path.join(dshHome, 'profiles', 'testbed');
  const workspace = path.join(armDir, 'workspace');
  const homeDir = path.join(armDir, 'home');
  const outDir = path.join(armDir, 'out');
  const storeDir = path.join(armDir, 'pnpm-store');
  for (const dir of [dshHome, profileDir, workspace, homeDir, outDir, storeDir]) fs.mkdirSync(dir, { recursive: true });

  const fixturePath = path.join(workspace, 'fixture.txt');
  fs.writeFileSync(fixturePath, fixtureText);

  // 隔离 env：DSH_HOME 换 home；USERPROFILE/HOME 重定向让 os.homedir()（含
  // 插件 stream 日志 ~/.dsh/logs/...）落进臂内。pnpm store 由 dsh 的包操作
  // 自带沙箱管理（实测落在 OS 临时目录下），不在真实用户 profile 内。
  const isolatedEnv = {
    ...process.env,
    DSH_HOME: dshHome,
    DSH_AGENTS_HOME: path.join(homeDir, '.agents'),
    USERPROFILE: homeDir,
    HOME: homeDir,
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
  };
  if (arm === 'disabled' || arm === 'prefix-disabled') isolatedEnv.TLG_DISABLE = '1';
  if (arm === 'prefix') {
    // 阳性对照臂：安装的旧版插件没有 TLG_DISABLE 之外的差异。
    delete isolatedEnv.TLG_DISABLE;
  }

  const result = {
    arm,
    dirs: { armDir, dshHome, profileDir, workspace, isolatedHome: homeDir, outDir, modelDir: path.join(outDir, 'model') },
    fixture: fixturePath,
    fakeModel: null,
    install: null,
    profilePatch: null,
    headless: { exitCode: null, completed: false, sessionId: null, finalReason: null, answer: null },
    sessionLog: null,
    streamLog: null,
    finalRequest: null,
    analysis: null,
  };

  try {
    // ---- 假模型 ----------------------------------------------------------
    const model = await startFakeModel({ outDir: path.join(outDir, 'model'), fixturePath, timeoutMs: 15000, extraArgs: scenarioCfg.modelArgs ?? [] });
    result.fakeModel = { pid: model.pid, port: model.port, url: model.url, log: model.logPath };
    // ---- 假网关（故障场景才有；healthy 直连假模型保持原口径） -------------
    let gateway = null;
    if (scenarioCfg.gateway) {
      gateway = await startFakeGateway({
        outDir: path.join(outDir, 'gateway'),
        upstreamUrl: model.url,
        fault: scenarioCfg.gateway.fault,
        faultSeq: scenarioCfg.gateway.faultSeq,
        duplicateTimes: scenarioCfg.gateway.duplicateTimes,
        truncateChars: scenarioCfg.gateway.truncateChars,
        timeoutMs: 15000,
      });
      result.dirs.gatewayDir = gateway.outDir;
      result.gateway = { pid: gateway.pid, port: gateway.port, url: gateway.url, fault: scenarioCfg.gateway.fault ?? null, faultSeq: scenarioCfg.gateway.faultSeq ?? null, dir: gateway.outDir, log: gateway.logPath };
      log(`arm ${arm}: fake-gateway ${scenarioCfg.gateway.faultSeq ? `fault-seq=${scenarioCfg.gateway.faultSeq.join('→')}` : `fault=${scenarioCfg.gateway.fault}`} at ${gateway.url} → ${model.url}`);
    }
    try {
      // ---- 隔离 profile --------------------------------------------------
      writeProfile(profileDir, { port: (gateway ?? model).port });
      result.profilePatch = path.join(profileDir, 'cordis.patch.yml');

      // ---- 插件安装（真实安装路径：dsh plugin add <打包产物>） ------------
      // CLI `dsh plugin add` 只做包操作（依赖写入 profile package.json）；
      // 服务侧 installBundle 在包操作后还会做 selectBundle(enable)——把
      // bundle 名追加进 dsh.profile.bundles（插入 bundles 列表末尾）。这里
      // 按同样的规则补上这一步；插件的挂载行不改 profile patch——它与
      // 其他 bundle 一样由自带 cordis.patch.yml 层在启动时装载。
      const install = await runCapture(process.execPath, [path.join(dshDir, 'lib', 'bin.js'), 'plugin', '--profile', 'testbed', 'add', pluginTgz], {
        timeoutMs: Math.max(timeout, 120000),
        label: 'dsh plugin add',
        cwd: armDir,
        env: isolatedEnv,
      });
      fs.writeFileSync(path.join(outDir, 'install.log'), `$ node ${dshDir}\\lib\\bin.js plugin --profile testbed add ${pluginTgz}\nexit=${install.code}\n--- stdout ---\n${install.stdout}\n--- stderr ---\n${install.stderr}\n`);
      result.install = { exitCode: install.code, log: path.join(outDir, 'install.log') };
      if (install.code !== 0) {
        result.install.error = (install.stderr || install.stdout).trim().slice(0, 2000);
        return result;
      }
      // 断言包操作真的进了 profile（依赖 + 装好的 bundle 自带挂载层）。
      const profilePkgPath = path.join(profileDir, 'package.json');
      const profilePkg = readJsonSafe(profilePkgPath);
      const installedDir = path.join(profileDir, 'node_modules', '@local', 'tool-ledger-guard');
      const installedPkg = readJsonSafe(path.join(installedDir, 'package.json'));
      const bundleLayerFile = path.join(installedDir, 'cordis.patch.yml');
      result.install.wroteDependency = Boolean(profilePkg?.dependencies?.['@local/tool-ledger-guard']);
      result.install.bundleLayerPackaged = fs.existsSync(bundleLayerFile) && Boolean(installedPkg?.dsh?.bundle?.patch);
      result.install.bundleLayerHasInsertRow = fs.existsSync(bundleLayerFile)
        && fs.readFileSync(bundleLayerFile, 'utf8').includes('tool-ledger-guard');
      result.install.installedVersion = installedPkg?.version ?? null;
      if (!result.install.wroteDependency || !result.install.bundleLayerPackaged || !result.install.bundleLayerHasInsertRow) {
        result.install.error = 'install exited 0 but profile artifacts are incomplete';
        return result;
      }
      // selectBundle(enable)：bundle 名追加到 bundles 列表末尾（服务同规则）。
      if (!Array.isArray(profilePkg.dsh.profile.bundles)) profilePkg.dsh.profile.bundles = [];
      if (!profilePkg.dsh.profile.bundles.includes('@local/tool-ledger-guard')) {
        profilePkg.dsh.profile.bundles.push('@local/tool-ledger-guard');
        fs.writeFileSync(profilePkgPath, `${JSON.stringify(profilePkg, null, 2)}\n`);
      }
      result.install.bundleListed = profilePkg.dsh.profile.bundles.includes('@local/tool-ledger-guard');

      // ---- headless 健康回合 ---------------------------------------------
      const eventsFile = fs.openSync(path.join(outDir, 'headless-events.jsonl'), 'w');
      const stderrFile = fs.openSync(path.join(outDir, 'headless-stderr.log'), 'w');
      const cmd = [path.join(dshDir, 'lib', 'bin.js'), '--profile', 'testbed', '--json', taskText];
      fs.writeFileSync(path.join(outDir, 'headless-cmd.txt'), `cwd=${workspace}\n$ node ${cmd.join(' ')}\nTLG_DISABLE=${isolatedEnv.TLG_DISABLE ?? '(unset)'}\nscenario=${scenario} gatewayFault=${scenarioCfg.gateway?.fault ?? '(none)'}\n`);
      const headless = await runStreaming(process.execPath, cmd, {
        timeoutMs: scenarioCfg.timeoutMs ?? timeout,
        label: 'dsh headless',
        cwd: workspace,
        env: isolatedEnv,
        onStdoutLine: (line) => {
          fs.writeSync(eventsFile, `${line}\n`);
          const event = parseJsonLine(line);
          if (event?.type === 'session') result.headless.sessionId = event.sessionId ?? event.session?.id ?? result.headless.sessionId;
          if (event?.type === 'final') {
            result.headless.finalReason = event.reason?.kind ?? null;
            result.headless.answer = typeof event.text === 'string' ? event.text : event.answer ?? null;
            const sid = event.sessionId ?? event.sessionId?.id ?? null;
            if (sid) result.headless.sessionId = result.headless.sessionId ?? sid;
          }
        },
        onStderrChunk: (d) => fs.writeSync(stderrFile, d),
      });
      fs.closeSync(eventsFile);
      fs.closeSync(stderrFile);
      result.headless.exitCode = headless.code;
      result.headless.timedOut = headless.timedOut;
      result.headless.completed = headless.code === 0 && result.headless.finalReason === 'completed';

      // ---- 采集：会话记录 / 插件观测日志 / guard 操作者日志 ----------------
      result.sessionLog = captureSessionLog(dshHome, result.headless.sessionId, outDir);
      result.streamLog = captureOptional(
        path.join(homeDir, '.dsh', 'logs', 'tool-ledger-guard-stream.log'),
        path.join(outDir, 'tool-ledger-guard-stream.log'),
      );
      result.guardLog = captureOptional(
        path.join(homeDir, '.dsh', 'logs', 'tool-ledger-guard.log'),
        path.join(outDir, 'tool-ledger-guard.log'),
      );
      result.sessionLegal = analyzeSessionLegality(result.sessionLog?.copied);

      // ---- 会话恢复 leg：--session-id 真实重启/恢复 ------------------------
      // spec「会话恢复与分叉」：已有会话（含合成调用的会话）必须能被真实 DSH
      // 重新装载并继续。恢复请求必须携带先前的工具结果、不产生新的恢复调用、
      // guard 操作者日志无新增 fallback 行。仅在 completed 会话的 enabled 臂跑。
      if (scenarioCfg.resumeLeg && arm === 'enabled' && result.headless.sessionId && result.headless.completed) {
        result.resume = await runResumeLeg({
          dshDir,
          dshHome,
          profile: 'testbed',
          workspace,
          env: isolatedEnv,
          outDir,
          modelDir: path.join(outDir, 'model'),
          sessionId: result.headless.sessionId,
          sessionFileBefore: result.sessionLog?.copied ?? null,
          guardLogSource: result.guardLog?.source ?? null,
          timeoutMs: scenarioCfg.timeoutMs ?? timeout,
          scenario: scenario,
        });
        // 恢复后重采会话（日志已追加一段）与 guard 日志，三路径校验覆盖合并日志。
        result.sessionLog = captureSessionLog(dshHome, result.headless.sessionId, outDir);
        result.guardLog = captureOptional(
          path.join(homeDir, '.dsh', 'logs', 'tool-ledger-guard.log'),
          path.join(outDir, 'tool-ledger-guard.log'),
        );
        result.sessionLegal = analyzeSessionLegality(result.sessionLog?.copied);
      }

      // ---- 分析 ------------------------------------------------------------
      result.finalRequest = analyzeRequests(path.join(outDir, 'model'));
      result.analysis = analyzeArm(result, fixturePath);
    } finally {
      if (gateway) await stopFakeGateway(gateway);
      await stopFakeModel(model);
    }
  } catch (error) {
    result.error = String(error?.stack ?? error);
  }
  return result;
}

// ---------------------------------------------------------------- 会话恢复 leg

const RESUME_TASK = 'Resume smoke task: do not call any tool; close this turn per the completion protocol.';

/**
 * 真实恢复 leg：同一隔离 home/profile 里以 `--session-id` 重新装载既有会话
 * （真实 DSH 的会话重启+恢复入口）并完成一个轻任务。断言面：
 *   completed        — 重新装载成功且回合正常收口；
 *   priorResults     — 恢复请求仍携带先前已结算的工具结果（重启不丢结果）；
 *   newRecoveryCalls — 恢复段零新增恢复调用（无重复注入）；
 *   guardFallbackDelta — guard 操作者日志零新增 fallback 行。
 */
async function runResumeLeg({ dshDir, dshHome, profile, workspace, env, outDir, modelDir, sessionId, sessionFileBefore, guardLogSource, timeoutMs, scenario }) {
  const resume = {
    task: RESUME_TASK,
    exitCode: null,
    completed: false,
    finalReason: null,
    answerChars: 0,
    priorResults: [],
    newRecoveryCalls: null,
    guardFallbackDelta: null,
    requestFile: null,
    timedOut: false,
  };
  const guardBefore = countGuardFallbackLines(guardLogSource);
  const recoveryBefore = countRecoveryCalls(sessionFileBefore);
  const settledBefore = settledCallIdsOf(sessionFileBefore);
  const eventsFile = fs.openSync(path.join(outDir, 'resume-events.jsonl'), 'w');
  const stderrFile = fs.openSync(path.join(outDir, 'resume-stderr.log'), 'w');
  const cmd = [path.join(dshDir, 'lib', 'bin.js'), '--profile', profile, '--json', '--session-id', sessionId, RESUME_TASK];
  fs.writeFileSync(path.join(outDir, 'resume-cmd.txt'), `cwd=${workspace}\n$ node ${cmd.join(' ')}\nscenario=${scenario}\n`);
  const headless = await runStreaming(process.execPath, cmd, {
    timeoutMs,
    label: 'dsh headless resume',
    cwd: workspace,
    env,
    onStdoutLine: (line) => {
      fs.writeSync(eventsFile, `${line}\n`);
      const event = parseJsonLine(line);
      if (event?.type === 'final') {
        resume.finalReason = event.reason?.kind ?? null;
        resume.answerChars = typeof event.text === 'string' ? event.text.length : 0;
      }
    },
    onStderrChunk: (d) => fs.writeSync(stderrFile, d),
  });
  fs.closeSync(eventsFile);
  fs.closeSync(stderrFile);
  resume.exitCode = headless.code;
  resume.timedOut = headless.timedOut;
  resume.completed = headless.code === 0 && resume.finalReason === 'completed';
  const modelAfter = analyzeRequests(modelDir);
  resume.requestFile = modelAfter.final?.file ?? null;
  resume.priorResults = visibleToolResultsIn(modelAfter.final?.body, settledBefore);
  const sessionAfter = captureSessionLog(dshHome, sessionId, outDir);
  resume.newRecoveryCalls = countRecoveryCalls(sessionAfter?.copied) - recoveryBefore;
  resume.guardFallbackDelta = countGuardFallbackLines(guardLogSource) - guardBefore;
  return resume;
}

export { runArm };
