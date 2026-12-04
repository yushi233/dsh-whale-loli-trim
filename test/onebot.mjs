// onebot（QQ 群聊/私聊）消息进详细区的自检。
//
// 背景：真实会话里 onebot 消息的 source.kind 是 'plugin:dsh-onebot'，以前两处过滤
// （memory.js:recentTurnLines 与 autonote.js:extractCurrentTurn）只认 'user'，
// 于是 QQ 原文永远取不到 —— 详细区一直是空的。这里钉死三件事：
//   1. onebot 消息算一轮，原文按「测试用户：咕咕嘎嘎」写进详细区（剥掉前缀和包装标签）；
//   2. 系统注入（runtime-context / plugin:openviking-memory）仍然不算一轮；
//   3. extractCurrentTurn 也能取到这轮（autonote 才不会直接 return）。
// 最后再用一份真实会话文件回放，确认线上数据也能取出来。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import zlib from 'node:zlib'

const memory = await import('../src/memory.js')
const { extractCurrentTurn } = await import('../src/autonote.js')

function assert(cond, message) {
  if (!cond) {
    console.error(`FAIL: ${message}`)
    process.exit(1)
  }
  console.log(`ok: ${message}`)
}

// ---------------------------------------------------------------------------
// 1. 假会话：真实 onebot 消息的形状
// ---------------------------------------------------------------------------
const T0 = Date.parse('2026-11-25T16:00:00+08:00')
const onebotText = (nick, qq, body, time) =>
  `[${time} ${nick}(${qq})] <user_message qq="${qq}" nickname="${nick}">\n${body}\n</user_message>`

const events = [
  { type: 'user/message', seq: 1, time: T0, data: { role: 'user', content: [{ type: 'text', text: onebotText('测试用户', '1234567890', '你重启吧', '16:41') }], source: { kind: 'plugin:dsh-onebot' } } },
  { type: 'user/message', seq: 2, time: T0 + 100, data: { role: 'user', content: [{ type: 'text', text: '<openviking-context source="profile">\n<available-memories>\n  viking://x\n</available-memories>' }], source: { kind: 'plugin:openviking-memory' } } },
  { type: 'assistant/message', seq: 3, time: T0 + 5000, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '内心戏不该出现' }, { type: 'text', text: '好，我重启一下～' }] } } },
  { type: 'user/message', seq: 4, time: T0 + 60000, data: { role: 'user', content: [{ type: 'text', text: onebotText('青柠', '10001', '吃糖', '16:42') }, { type: 'image', attachment: { attachmentId: 'a', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } }], source: { kind: 'plugin:dsh-onebot' } } },
  { type: 'user/message', seq: 5, time: T0 + 60100, data: { role: 'user', content: [{ type: 'text', text: 'Current runtime context. 不该算一轮' }], source: { kind: 'runtime-context' } } },
  { type: 'assistant/message', seq: 6, time: T0 + 65000, data: { message: { role: 'assistant', content: [{ type: 'text', text: '甜的！我也要吃。' }] } } },
]

const bySeq = new Map(events.map((e) => [e.seq, e]))
const surface = { nodes: events.map((e) => e.seq) }
const eventAt = (seq) => bySeq.get(seq)

const privateAgent = { session: { id: 'onebot-private-1234567890-mww0qgcm', surface, eventAt } }
const groupAgent = { session: { id: 'onebot-group-1109839785', surface, eventAt } }

const privLines = memory.recentTurnLines(privateAgent, 5)
console.log('--- 私聊详细区 ---')
for (const line of privLines) console.log(line)

assert(privLines.length === 2, 'onebot 消息算一轮、系统注入不算（2 轮）')
assert(privLines[0].includes('测试用户：你重启吧'), '剥掉 <user_message> 包装与前缀，用 nickname 当说话人')
assert(!privLines.join('\n').includes('<user_message'), '详细区不留 XML 包装标签')
assert(!privLines.join('\n').includes('openviking'), 'plugin:openviking-memory 这类系统注入不算一轮')
assert(!privLines.join('\n').includes('runtime context'), 'runtime-context 不算一轮')
assert(!privLines.join('\n').includes('内心戏'), '思考块不进正文')
assert(privLines[1].includes('青柠：吃糖 [图片]'), '同群说话人按 nickname 区分，图片留占位符')
assert(privLines[1].includes('小汐：甜的！我也要吃。'), '助手回复跟着自己那轮')
assert(!privLines[1].includes('· 群'), '私聊不带群号标签')

const groupLines = memory.recentTurnLines(groupAgent, 5)
assert(groupLines[1].includes('· 群1109839785'), '群聊行带群号（跟 appendRolling 摘要行一致）')
assert(groupLines[1].includes('青柠：吃糖'), '群聊行同样剥包装、用 nickname')

// 非 onebot 的普通 Web 消息保持原样
const webLine = memory.recentTurnLines(
  { session: { id: 'web', surface: { nodes: [1] }, eventAt: () => ({ type: 'user/message', seq: 1, time: T0, data: { content: [{ type: 'text', text: '普通一句' }], source: { kind: 'user' } } }) } },
  1,
)
assert(webLine[0].includes('主人：普通一句'), 'Web 消息仍然写「主人：…」')

// ---------------------------------------------------------------------------
// 2. extractCurrentTurn（autonote）也能取到 onebot 这轮
// ---------------------------------------------------------------------------
const turn = extractCurrentTurn(groupAgent)
assert(turn !== null, 'autonote 能提取到 onebot 轮次（以前返回 null 直接 return）')
assert(turn.userText === '吃糖 [图片]', `本轮原话干净：${JSON.stringify(turn.userText)}`)
assert(turn.userLabel === '青柠', `说话人取 nickname：${turn.userLabel}`)
assert(turn.assistantText === '甜的！我也要吃。', '助手最终回复被取到')

const webTurn = extractCurrentTurn({
  session: {
    id: 'web',
    surface: { nodes: [1] },
    eventAt: () => ({ type: 'user/message', seq: 1, time: T0, data: { content: [{ type: 'text', text: '普通一句' }], source: { kind: 'user' } } }),
  },
})
assert(webTurn.userLabel === '主人', 'Web 消息说话人回落到「主人」')

// ---------------------------------------------------------------------------
// 3. 真实会话回放：拿线上那份 onebot 会话，确认能取出人话
// ---------------------------------------------------------------------------
const root = join(process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.dsh'), 'sessions', '--E-ds_harness_zone--')
const candidates = existsSync(root)
  ? readdirSync(root)
      .filter((d) => d.startsWith('onebot-'))
      .map((d) => join(root, d, 'session.v4.jsonl.zstd'))
      .filter((p) => existsSync(p))
  : []
let best = null
for (const file of candidates) {
  let text
  try {
    text = zlib.zstdDecompressSync(readFileSync(file)).toString('utf8')
  } catch {
    continue
  }
  const evs = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const ev = JSON.parse(line)
      if (typeof ev.seq === 'number') evs.push(ev)
    } catch {
      // 忽略坏行
    }
  }
  if (!best && evs.length > 0) best = evs
}
if (best) {
  const liveBySeq = new Map()
  for (const ev of best) liveBySeq.set(ev.seq, ev)
  const liveNodes = [...liveBySeq.keys()].sort((a, b) => a - b)
  const liveSession = { id: 'onebot-private-1234567890-mww0qgcm', surface: { nodes: liveNodes }, eventAt: (s) => liveBySeq.get(s) }
  const liveLines = memory.recentTurnLines({ session: liveSession }, 3) ?? []
  console.log('--- 真实会话最近 3 行 ---')
  for (const line of liveLines) console.log(line)
  assert(liveLines.length > 0, '真实 onebot 会话里能取出详细区行（以前是空数组）')
  assert(liveLines.every((l) => !l.includes('<user_message')), '真实数据里的包装标签也被剥掉')
  const liveTurn = extractCurrentTurn({ session: liveSession })
  assert(liveTurn !== null && liveTurn.userText !== '', '真实会话的当前轮也能提取到原话')
} else {
  console.log('skip: 本机没有可回放的 onebot 会话文件')
}

// ---------------------------------------------------------------------------
// 4. 裁剪器（trim.js）也得把 QQ 消息算成人话轮次
//    以前 trim.js 里另有一份 isHumanTurn 只认 'user'，结果 QQ 会话在裁剪器眼里
//    「一句人话都没有」，保留的头尾轮数全落空。
// ---------------------------------------------------------------------------
const { mkdtempSync } = await import('node:fs')
const { tmpdir } = await import('node:os')
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'whale-trim-onebot-'))
const { apply: applyTrim } = await import('../src/trim.js')

class FakeSession {
  constructor() {
    this.log = []
    this.nodes = []
  }
  get seq() {
    return this.log.length
  }
  get surface() {
    return { nodes: this.nodes.slice() }
  }
  eventAt(seq) {
    return this.log[seq]
  }
  append(type, data, opts) {
    const event = { seq: this.log.length, type, data, time: Date.now() }
    this.log.push(event)
    if (opts?.surfaceOp?.op === 'replace') {
      const first = this.nodes.indexOf(opts.surfaceOp.startSeq)
      const last = this.nodes.indexOf(opts.surfaceOp.endSeq)
      this.nodes.splice(first, last - first + 1, event.seq)
    } else if (type === 'user/message' || type === 'assistant/message' || type === 'system/message') {
      this.nodes.push(event.seq)
    }
    return event
  }
}

const qqSession = new FakeSession()
qqSession.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } })
const QQ_TURNS = 12
for (let turn = 1; turn <= QQ_TURNS; turn += 1) {
  qqSession.append('turn/start', { turn })
  qqSession.append('user/message', {
    id: `u${turn}`,
    role: 'user',
    content: [{ type: 'text', text: onebotText('测试用户', '1234567890', `QQ 问题 ${turn}`, '20:00') }],
    source: { kind: 'plugin:dsh-onebot' },
  })
  qqSession.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: `答 ${turn}` }] } })
  qqSession.append('turn/end', { turn })
}

let trimListener
applyTrim(
  { get: () => undefined, on: (name, handler) => { trimListener = handler } },
  { headTurns: 2, tailTurns: 3, trimBatch: 2, policyFile: '', log: false },
)
assert(typeof trimListener === 'function', 'trim 注册了 agent/pre-step')
await trimListener({ agent: { session: qqSession }, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [] }))

const keptHumans = qqSession.surface.nodes
  .map((s) => qqSession.eventAt(s))
  .filter((ev) => ev.type === 'user/message' && ev.data.source?.kind === 'plugin:dsh-onebot')
assert(keptHumans.length === 2 + 3, `QQ 会话保留 head2+tail3，实际 ${keptHumans.length} 轮`)
assert(keptHumans.at(-1).data.id === `u${QQ_TURNS}`, '最近一轮（QQ 消息）留在表面上')
const checkpoint = qqSession.surface.nodes
  .map((s) => qqSession.eventAt(s))
  .find((ev) => ev.type === 'user/message' && ev.data.source?.kind === 'compact-checkpoint')
assert(checkpoint !== undefined, '折叠出了 checkpoint')
const ckText = checkpoint.data.content[0].text
assert(ckText.includes('QQ 问题 3'), 'checkpoint 里带上被折叠的 QQ 提问')
assert(!ckText.includes('<user_message'), 'checkpoint 里不留 onebot 包装标签')
assert(!ckText.includes('[20:00 测试用户(1234567890)]'), 'checkpoint 里不留 onebot 说话人前缀')

console.log('全部通过')