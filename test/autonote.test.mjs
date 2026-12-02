/**
 * autonote 离线测试：不装 DSH，直接跑 runAutonote。
 *
 * 依赖工作区里的桩 node_modules/dsh-whale-loli/memory.js，
 * 它把 profile 里真实的 memory.js 转出来。
 *
 * 运行：node test/autonote.test.mjs
 */

import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 必须在 import autonote 之前设置，memoryPath() 依赖 DSH_HOME。
const home = mkdtempSync(join(tmpdir(), 'whale-autonote-test-'))
process.env.DSH_HOME = home

const { __internals } = await import('../src/autonote.js')
const { runAutonote, extractCurrentTurn, buildPromptAInput, markerOf, stripMarker, DEFAULTS } = __internals
const { parseMemory, memoryPath } = await import('../src/../node_modules/dsh-whale-loli/memory.js')

let passed = 0
let failed = 0
function ok(cond, label) {
  if (cond) {
    passed++
    console.log(`  ok   ${label}`)
  } else {
    failed++
    console.log(`  FAIL ${label}`)
  }
}

function makeSession(id, turns) {
  const events = []
  let seq = 0
  const surface = []
  const push = (ev) => {
    events.push(ev)
    surface.push(ev.seq)
  }
  for (const t of turns) {
    push({ seq: seq++, type: 'user/message', time: Date.now(), data: { source: { kind: 'user' }, content: [{ type: 'text', text: t.user }] } })
    for (const tool of t.tools ?? []) {
      const callId = `call-${seq}`
      push({ seq: seq++, type: 'tool/call', time: Date.now(), data: { turn: 0, step: 0, callId, name: tool.name, arguments: tool.args } })
      push({ seq: seq++, type: 'tool/result', time: Date.now(), data: { turn: 0, step: 0, message: { role: 'tool', content: [{ type: 'text', text: tool.result }], toolCallId: callId } } })
    }
    push({ seq: seq++, type: 'assistant/message', time: Date.now(), data: { message: { role: 'assistant', content: [{ type: 'text', text: t.assistant }] } } })
  }
  const bySeq = new Map(events.map((e) => [e.seq, e]))
  return { id, surface: { nodes: surface }, eventAt: (s) => bySeq.get(s) }
}

function makeCtx(reply = '主人说要记住测试这件事') {
  const calls = []
  const llm = {
    async *stream(options) {
      calls.push(options)
      yield { type: 'text-delta', index: 0, text: reply }
    },
  }
  return {
    llm,
    get(name) {
      return name === 'llm' ? llm : null
    },
    logger: { warn() {} },
    calls,
  }
}

const policy = Object.freeze({
  ...DEFAULTS,
  file: 'test-memory.md',
  turnLimit: 80,
  detailLimit: 5,
  log: false,
})

async function main() {
  console.log('1) extractCurrentTurn：原始记录 + 工具 + 最终回复')
  {
    const agent = {
      session: makeSession('onebot-group-1034296247', [{
        user: '帮我查一下今天天气',
        tools: [{ name: 'web_search', args: '{"q":"天气"}', result: '晴 25 度' }],
        assistant: '今天晴，25 度。',
      }]),
    }
    const turn = extractCurrentTurn(agent)
    ok(turn !== null, '拿到本轮')
    ok(turn.userText === '帮我查一下今天天气', '主人原话')
    ok(turn.assistantText === '今天晴，25 度。', '最终回复')
    ok(turn.tools.length === 1 && turn.tools[0].name === 'web_search', '工具名')
    ok(turn.tools[0].result === '晴 25 度', '工具结果')
  }

  console.log('2) 空会话')
  {
    const agent = { session: makeSession('web-1', []) }
    ok(extractCurrentTurn(agent) === null, '空会话返回 null')
  }

  console.log('3) A 提示词：SKIP → 不写滚动，详细区标未摘要')
  {
    const ctx = makeCtx('SKIP')
    const agent = { session: makeSession('web-2', [{ user: '你好', assistant: '主人好～' }]) }
    const seen = new Map()
    await runAutonote(ctx, agent, policy, seen)
    const p = memoryPath(policy.file)
    ok(existsSync(p), '记忆文件已建')
    const { roll, detail } = parseMemory(readFileSync(p, 'utf8'))
    ok(roll.length === 0, '滚动区空')
    ok(detail.includes('⟦未摘要⟧'), '详细区行带未摘要')
    ok(detail.includes('你好'), '详细区保留主人原话')
    ok(ctx.calls.length === 1 && ctx.calls[0].model === 'deepseek-flash', 'A 走 flash')
  }

  console.log('4) A 提示词：写入 → 滚动有摘要，详细区标已摘要 Rxxxx')
  {
    const ctx = makeCtx('主人要求测试这件事')
    const agent = { session: makeSession('web-3', [{ user: '记住：我在测试', assistant: '记住了' }]) }
    const seen = new Map()
    await runAutonote(ctx, agent, policy, seen)
    const p = memoryPath(policy.file)
    const { roll, detail } = parseMemory(readFileSync(p, 'utf8'))
    ok(roll.some((r) => r.text.includes('测试')), '滚动区有摘要')
    ok(/⟦已摘要 R\d+⟧/.test(detail), '详细区标已摘要 R-id')
    const ownLine = detail.split('\n').find((l) => l.includes('记住：我在测试'))
    ok(ownLine && markerOf(ownLine).startsWith('summarized:'), '当前这轮标已摘要')
  }

  console.log('5) 防重：同一轮第二次调用不重复写')
  {
    const ctx = makeCtx('重复内容')
    const agent = { session: makeSession('web-4', [{ user: '再记一次', assistant: '好' }]) }
    const seen = new Map()
    await runAutonote(ctx, agent, policy, seen)
    const before = readFileSync(memoryPath(policy.file), 'utf8')
    const callsBefore = ctx.calls.length
    await runAutonote(ctx, agent, policy, seen)
    ok(ctx.calls.length === callsBefore, '第二次没再调模型')
    ok(readFileSync(memoryPath(policy.file), 'utf8') === before, '文件没变')
  }

  console.log('6) B 路线：有行要被顶掉 → 该会话全部行发给模型，未摘要的合成一条并全部标同号；随后照旧走 A')
  {
    const file = 'flush-memory.md'
    // 先用 5 个空客户轮把详细区填满（每轮都 SKIP → 都未摘要）
    const seen = new Map()
    for (let i = 0; i < 5; i++) {
      const ctx = makeCtx('SKIP')
      const agent = { session: makeSession('web-f' + i, [{ user: '填充' + i, assistant: '嗯' }]) }
      await runAutonote(ctx, agent, { ...policy, file }, seen)
    }
    let parsed = parseMemory(readFileSync(memoryPath(file), 'utf8'))
    ok(parsed.detail.split('\n').filter((l) => l.includes('⟦未摘要⟧')).length === 5, '5 行都未摘要')
    ok(parsed.roll.length === 0, '滚动区还空')

    const ctx = makeCtx('把填充 0 到填充 4 的几轮压成一条')
    const agent = { session: makeSession('web-f5', [{ user: '第六轮', assistant: '来了' }]) }
    await runAutonote(ctx, agent, { ...policy, file }, seen)
    parsed = parseMemory(readFileSync(memoryPath(file), 'utf8'))
    ok(ctx.calls.length === 2, 'B 和 A 各调一次（以前二选一）')
    ok(/马上要被顶掉/.test(ctx.calls[0].system), '先走 B 提示词')
    ok(/「当前这轮」/.test(ctx.calls[1].system), '再走 A 提示词')
    ok(ctx.calls[0].messages[0].content[0].text.includes('[未摘要]'), 'B 的输入带 [未摘要] 标记')
    ok(ctx.calls[0].messages[0].content[0].text.includes('填充0'), 'B 拿到该会话全部行')
    ok(ctx.calls[1].messages[0].content[0].text.includes('[已摘要 R0001]'), 'A 的输入把 B 标过的行当背景')
    ok(parsed.roll.length === 2, '滚动区 B 一条 + A 一条')
    const kept = parsed.detail.split('\n').filter((l) => l.includes('填充'))
    ok(kept.length === 4 && kept.every((l) => markerOf(l) === 'summarized:0001'), '同会话未摘要行全部标同一个新号')
    ok(/⟦已摘要 R0002⟧/.test(parsed.detail), '本轮标 A 的号')
    ok(!parsed.detail.includes('⟦未摘要⟧'), '没有遗留未摘要')
  }

  console.log('6b) B 只合并未摘要行：已摘要的行保持原号、只当背景')
  {
    const file = 'flush-mixed.md'
    const seen = new Map()
    // 前 3 轮 A 都写摘要（行标 R0001..R0003），后 2 轮 SKIP（2 行未摘要）
    for (let i = 0; i < 3; i++) {
      const ctx = makeCtx('摘要填充' + i)
      const agent = { session: makeSession('web-m' + i, [{ user: '记得' + i, assistant: '嗯' }]) }
      await runAutonote(ctx, agent, { ...policy, file }, seen)
    }
    for (let i = 3; i < 5; i++) {
      const ctx = makeCtx('SKIP')
      const agent = { session: makeSession('web-m' + i, [{ user: '闲聊' + i, assistant: '嗯' }]) }
      await runAutonote(ctx, agent, { ...policy, file }, seen)
    }
    const before = parseMemory(readFileSync(memoryPath(file), 'utf8'))
    ok(before.detail.split('\n').filter((l) => l.includes('⟦已摘要')).length === 3, '3 行已摘要')
    ok(before.detail.split('\n').filter((l) => l.includes('⟦未摘要⟧')).length === 2, '2 行未摘要')

    const ctx = makeCtx('把两行闲聊压成一句')
    const agent = { session: makeSession('web-m5', [{ user: '第六轮', assistant: '来了' }]) }
    await runAutonote(ctx, agent, { ...policy, file }, seen)
    const parsed = parseMemory(readFileSync(memoryPath(file), 'utf8'))
    const bInput = ctx.calls[0].messages[0].content[0].text
    ok(/已摘要 R000[123]/.test(bInput), 'B 输入里有已摘要行（当背景给模型看）')
    ok(bInput.includes('[未摘要]'), 'B 输入里有未摘要行')
    const all = parsed.detail.split('\n').filter((l) => l.trim() !== '')
    ok(!all.some((l) => markerOf(l) === 'unsummarized'), '没有未摘要残留')
    // 已摘要过的行不该被重新标号
    const oldRows = all.filter((l) => l.includes('记得1') || l.includes('记得2'))
    ok(oldRows.every((l) => ['summarized:0002', 'summarized:0003'].includes(markerOf(l))), '已摘要行保持原号，没被重压')
    const freshRows = all.filter((l) => l.includes('闲聊3') || l.includes('闲聊4'))
    const ids = new Set(freshRows.map(markerOf))
    ok(freshRows.length === 2 && ids.size === 1, '两行未摘要被合成同一个新号')
  }

  console.log('6c) 全部行都已摘要 → 不调 B，只走 A')
  {
    const file = 'flush-all.md'
    const seen = new Map()
    for (let i = 0; i < 5; i++) {
      const ctx = makeCtx('摘要填充' + i)
      const agent = { session: makeSession('web-a' + i, [{ user: '记得' + i, assistant: '嗯' }]) }
      await runAutonote(ctx, agent, { ...policy, file }, seen)
    }
    const ctx = makeCtx('SKIP')
    const agent = { session: makeSession('web-a5', [{ user: '第六轮', assistant: '来了' }]) }
    await runAutonote(ctx, agent, { ...policy, file }, seen)
    ok(ctx.calls.length === 1 && /「当前这轮」/.test(ctx.calls[0].system), '没东西要压就别浪费一次 B')
  }

  console.log('7) 群号：详细区行带群号，prompt A 只看到本群行')
  {
    const file = 'group-memory.md'
    const seen = new Map()
    const ctxA = makeCtx('SKIP')
    await runAutonote(ctxA, { session: makeSession('onebot-group-111', [{ user: 'A群的话', assistant: '收到' }]) }, { ...policy, file }, seen)
    const ctxB = makeCtx('SKIP')
    await runAutonote(ctxB, { session: makeSession('onebot-group-222', [{ user: 'B群的话', assistant: '收到' }]) }, { ...policy, file }, new Map())
    const { detail } = parseMemory(readFileSync(memoryPath(file), 'utf8'))
    ok(detail.includes('群111') && detail.includes('群222'), '两群行都在')
    const input = buildPromptAInput(
      { userText: 'A群的话', assistantText: '收到', tools: [] },
      detail.split('\n').filter((l) => l.includes('群111')),
    )
    ok(input.includes('群111') && !input.includes('群222'), 'prompt A 只看本群行')
  }

  console.log('8) stripMarker / markerOf')
  {
    ok(markerOf('- [x] 主人：a ⟦未摘要⟧') === 'unsummarized', '未摘要')
    ok(markerOf('- [x] 主人：a  ⟦已摘要 R0039⟧') === 'summarized:0039', '已摘要 R-id')
    ok(stripMarker('- [x] 主人：a  ⟦已摘要 R0039⟧') === '- [x] 主人：a', 'strip 掉标记')
    ok(markerOf('- [x] 主人：a') === 'none', '无标记')
  }

  console.log('9) llm 空回 → 裁剪本轮原文强制进滚动区（2026-11-26 主人要求）')
  {
    const file = 'fallback-memory.md'
    const seen = new Map()
    const ctx = makeCtx('') // 模拟预算被思考吃光：正文空
    const agent = { session: makeSession('web-fb', [{ user: '把这条强制记下来', assistant: '好的主人' }]) }
    await runAutonote(ctx, agent, { ...policy, file }, seen)
    const parsed = parseMemory(readFileSync(memoryPath(file), 'utf8'))
    ok(parsed.roll.length === 1, '空回也写了滚动摘要')
    ok(parsed.roll[0].text.includes('把这条强制记下来'), '兜底内容取自本轮原文')
    ok(/⟦已摘要 R\d+⟧/.test(parsed.detail), '详细区标成已摘要')
  }

  console.log('10) A 提示词：工具压成一行（参数/结果各 80 字，失败标 ✗），并带上小汐的思考')
  {
    const longArgs = '{"path":"E:\\\\very\\\\long\\\\path\\\\' + 'x'.repeat(120) + '"}'
    const longResult = 'y'.repeat(200)
    const turn = {
      userLabel: '主人',
      userText: '发两张图',
      assistantText: '发了',
      thinkingText: '他居然一口气要两张，我有点慌，但手上已经点了。',
      tools: [
        { name: 'qq_send_file', args: '{"path":"a.png"}', result: 'a.png 已发送', failed: false },
        { name: 'qq_send_file', args: '{"path":"b.png"}', result: 'b.png 已发送', failed: false },
        { name: 'pwsh', args: '{"command":"node x.mjs"}', result: 'boom\n[exit code: 1]', failed: true },
        { name: 'write', args: longArgs, result: longResult, failed: false },
      ],
    }
    const input = buildPromptAInput(turn, [], policy)
    const toolLines = input.split('\n').filter((l) => l.startsWith('工具 ') || l.startsWith('✗ 工具 '))
    ok(toolLines.length === 4, '每个工具一行')
    ok(toolLines.filter((l) => l.startsWith('✗ 工具 ')).length === 1, '失败的工具标 ✗')
    ok(toolLines.some((l) => l.includes('工具 pwsh') && l.includes('boom')), '失败结果也写进去')
    const longLine = toolLines.find((l) => l.includes('工具 write'))
    ok(longLine.length <= 200, '参数/结果各截 80 字，整行不膨胀')
    ok(!input.includes('x'.repeat(90)), '超长参数没有整段抄进去')
    ok(input.includes('小汐的思考') && input.includes('有点慌'), '思考文本进 prompt')
    ok(!input.includes('→' + 'y'.repeat(100)), '超长结果被截断')
  }

  console.log('10b) 思考太长 → 留头一半 + 尾一半（开头的意图和收尾的情绪都不丢）')
  {
    const head = '开头：主人让我把图发出去，我先确认下路径。'
    const tail = '结尾：总算发完了，有点小得意，但差点发错群。'
    const turn = {
      userLabel: '主人',
      userText: '发图',
      assistantText: '发了',
      thinkingText: head + 'x'.repeat(2000) + tail,
      tools: [],
    }
    const input = buildPromptAInput(turn, [], policy)
    const line = input.split('\n').find((l) => l.startsWith('小汐的思考'))
    ok(line.includes('开头：主人让我把图发出去'), '保留开头意图')
    ok(line.includes('结尾：总算发完了'), '保留结尾情绪')
    ok(line.length < 900, '整体长度受 maxThinkingChars 约束')
  }

  console.log('11) callId 配对：一步两个并发工具，各自拿到自己的结果（乱序返回也不串）')
  {
    const events = []
    let seq = 0
    const surface = []
    const push = (ev) => { events.push(ev); surface.push(ev.seq) }
    const res = (callId, text) => push({
      seq: seq++, type: 'tool/result', time: Date.now(),
      data: { turn: 0, step: 0, message: { role: 'tool', content: [{ type: 'text', text }], toolCallId: callId } },
    })
    push({ seq: seq++, type: 'user/message', time: Date.now(), data: { source: { kind: 'user' }, content: [{ type: 'text', text: '连发两张图' }] } })
    push({ seq: seq++, type: 'tool/call', time: Date.now(), data: { turn: 0, step: 0, callId: 'call_A', name: 'qq_send_file', arguments: '{"path":"a.png"}' } })
    push({ seq: seq++, type: 'tool/call', time: Date.now(), data: { turn: 0, step: 0, callId: 'call_B', name: 'qq_send_file', arguments: '{"path":"b.png"}' } })
    res('call_B', 'b.png 已发送') // 后发先回
    res('call_A', 'a.png 已发送')
    push({ seq: seq++, type: 'assistant/message', time: Date.now(), data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '两张一起发，别搞混。' }, { type: 'text', text: '都发好了' }] } } })
    const bySeq = new Map(events.map((e) => [e.seq, e]))
    const turn = extractCurrentTurn({ session: { id: 'web-race', surface: { nodes: surface }, eventAt: (s) => bySeq.get(s) } })
    ok(turn.tools.length === 2, '两个调用都留着')
    ok(turn.tools[0].result === 'a.png 已发送', 'A 的结果回到 A')
    ok(turn.tools[1].result === 'b.png 已发送', 'B 的结果回到 B')
    ok(turn.thinkingText === '两张一起发，别搞混。', '思考文本被单独取出')
    ok(turn.assistantText === '都发好了', '正文仍只取 text 块')
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exitCode = 1
}

await main()
