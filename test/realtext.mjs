// 详细区「真实原文」自检：用假会话验 recentTurnLines 的取值、占位符与截断，
// 再验 appendRolling 传 detail 时文件里详细区确实是原文而不是摘要行。
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mod = await import('file:///C:/Users/BYS/.dsh/profiles/web/node_modules/dsh-whale-loli/src/memory.js')

const T0 = Date.parse('2026-11-23T10:00:00+08:00')
const events = [
  { type: 'user/message', seq: 1, time: T0, data: { role: 'user', content: [{ type: 'text', text: '第一轮：你好，随便聊聊' }], source: { kind: 'user' } } },
  { type: 'assistant/message', seq: 2, time: T0 + 5000, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '内心戏不该出现' }, { type: 'text', text: '在的呀，主人想聊点什么？' }] } } },
  { type: 'user/message', seq: 3, time: T0 + 6000, data: { role: 'user', content: [{ type: 'text', text: '系统注入不该算一轮' }], source: { kind: 'runtime-context' } } },
  { type: 'user/message', seq: 4, time: T0 + 10000, data: { role: 'user', content: [{ type: 'text', text: '第二轮：发你两张图' }, { type: 'image', attachment: { attachmentId: 'a', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } }], source: { kind: 'user' } } },
  { type: 'assistant/message', seq: 5, time: T0 + 15000, data: { message: { role: 'assistant', content: [{ type: 'text', text: '先看看图…' }, { type: 'tool-call', id: 'c1', name: 'read_image', arguments: '{}' }] } } },
  { type: 'tool/result', seq: 6, time: T0 + 16000, data: { message: { role: 'tool', content: [{ type: 'text', text: '工具输出不该进正文' }] } } },
  { type: 'assistant/message', seq: 7, time: T0 + 20000, data: { message: { role: 'assistant', content: [{ type: 'text', text: '看完了，是两张猫猫图，好可爱。' }] } } },
  { type: 'user/message', seq: 8, time: T0 + 30000, data: { role: 'user', content: [{ type: 'text', text: '第三轮：'.padEnd(60, '长') }], source: { kind: 'user' } } },
  { type: 'assistant/message', seq: 9, time: T0 + 35000, data: { message: { role: 'assistant', content: [{ type: 'text', text: '收到啦。' }] } } },
]

const bySeq = new Map(events.map((e) => [e.seq, e]))
const session = {
  surface: { nodes: events.map((e) => e.seq) },
  eventAt: (seq) => bySeq.get(seq),
}
const agent = { session }

const lines = mod.recentTurnLines(agent, 3)
console.log('--- recentTurnLines ---')
for (const line of lines) console.log(line)

function assert(cond, message) {
  if (!cond) {
    console.error(`FAIL: ${message}`)
    process.exit(1)
  }
  console.log(`ok: ${message}`)
}

assert(lines.length === 3, '只取最近 3 轮（runtime-context 不算）')
assert(lines[1].includes('主人：第二轮：发你两张图 [图片]'), '用户文本 + [图片] 占位')
assert(lines[1].includes('小汐：看完了，是两张猫猫图，好可爱。'), '一轮只留最后一段助手正文（工具循环中间话被顶掉）')
assert(!lines.join('\n').includes('内心戏'), '思考块不进正文')
assert(!lines.join('\n').includes('工具输出'), '工具结果不进正文')
assert(!lines.join('\n').includes('系统注入'), 'runtime-context 不算一轮')
assert(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]$/.test(lines[0].replace(/^- /, '').split(']')[0] + ']'), '时间戳格式 YYYY-MM-DD HH:mm')

// 截断：默认 240 字
const long = mod.recentTurnLines({ session: { surface: { nodes: [1] }, eventAt: () => ({ type: 'user/message', seq: 1, time: T0, data: { content: [{ type: 'text', text: 'x'.repeat(500) }], source: { kind: 'user' } } }) } }, 1)
assert(long[0].length < 520 && long[0].endsWith('…'), '超长文本被截断并加省略号')

// 群聊会话：详细区每行带上群号（跟 appendRolling 摘要行一致），Web 会话不带
const groupAgent = { session: { id: 'onebot-group-1034296247-abcdef', surface: session.surface, eventAt: session.eventAt } }
const groupLines = mod.recentTurnLines(groupAgent, 3)
assert(groupLines[1].includes('· 群1034296247'), '群聊会话的详细区行带上群号')
assert(groupLines[1].includes('主人：第二轮：发你两张图 [图片]'), '群聊行仍保留原文与占位符')
assert(!lines[1].includes('· 群'), '无群号的会话（Web/私聊）详细区行不带群号')

// 离线（没有 session）→ null，调用方回落摘要
assert(mod.recentTurnLines(undefined, 3) === null, '没有会话时返回 null')

// appendRolling 不再碰详细区：只写滚动摘要，详细区保持原样（新文件 → 空）
const dir = mkdtempSync(join(tmpdir(), 'whale-memory-realtext-'))
const file = join(dir, 'mem.md')
mod.appendRolling(file, '主人发了两张猫猫图', { turnLimit: 80, detailLimit: 3 })
const raw = readFileSync(file, 'utf8')
console.log('--- 文件片段 ---')
console.log(raw.split('# 滚动摘要')[1])
assert(raw.includes('- R0001'), '滚动区有摘要行')
const detailBlock0 = raw.split('# 最近详细区')[1].split('# 归档索引')[0]
assert(!detailBlock0.includes('摘要：主人发了两张猫猫图'), 'appendRolling 不再往详细区写摘要行')

// 连续再写一条，详细区仍为空（不混摘要行、不被覆盖）
mod.appendRolling(file, '再记一条', { turnLimit: 80, detailLimit: 2 })
const raw2 = readFileSync(file, 'utf8')
const detailBlock = raw2.split('# 最近详细区')[1].split('# 归档索引')[0]
const detailLines = detailBlock.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('- ['))
assert(detailLines.length === 0, '两次 appendRolling 后详细区仍为空（不混摘要行）')

console.log('chat 文件:', file)

// --- 端到端：apply() 现在只注册 idle 钩子做滚动区瘦身（详细区写入已交给 whale-autonote） ---
const dir2 = mkdtempSync(join(tmpdir(), 'whale-memory-idle-'))
const file2 = join(dir2, 'mem.md')
const handlers = new Map()
let tool = null
const ctx = {
  effect(fn) {
    fn()
  },
  systemPrompt: { variable: () => () => {} },
  tools: {
    register(def) {
      tool = def
      return () => {}
    },
  },
  on(event, handler) {
    handlers.set(event, handler)
    return () => {}
  },
}
mod.apply(ctx, { file: file2, maxChars: 32000, turnLimit: 80, detailLimit: 3 })
assert(tool === null, 'apply() 不再注册记忆写入工具（改由 whale-autonote 负责）')

// 先手动写一条滚动摘要，再转 idle：idle 只做 prune，不碰详细区
mod.appendRolling(file2, '第二轮聊猫图', { turnLimit: 80, detailLimit: 3 })
const idle = handlers.get('agent/status')
assert(typeof idle === 'function', '注册了 agent/status 钩子')
const before = readFileSync(file2, 'utf8')
idle({ agent, status: 'idle' })
assert(readFileSync(file2, 'utf8') === before, 'idle 钩子不改写详细区（只 prune 滚动区）')

console.log('e2e 文件:', file2)

