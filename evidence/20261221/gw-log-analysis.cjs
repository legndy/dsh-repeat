// One-shot analysis over dsh-gw-log/*.res.txt (raw SSE bodies captured by the
// local pass-through proxy). Reconstructs per-block text from content_block_delta
// chunks, then judges: does the final text end with a turn-end closing marker
// (bare or backtick-wrapped)? Mentions anywhere else are counted separately.
const fs = require('fs')
const path = require('path')
const dir = 'C:/Users/ZhaoHan.Xue/dsh-gw-log'
const MARKER = '<<<TURN_END>>>'
const PAIRED = '`' + MARKER + '`'
const files = fs.readdirSync(dir).filter(f => f.endsWith('.res.txt')).sort()
let closings = [], mentions = [], none = 0, parseErrors = 0, emptyOrNonSse = 0
for (const f of files) {
  const body = fs.readFileSync(path.join(dir, f), 'utf8')
  const blocks = new Map()
  let thinking = ''
  let sawSse = false
  for (const line of body.split('\n')) {
    if (!line.startsWith('data:')) continue
    sawSse = true
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    let j
    try { j = JSON.parse(payload) } catch { parseErrors++; continue }
    if (j.type === 'content_block_delta' && j.delta) {
      if (typeof j.delta.text === 'string') {
        const idx = j.index ?? 0
        blocks.set(idx, (blocks.get(idx) ?? '') + j.delta.text)
      }
      if (typeof j.delta.thinking === 'string') thinking += j.delta.thinking
    } else if (j.type === 'content_block_start' && j.content_block) {
      if (j.content_block.type === 'text' && typeof j.content_block.text === 'string') {
        const idx = j.index ?? 0
        blocks.set(idx, (blocks.get(idx) ?? '') + j.content_block.text)
      }
    }
  }
  if (!sawSse) { emptyOrNonSse++; continue }
  const fullText = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(e => e[1]).join('')
  const nText = (fullText.match(/<<<TURN_END>>>/g) || []).length
  const nThink = (thinking.match(/<<<TURN_END>>>/g) || []).length
  const trimmed = fullText.trimEnd()
  const closing = trimmed.endsWith(MARKER) || trimmed.endsWith(PAIRED)
  if (closing) closings.push(`${f} textMentions=${nText} thinkMentions=${nThink}`)
  else if (nText > 0 || nThink > 0) mentions.push(`${f} textMentions=${nText} thinkMentions=${nThink}`)
  else none++
}
console.log(`total=${files.length} closing=${closings.length} mentionOnly=${mentions.length} none=${none} parseErrors=${parseErrors} nonSse=${emptyOrNonSse}`)
console.log('--- files whose final text ENDS with a closing marker ---')
console.log(closings.join('\n') || '(none)')
console.log('--- mention-only files (marker in text/thinking but not a closing), last 15 ---')
console.log(mentions.slice(-15).join('\n') || '(none)')
