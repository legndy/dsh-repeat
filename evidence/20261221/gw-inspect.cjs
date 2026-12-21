// Targeted inspector for specific dsh-gw-log entries (by seq number).
// Prints: meta summary, content-block type sequence from raw SSE, the tail of
// the reconstructed final text block, thinking mention count, and whether any
// tool_use blocks (name) appear in the raw stream.
const fs = require('fs')
const path = require('path')
const dir = 'C:/Users/ZhaoHan.Xue/dsh-gw-log'
const MARKER = '<<<TURN_END>>>'
const ids = process.argv.slice(2)
for (const id of ids) {
  const resPath = path.join(dir, `${id}.res.txt`)
  const metaPath = path.join(dir, `${id}.meta.json`)
  if (!fs.existsSync(resPath)) { console.log(`== ${id}: res.txt missing ==`); continue }
  const body = fs.readFileSync(resPath, 'utf8')
  const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : null
  console.log(`===== ${id} =====`)
  if (meta) {
    console.log(`time=${meta.time} method=${meta.method} url=${meta.url} reqBytes=${meta.reqBytes} reqMentions=${meta.reqMentions}`)
  }
  const blocks = new Map() // index -> {type, text}
  let thinking = ''
  const toolNames = []
  let stopReason = null
  for (const line of body.split('\n')) {
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    let j
    try { j = JSON.parse(payload) } catch { continue }
    if (j.type === 'content_block_start' && j.content_block) {
      const idx = j.index ?? 0
      blocks.set(idx, { type: j.content_block.type, text: typeof j.content_block.text === 'string' ? j.content_block.text : '', name: j.content_block.name ?? null })
      if (j.content_block.type === 'tool_use' && j.content_block.name) toolNames.push(j.content_block.name)
    } else if (j.type === 'content_block_delta' && j.delta) {
      const idx = j.index ?? 0
      const b = blocks.get(idx)
      if (typeof j.delta.text === 'string' && b) b.text += j.delta.text
      if (typeof j.delta.thinking === 'string') thinking += j.delta.thinking
    } else if (j.type === 'message_delta' && j.delta?.stop_reason) {
      stopReason = j.delta.stop_reason
    }
  }
  const seq = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([i, b]) => `#${i}:${b.type}${b.name ? `(${b.name})` : ''}`)
  console.log(`stop_reason=${stopReason} blocks=[${seq.join(', ')}] toolNames=[${toolNames.join(',')}] thinkLen=${thinking.length} thinkMarkerMentions=${(thinking.match(/<<<TURN_END>>>/g) || []).length}`)
  const entries = [...blocks.entries()].sort((a, b) => a[0] - b[0])
  for (const [i, b] of entries) {
    if (b.type === 'text') {
      const t = b.text
      console.log(`  text#${i} len=${t.length} tail=${JSON.stringify(t.slice(-220))}`)
    }
  }
  console.log('')
}
