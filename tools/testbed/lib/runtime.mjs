// runtime.mjs — 运行时支撑：通用小工具（log/fail/readJsonSafe）、统一 windowsHide 的子进程运行器（runCapture/runStreaming）与插件打包。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PLUGIN_DIR } from './constants.mjs';
// ---------------------------------------------------------------- 工具函数

function log(message) {
  process.stderr.write(`[testbed] ${message}\n`);
}

function fail(message, code = 1) {
  process.stderr.write(`[testbed] FAIL: ${message}\n`);
  process.exit(code);
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** npm pack 插件目录；返回 tgz 绝对路径与 package.json 元数据。 */
async function packPlugin(runRoot) {
  const pkg = readJsonSafe(path.join(PLUGIN_DIR, 'package.json'));
  if (!pkg) fail(`plugin package.json unreadable at ${PLUGIN_DIR}`);
  const dest = path.join(runRoot, 'pkg');
  fs.mkdirSync(dest, { recursive: true });
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  let code, stdout, stderr;
  if (fs.existsSync(npmCli)) {
    ({ code, stdout, stderr } = await runCapture(process.execPath, [npmCli, 'pack', PLUGIN_DIR, '--pack-destination', dest], { timeoutMs: 120000, label: 'npm pack plugin' }));
  } else {
    ({ code, stdout, stderr } = await runCapture('npm.cmd', ['pack', PLUGIN_DIR, '--pack-destination', dest], { timeoutMs: 120000, label: 'npm pack plugin', shell: true }));
  }
  if (code !== 0) fail(`npm pack failed: ${stderr.trim() || stdout.trim()}`);
  const name = stdout.trim().split(/\r?\n/).filter(Boolean).pop();
  const tgz = path.join(dest, name);
  if (!fs.existsSync(tgz)) fail(`npm pack reported ${name} but the file is missing`);
  return { tgz, meta: { name: pkg.name, version: pkg.version, packedAs: name } };
}

/** 每个子进程统一 windowsHide:true（桌面纪律）。 */
function runCapture(exe, args, { timeoutMs: timeout = 60000, label = exe, cwd, env, shell = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(exe, args, { cwd, env, shell, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      stderr += `\n[testbed] ${label} timed out after ${timeout}ms (killed)`;
    }, timeout);
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** 流式跑一条命令，stdout 逐行回调（供 NDJSON 事件流落盘）。 */
function runStreaming(exe, args, { timeoutMs: timeout = 180000, label = exe, cwd, env, onStdoutLine, onStderrChunk } = {}) {
  return new Promise((resolve) => {
    const child = spawn(exe, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdoutBuf = '';
    let stderrAll = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeout);
    child.stdout.on('data', (d) => {
      stdoutBuf += d;
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (onStdoutLine) onStdoutLine(line);
      }
    });
    child.stderr.on('data', (d) => {
      stderrAll += d;
      if (onStderrChunk) onStderrChunk(d);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stderr: `${stderrAll}\n${error.message}`, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (stdoutBuf.length > 0 && onStdoutLine) onStdoutLine(stdoutBuf);
      resolve({ code, stderr: stderrAll, timedOut });
    });
  });
}

export { log, fail, readJsonSafe, runCapture, runStreaming, packPlugin };
