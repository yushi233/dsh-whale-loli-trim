// 诊断脚本：用宿主自己的 foldSurface/deriveEventMessage 折叠真实会话日志，
// 看看模型实际会看到哪些消息（确认裁剪生效）。
import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { createRequire } from 'node:module'

const file = process.argv[2]
if (!file) {
  console.error('usage: node fold-session.mjs <session.v4.jsonl.zstd> [dsh-install-dir]')
  process.exit(1)
}
const installDir = process.argv[3] || process.env.DSH_INSTALL
if (!installDir) {
  console.error('usage: set DSH_INSTALL=<DSH 安装目录> or pass it as the 3rd argument')
  process.exit(1)
}
import { pathToFileURL } from 'node:url'
const require = createRequire(`${installDir}\\lib\\bin.js`)
const mod = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-session')).href)

const lines = zstdDecompressSync(readFileSync(file)).toString('utf8').split('\n').filter(Boolean)
const header = JSON.parse(lines[0])
if (header.type === 'session') lines.shift()
const events = lines.map((line) => JSON.parse(line))
console.log('session id:', header.id, 'preset:', header.agentPreset)
console.log('log events:', events.length)

const fold = mod.foldSurface(events)
const nodes = fold.nodes
console.log('surface nodes:', nodes.length, 'replacements:', fold.replacements.length)

const bySeq = new Map(events.map((event) => [event.seq, event]))
for (const seq of nodes) {
  const event = bySeq.get(seq)
  if (!event) { console.log(seq, '<missing>'); continue }
  let text = ''
  try {
    const message = mod.deriveEventMessage(event)
    const block = Array.isArray(message?.content) ? message.content.find((b) => b.type === 'text') : undefined
    text = (block?.text ?? '').replace(/\s+/g, ' ').slice(0, 70)
  } catch (error) {
    text = `derive error: ${error.message}`
  }
  console.log(String(seq).padStart(4), event.type.padEnd(18), text)
}
