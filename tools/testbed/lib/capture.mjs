// capture.mjs — JSONL 解析与捕获：会话日志定位与 zstd 帧解码、目录遍历、可选观测日志拷贝。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
// ---------------------------------------------------------------- 采集与分析

function parseJsonLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/** 在隔离 home 里定位会话日志（.jsonl.zstd 帧 / .jsonl 明文）并解码拷进 out/。 */
function captureSessionLog(dshHome, sessionId, outDir) {
  const hits = [];
  walk(dshHome, (file) => {
    const name = path.basename(file);
    if (!name.endsWith('.jsonl.zstd') && !name.endsWith('.jsonl')) return;
    if (sessionId && !file.includes(sessionId)) return;
    hits.push(file);
  });
  if (hits.length === 0) return null;
  const candidates = hits.length;
  const src = hits.sort().pop();
  const dest = path.join(outDir, `session-${sessionId ?? path.basename(src).replace(/\.zstd$/, '')}.jsonl`);
  fs.writeFileSync(dest, decodeSessionLog(src));
  // present 语义对齐 captureOptional：走到这里说明会话文件已捕获并解码落盘。
  return { present: true, source: src, copied: dest, compressed: src.endsWith('.zstd'), candidates };
}

/**
 * 会话存储是「独立 zstd 帧的拼接：一帧 header 行 + 每个 append 批次一帧」
 * （Node 内置 Zstandard API 默认级别写出）。按 magic number 切帧，逐帧
 * zstdDecompressSync 后按字节拼接，得到原始 JSONL 明文。
 */
function decodeSessionLog(file) {
  const bytes = fs.readFileSync(file);
  if (!file.endsWith('.zstd')) return bytes.toString('utf8');
  const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]); // 0xFD2FB528 little-endian
  const starts = [];
  for (let i = 0; i <= bytes.length - 4; i++) {
    if (bytes[i] === MAGIC[0] && bytes[i + 1] === MAGIC[1] && bytes[i + 2] === MAGIC[2] && bytes[i + 3] === MAGIC[3]) starts.push(i);
  }
  const parts = [];
  for (let k = 0; k < starts.length; k++) {
    const end = k + 1 < starts.length ? starts[k + 1] : bytes.length;
    parts.push(zlib.zstdDecompressSync(bytes.subarray(starts[k], end)));
  }
  return Buffer.concat(parts).toString('utf8');
}

function walk(root, visit) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) walk(full, visit);
    else if (entry.isFile()) visit(full);
  }
}

function captureOptional(src, dest) {
  if (!fs.existsSync(src)) return { present: false, expectedAt: src };
  fs.copyFileSync(src, dest);
  return { present: true, source: src, copied: dest };
}

export { parseJsonLine, captureSessionLog, captureOptional };
