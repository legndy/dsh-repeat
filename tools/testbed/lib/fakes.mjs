// fakes.mjs — 假模型与假网关生命周期：windowsHide 起停、listen 握手、日志接管。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseJsonLine } from './capture.mjs';
import { TESTBED_DIR } from './constants.mjs';
// ---------------------------------------------------------------- 假模型管理

async function startFakeModel({ outDir, fixturePath, timeoutMs, extraArgs }) {
  fs.mkdirSync(outDir, { recursive: true });
  const logPath = path.join(outDir, 'fake-model.log');
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  const child = spawn(process.execPath, [path.join(TESTBED_DIR, 'fake-model.mjs'), '--port', '0', '--out', outDir, '--fixture', fixturePath, ...(extraArgs ?? [])], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(logStream, { end: false });
  child.stderr.pipe(logStream, { end: false });
  const startedAt = Date.now();
  const info = await new Promise((resolve, reject) => {
    const onData = (d) => {
      for (const line of d.toString().split(/\r?\n/)) {
        const event = parseJsonLine(line);
        if (event?.event === 'listen') {
          cleanup();
          resolve(event);
          return;
        }
      }
    };
    const onExit = (code) => {
      cleanup();
      reject(new Error(`fake-model exited early (code=${code}); log: ${logPath}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.stderr.off('data', onData);
      child.off('close', onExit);
    };
    const timer = setTimeout(() => {
      cleanup();
      child.kill();
      reject(new Error(`fake-model did not report listen within ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('close', onExit);
    child.on('error', (error) => {
      cleanup();
      reject(error);
    });
    if (Date.now() - startedAt > timeoutMs) {
      cleanup();
      reject(new Error('fake-model start timeout'));
    }
  });
  return { child, pid: child.pid, port: info.port, url: info.url, logPath };
}

async function stopFakeModel(model) {
  if (!model?.child) return;
  const child = model.child;
  await new Promise((resolve) => {
    child.once('close', resolve);
    child.kill();
    setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      resolve();
    }, 3000);
  });
}

/** 假网关启动：listen 握手与假模型同构（windowsHide、回环随机口）。 */
async function startFakeGateway({ outDir, upstreamUrl, fault, faultSeq, duplicateTimes, truncateChars, timeoutMs }) {
  fs.mkdirSync(outDir, { recursive: true });
  const logPath = path.join(outDir, 'fake-gateway.log');
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  const args = Array.isArray(faultSeq) && faultSeq.length > 0
    ? [path.join(TESTBED_DIR, 'fake-gateway.mjs'), '--port', '0', '--out', outDir, '--upstream', upstreamUrl, '--fault-seq', faultSeq.join(',')]
    : [path.join(TESTBED_DIR, 'fake-gateway.mjs'), '--port', '0', '--out', outDir, '--upstream', upstreamUrl, '--fault', fault];
  if (Number.isFinite(truncateChars)) args.push('--truncate-chars', String(truncateChars));
  if (Number.isInteger(duplicateTimes) && duplicateTimes >= 2) args.push('--duplicate-times', String(duplicateTimes));
  const child = spawn(process.execPath, args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(logStream, { end: false });
  child.stderr.pipe(logStream, { end: false });
  const info = await new Promise((resolve, reject) => {
    const onData = (d) => {
      for (const line of d.toString().split(/\r?\n/)) {
        const event = parseJsonLine(line);
        if (event?.event === 'listen') {
          cleanup();
          resolve(event);
          return;
        }
      }
    };
    const onExit = (code) => {
      cleanup();
      reject(new Error(`fake-gateway exited early (code=${code}); log: ${logPath}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.stderr.off('data', onData);
      child.off('close', onExit);
    };
    const timer = setTimeout(() => {
      cleanup();
      child.kill();
      reject(new Error(`fake-gateway did not report listen within ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('close', onExit);
    child.on('error', (error) => {
      cleanup();
      reject(error);
    });
  });
  return { child, pid: child.pid, port: info.port, url: info.url, outDir, logPath };
}

async function stopFakeGateway(gateway) {
  if (!gateway?.child) return;
  const child = gateway.child;
  await new Promise((resolve) => {
    child.once('close', resolve);
    child.kill();
    setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      resolve();
    }, 3000);
  });
}

export { startFakeModel, stopFakeModel, startFakeGateway, stopFakeGateway };
