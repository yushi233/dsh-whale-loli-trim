/**
 * 离线冒烟测试：用一个假的 Session 驱动 whale-trim，验证
 *   - 中间轮数攒够 trimBatch 才裁，否则 no-op
 *   - 保留 head 轮 + tail 轮，中间折叠成一条 checkpoint
 *   - 事件形状满足官方协议（replace 的 sourceEventSeqs 覆盖全部被遮蔽节点）
 *
 * 跑：node test/smoke.mjs
 *     node test/smoke.mjs '{"headTurns":2,"tailTurns":10,"trimBatch":3}'
 *     node test/smoke.mjs '{"headTurns":2,"tailTurns":10,"trimBatch":3}' 40
 */

import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 策略文件优先于 config，所以把 DSH_HOME 指到临时目录，
// 免得读到本机 %DSH_HOME%\whale-trim.json 把测试参数覆盖掉。
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'whale-trim-test-'))

const { apply } = await import('../src/trim.js')

const policy = process.argv[2]
  ? { headTurns: 2, tailTurns: 18, trimBatch: 3, ...JSON.parse(process.argv[2]) }
  : { headTurns: 2, tailTurns: 18, trimBatch: 3 }
const turns = Number(process.argv[3] || 120)
const head = policy.headTurns
const tail = policy.tailTurns
const middle = turns - head - tail
const shouldTrim = middle > 0 && middle >= policy.trimBatch

class FakeSession {
  constructor() {
    this.log = []
    this.nodes = []
  }

  get seq() { return this.log.length }

  get surface() { return { nodes: this.nodes.slice() } }

  eventAt(seq) { return this.log[seq] }

  append(type, data, opts) {
    const event = { seq: this.log.length, type, data, time: new Date().toISOString() }
    const shadowed = opts?.surfaceOp?.op === 'replace'
      ? this.nodes.filter((seq) => seq >= opts.surfaceOp.startSeq && seq <= opts.surfaceOp.endSeq)
      : []
    if (opts?.surfaceOp?.op === 'replace') {
      const missing = shadowed.filter((seq) => !opts.sourceEventSeqs.includes(seq))
      assert.equal(missing.length, 0, `replace must cite every shadowed node (missing ${missing.join(',')})`)
    }
    this.log.push(event)
    if (opts?.surfaceOp?.op === 'replace') {
      const first = this.nodes.indexOf(opts.surfaceOp.startSeq)
      const last = this.nodes.indexOf(opts.surfaceOp.endSeq)
      this.nodes.splice(first, last - first + 1, event.seq)
    } else if (type !== 'turn/start' && type !== 'turn/end'
      && type !== 'compaction/start' && type !== 'compaction/summary' && type !== 'compaction/end') {
      this.nodes.push(event.seq)
    }
    return event
  }
}

function makeSession(turns) {
  const session = new FakeSession()
  session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } })
  for (let turn = 1; turn <= turns; turn += 1) {
    session.append('turn/start', { turn })
    session.append('user/message', {
      id: `u${turn}`,
      role: 'user',
      content: [{ type: 'text', text: `问题 ${turn}` }],
      source: { kind: 'user' },
    })
    session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: `答 ${turn}` }] } })
    session.append('turn/end', { turn })
  }
  return session
}

let listener
const ctx = {
  get: () => undefined,
  on: (name, handler) => {
    assert.equal(name, 'agent/pre-step')
    listener = handler
  },
}

apply(ctx, { ...policy, policyFile: '', log: false })
assert.ok(listener, 'apply() registered agent/pre-step')

const session = makeSession(turns)
const before = session.surface.nodes.length
const run = () => listener({ agent: { session }, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [] }))
await run()

const surfaceEvents = session.surface.nodes.map((seq) => session.eventAt(seq))
const checkpoints = surfaceEvents.filter((ev) =>
  ev.type === 'user/message' && ev.data.source?.kind === 'compact-checkpoint')

if (!shouldTrim) {
  assert.equal(checkpoints.length, 0, 'below trimBatch: must not trim')
  assert.equal(session.surface.nodes.length, before, 'below trimBatch: surface unchanged')
  console.log(`ok: ${before} surface nodes untouched (middle ${middle} < trimBatch ${policy.trimBatch})`)
  process.exit(0)
}

assert.equal(checkpoints.length, 1, 'exactly one checkpoint')
const checkpoint = checkpoints[0]
assert.equal(surfaceEvents.indexOf(checkpoint), 1 + head * 2,
  'checkpoint sits where the shadowed turns used to be (after head turns)')

const humanAfter = surfaceEvents.filter((ev) => ev.type === 'user/message' && ev.data.source?.kind === 'user')
assert.equal(humanAfter.length, head + tail, `kept ${head} head + ${tail} tail human turns, got ${humanAfter.length}`)
if (head > 0) {
  assert.equal(humanAfter[0].data.id, 'u1')
  assert.equal(humanAfter[head - 1].data.id, `u${head}`)
}
assert.equal(humanAfter.at(-1).data.id, `u${turns}`)

const text = checkpoint.data.content[0].text
assert.match(text, new RegExp(`中间 \\d+ 步 / ${middle} 轮被折叠`))
assert.match(text, new RegExp(`1\\. 问题 ${head + 1}`))
assert.match(text, new RegExp(`${middle}\\. 问题 ${turns - tail}`))

// 第二次同类调用：中间只剩 0 轮，不应再裁。
const afterFirst = session.surface.nodes.length
await run()
assert.equal(session.surface.nodes.length, afterFirst, 'second pass must be a no-op')

console.log(`ok: policy h${head}/t${tail}/b${policy.trimBatch}, ${turns} turns -> ${before} surface nodes stay ${session.surface.nodes.length}; checkpoint ${text.length} chars`)
