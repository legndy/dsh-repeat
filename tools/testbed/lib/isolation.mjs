// isolation.mjs — 隔离核查：真实用户 home 高危落点（真实 profile 文件、guard 日志）运行前后快照与差异。
import fs from 'node:fs';
import path from 'node:path';
const REAL_PROBES = [
  'settings.yaml',
  'profiles/web/cordis.patch.yml',
  'profiles/web/package.json',
  'profiles/headless/cordis.patch.yml',
  'profiles/headless/package.json',
  'profiles/default/cordis.patch.yml',
  'profiles/default/package.json',
  'logs/tool-ledger-guard-stream.log',
  'logs/tool-ledger-guard.log',
];

function statProbe(base, rel) {
  const file = path.join(base, rel);
  try {
    const st = fs.statSync(file);
    return { exists: true, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return { exists: false };
  }
}

function snapshotRealHome(realHome) {
  const snap = {};
  for (const rel of REAL_PROBES) snap[rel] = statProbe(realHome, rel);
  return snap;
}

function diffSnapshots(before, after) {
  const breaches = [];
  for (const key of Object.keys(after)) {
    const a = before[key];
    const b = after[key];
    const changed =
      a.exists !== b.exists ||
      (b.exists && (a.size !== b.size || Math.abs(a.mtimeMs - b.mtimeMs) > 1));
    if (changed) breaches.push({ probe: key, before: a, after: b });
  }
  return breaches;
}

export { snapshotRealHome, diffSnapshots };
