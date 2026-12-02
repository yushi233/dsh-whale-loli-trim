// 诊断脚本：在最近的会话日志里找 history-window 的裁剪事件，打印它们的形状。
// 用法：node test/dump-session.mjs [会话目录名关键字]
import { readdirSync, statSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const root = join(process.env.DSH_HOME || join(process.env.USERPROFILE || '', '.dsh'), 'sessions', '--E-ds_harness_zone--')
const needle = process.argv[2] || ''
const MARK = '"kind":"compact-checkpoint"'

for (const name of readdirSync(root)) {
  if (needle && !name.includes(needle)) continue
  const file = join(root, name, 'session.v4.jsonl.zstd')
  if (!existsSync(file)) continue
  const stat = statSync(file)
  let text
  try { text = zstdDecompressSync(readFileSync(file)).toString('utf8') } catch { continue }
  if (!text.includes(MARK)) continue
  console.log(`\n=== ${name} (${stat.mtime.toISOString()}) ===`)
  for (const line of text.split('\n')) {
    if (!line) continue
    const event = JSON.parse(line)
    const isCheckpoint = event.data?.source?.kind === 'compact-checkpoint'
    if (!event.type.startsWith('compaction/') && !isCheckpoint) continue
    console.log(event.type, 'seq', event.seq, 'op', JSON.stringify(event.surfaceOp ?? null))
    if (isCheckpoint) console.log('  source', JSON.stringify(event.data.source), 'text', JSON.stringify(event.data.content?.[0]?.text?.slice(0, 120)))
    if (event.type === 'compaction/summary') {
      console.log('  provider', event.data.provider, 'model', event.data.model, 'shadowedRange', JSON.stringify(event.data.shadowedRange), 'shadowed', JSON.stringify(event.data.shadowedSeqs), 'tokens', event.data.shadowedTokenCount)
    }
  }
}
