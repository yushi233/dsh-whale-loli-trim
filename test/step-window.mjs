/**
 * 步数窗口测试：验证 tailSteps 按「步」裁，而不是按「轮」。
 *
 * 场景：每轮人类提问里跑 stepsPerTurn 步（assistant + 一圈 tool-call/tool-result），
 * 一轮就可能上百步 —— 老口径 tailTurns 在这种会话里根本压不住上下文。
 *
 * 跑：node test/step-window.mjs
 */

import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'whale-trim-step-'))

const { apply } = await import('../src/trim.js')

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
    const op = opts?.surfaceOp
    if (op?.op === 'replace') {
      const shadowed = this.nodes.filter((seq) => seq >= op.startSeq && seq <= op.endSeq)
      const missing = shadowed.filter((seq) => !opts.sourceEventSeqs.includes(seq))
      assert.equal(missing.length, 0, `replace must cite every shadowed node (missing ${missing.join(',')})`)
    }
    this.log.push(event)
    if (op?.op === 'replace') {
      const first = this.nodes.indexOf(op.startSeq)
      const last = this.nodes.indexOf(op.endSeq)
      assert.notEqual(first, -1, 'replace start must be a surface node')
      assert.notEqual(last, -1, 'replace end must be a surface node')
      this.nodes.splice(first, last - first + 1, event.seq)
    } else if (!['turn/start', 'turn/end', 'step/start', 'step/end',
      'compaction/start', 'compaction/summary', 'compaction/end'].includes(type)) {
      this.nodes.push(event.seq)
    }
    return event
  }
}

const policy = {
  headTurns: 2,
  tailTurns: 0,
  tailSteps: 80,
  trimBatch: 3,
  trimBatchSteps: 20,
  policyFile: '',
  log: false,
}

let listener
const ctx = {
  get: () => undefined,
  on: (name, handler) => {
    assert.equal(name, 'agent/pre-step')
    listener = handler
  },
}
apply(ctx, policy)
assert.ok(listener)

const session = new FakeSession()
session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } })

let turn = 0
/** 每轮 stepsPerTurn 步：一条 assistant（带 tool-call）+ 一条 tool/result。 */
function addTurn(stepsPerTurn) {
  turn += 1
  session.append('turn/start', { turn })
  session.append('user/message', {
    id: `u${turn}`,
    role: 'user',
    content: [{ type: 'text', text: `问题 ${turn}` }],
    source: { kind: 'user' },
  })
  for (let step = 0; step < stepsPerTurn; step += 1) {
    session.append('step/start', { step })
    const callId = `c${turn}_${step}`
    session.append('assistant/message', {
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: `想 ${turn}.${step}` },
          { type: 'tool-call', id: callId, name: 'read', arguments: '{}' },
        ],
      },
    })
    session.append('tool/call', { callId, name: 'read', arguments: '{}' })
    session.append('tool/result', {
      message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: `结果 ${turn}.${step}` }] },
    })
    session.append('step/end', { step })
  }
  session.append('turn/end', { turn })
}

const run = () => listener({ agent: { session }, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [] }))

const stepsOnSurface = () => session.surface.nodes
  .map((seq) => session.eventAt(seq))
  .filter((event) => event.type === 'assistant/message').length

// 4 轮 × 10 步 = 40 步：head 2 轮 20 步 + tail 80 步 → 中间只剩 0 步，还不该裁。
for (let i = 0; i < 4; i += 1) addTurn(10)
await run()
assert.equal(session.surface.nodes.filter((seq) => session.eventAt(seq).type === 'user/message'
  && session.eventAt(seq).data.source?.kind === 'compact-checkpoint').length, 0, '不足 trimBatchSteps 不裁')

// 再补 10 轮 × 10 步 = 140 步：中间 60 步 ≥ 20，应该裁到「head 20 步 + 最近 80 步」。
for (let i = 0; i < 10; i += 1) addTurn(10)
await run()

const events = session.surface.nodes.map((seq) => session.eventAt(seq))
const checkpoints = events.filter((event) => event.type === 'user/message'
  && event.data.source?.kind === 'compact-checkpoint')
assert.equal(checkpoints.length, 1, 'exactly one checkpoint')
assert.equal(stepsOnSurface(), 100, 'kept head 20 steps + tail 80 steps')

const checkpointIndex = events.indexOf(checkpoints[0])
const after = events[checkpointIndex + 1]
assert.ok(after.type === 'assistant/message' || (after.type === 'user/message'
  && after.data.source?.kind === 'user'), 'kept region starts at a step or a whole turn question')

const text = checkpoints[0].data.content[0].text
assert.match(text, /最近的 80 步模型调用/)
assert.match(text, /表面还剩 100 步/)
assert.match(text, /中间 40 步 \/ 4 轮被折叠/)

// 表面结构不变式：tool/result 前面一定有属于它的 assistant tool-call。
const calls = new Set()
for (const event of events) {
  for (const block of event.data?.message?.content ?? []) {
    if (block?.type === 'tool-call') calls.add(block.id)
  }
  if (event.type === 'tool/result') {
    assert.ok(calls.has(event.data.message.toolCallId), `orphan tool/result ${event.data.message.toolCallId}`)
  }
}

// 再跑一次：中间 0 步，不应再裁。
const before = session.surface.nodes.length
await run()
assert.equal(session.surface.nodes.length, before, 'second pass must be a no-op')

console.log(`ok: step window — surface ${session.surface.nodes.length} nodes, ${stepsOnSurface()} steps (head 20 + tail 80), 1 checkpoint`)
