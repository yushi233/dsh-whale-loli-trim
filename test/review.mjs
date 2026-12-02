/**
 * review 离线测试：不装 DSH，用假 ctx / 假 agent 驱动 whale-review。
 *
 * 运行：node test/review.mjs
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 日志文件会写到 DSH_HOME 下，测试里丢进临时目录。
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'whale-review-test-'))

const { apply, __internals } = await import('../src/review.js')
const { isQQSource, REVIEW_PROMPT, REVIEW_SOURCE_KIND } = __internals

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function makeCtx() {
  const handlers = new Map()
  const cleanups = []
  return {
    cleanups,
    on(event, fn) {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
    emit(event, payload) {
      for (const fn of handlers.get(event) ?? []) fn(payload)
    },
  }
}

function makeAgent(sid) {
  const calls = []
  return {
    session: { id: sid },
    status: 'idle',
    calls,
    followup(message) {
      calls.push(message)
    },
  }
}

const GROUP = 'onebot-group-1109839785'
const PRIVATE = 'onebot-private-2205265514'

function boot(config = {}) {
  const ctx = makeCtx()
  apply(ctx, { reviewAfterMs: 60, log: false, ...config })
  return ctx
}

/** 一个 QQ 回合：QQ 消息进来 → running → idle（上钟） */
function qqTurn(ctx, agent) {
  agent.status = 'running'
  ctx.emit('agent/inbox/inserted', {
    agent,
    message: { id: 'm1', role: 'user', content: [{ type: 'text', text: '在吗' }], source: { kind: 'plugin:dsh-onebot' } },
  })
  ctx.emit('agent/status', { agent, status: 'running' })
  agent.status = 'idle'
  ctx.emit('agent/status', { agent, status: 'idle' })
}

console.log('1. QQ 回合结束后静一会儿 → 注入一次回顾')
{
  const ctx = boot()
  const agent = makeAgent(GROUP)
  ctx.emit('agent/created', { agent })
  qqTurn(ctx, agent)
  ok(agent.calls.length === 0, '钟还没响时什么都没发')
  await sleep(220)
  ok(agent.calls.length === 1, '钟响后注入了一条')
  const m = agent.calls[0]
  ok(m?.source?.kind === REVIEW_SOURCE_KIND, `来源是 ${REVIEW_SOURCE_KIND}（实际 ${m?.source?.kind}）`)
  ok(m?.role === 'user', '是 user 角色')
  ok(m?.content?.[0]?.text === REVIEW_PROMPT, '内容就是定稿的那句提示词')
  ok(typeof m?.id === 'string' && m.id !== '', '带 id')
}

console.log('2. 只有 review 自己的回合时不再上钟（不会自我循环滚雪球）')
{
  const ctx = boot()
  const agent = makeAgent(GROUP)
  ctx.emit('agent/created', { agent })
  agent.status = 'running'
  ctx.emit('agent/inbox/inserted', {
    agent,
    message: { id: 'r1', role: 'user', content: [{ type: 'text', text: REVIEW_PROMPT }], source: { kind: REVIEW_SOURCE_KIND } },
  })
  ctx.emit('agent/status', { agent, status: 'running' })
  agent.status = 'idle'
  ctx.emit('agent/status', { agent, status: 'idle' })
  await sleep(220)
  ok(agent.calls.length === 0, '回顾回合结束后不再注入')
}

console.log('3. Web/宿主消息 → 拆钟且不上钟')
{
  const ctx = boot()
  const agent = makeAgent(GROUP)
  ctx.emit('agent/created', { agent })
  qqTurn(ctx, agent) // 先上钟
  ctx.emit('agent/inbox/inserted', {
    agent,
    message: { id: 'w1', role: 'user', content: [{ type: 'text', text: '我在 Web 里说话' }], source: { kind: 'user' } },
  })
  await sleep(220)
  ok(agent.calls.length === 0, 'Web 消息插进来后不再回顾')
}

console.log('4. 钟响前又有新回合 → 拆钟，不回顾')
{
  const ctx = boot()
  const agent = makeAgent(PRIVATE)
  ctx.emit('agent/created', { agent })
  qqTurn(ctx, agent)
  await sleep(20)
  agent.status = 'running'
  ctx.emit('agent/status', { agent, status: 'running' })
  await sleep(220)
  ok(agent.calls.length === 0, '期间又有回合，不回顾')
}

console.log('4b. 钟响前 QQ 又进来一句话（还没进 running）→ 先拆钟')
{
  const ctx = boot()
  const agent = makeAgent(GROUP)
  ctx.emit('agent/created', { agent })
  qqTurn(ctx, agent)
  await sleep(20)
  ctx.emit('agent/inbox/inserted', {
    agent,
    message: { id: 'q2', role: 'user', content: [{ type: 'text', text: '再问一句' }], source: { kind: 'plugin:dsh-onebot' } },
  })
  await sleep(220)
  ok(agent.calls.length === 0, 'QQ 补话后旧钟已拆，不回顾')
}

console.log('5. 其他注入（runtime-context 等）不拆钟')
{
  const ctx = boot()
  const agent = makeAgent(GROUP)
  ctx.emit('agent/created', { agent })
  qqTurn(ctx, agent)
  ctx.emit('agent/inbox/inserted', {
    agent,
    message: { id: 'x1', role: 'user', content: [{ type: 'text', text: '[当前时间]…' }], source: { kind: 'runtime-context' } },
  })
  await sleep(220)
  ok(agent.calls.length === 1, '中间插了 runtime-context，照样回顾')
}

console.log('6. scope 外的会话（Web 会话 id）不管')
{
  const ctx = boot()
  const agent = makeAgent('session-abc')
  ctx.emit('agent/created', { agent })
  qqTurn(ctx, agent)
  await sleep(220)
  ok(agent.calls.length === 0, '非 onebot 会话不上钟')
}

console.log('7. dryRun 只记日志不注入')
{
  const ctx = boot({ dryRun: true })
  const agent = makeAgent(GROUP)
  ctx.emit('agent/created', { agent })
  qqTurn(ctx, agent)
  await sleep(220)
  ok(agent.calls.length === 0, 'dryRun 不注入')
}

console.log('8. agent dispose 拆钟')
{
  const ctx = boot()
  const agent = makeAgent(GROUP)
  ctx.emit('agent/created', { agent })
  qqTurn(ctx, agent)
  ctx.emit('agent/disposed', { agent })
  await sleep(220)
  ok(agent.calls.length === 0, 'dispose 后不再回顾')
}

console.log('9. isQQSource')
{
  ok(isQQSource('plugin:dsh-onebot') === true, 'onebot 认')
  ok(isQQSource('user') === false, 'Web user 不认')
  ok(isQQSource('runtime-context') === false, 'runtime-context 不认')
  ok(isQQSource(REVIEW_SOURCE_KIND) === false, '自己的回顾不认（否则会滚雪球）')
  ok(isQQSource(undefined) === false, 'undefined 不认')
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
