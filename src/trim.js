/**
 * whale-trim — 按「轮次 / 步数」裁剪 DSH 会话历史的预设插件。
 *
 * 策略（默认）：保留最早的 2 个人类提问轮 + 最近 18 个人类提问轮，
 * 中间的轮次在一次 `agent/pre-step`（第 1 步）里被折叠成**一条本地生成的
 * checkpoint 消息**。不调用模型、不做 LLM 总结 —— 摘要文本完全由本地代码产出。
 *
 * ⚠️ 轮 ≠ 步：一轮人类提问里可能跑几十上百步（step = 一次模型请求，
 * 含一圈工具调用）。QQ 长任务会话里 80 **轮** 动辄 80×10 步、上下文上百万
 * token，所以现在支持按**步**裁剪（tailSteps）：一步从它的 assistant/message
 * 节点开始，按步边界切永远落在工具调用对的前面，不会劈开 tool-call / tool-result。
 *
 * 为什么能这么做：session 的 surface 只支持两种表面操作 —— append 和
 * `{op:'replace', startSeq, endSeq}`；replace 之后被遮蔽的节点不再进入
 * deriveMessages()。官方 compaction 后端用同一个机制，只是它的摘要来自模型。
 * 本插件直接复用官方的事件形状：
 *
 *   compaction/start   {compactionId, turn}                     ← 事务开始（log-only）
 *   compaction/summary {compactionId, summary, shadowedRange,
 *                       shadowedSeqs, shadowedTokenCount,
 *                       provider:'history-window', model:'truncate-v1'}
 *                                                               ← shadow price（log-only）
 *   user/message       checkpoint 消息 + surfaceOp replace       ← 唯一真正改表面的事件
 *   compaction/end     {compactionId, turn[, error]}             ← 事务结束
 *
 * 这四条拼起来就是 token-meter 认的「shadow price + replace」协议，
 * 也是聊天界面认的「压缩标记」（不会把 checkpoint 当用户气泡显示）。
 *
 * 完全不 import 任何宿主包：只用 node 内置模块，事件形状手写。这样它不依赖
 * profile 的模块路由，装在任何 profile 下都能跑。
 *
 * 策略文件（改完下一轮生效，不用重启）：
 *   %DSH_HOME%\whale-trim.json          （默认；首次挂载时自动生成）
 *   可用 config.policyFile 或环境变量 DSH_WHALE_TRIM_POLICY 指到别处。
 *
 *   { "enabled": true, "headTurns": 2, "tailTurns": 0, "tailSteps": 80, "trimBatchSteps": 20 }
 *
 *   tailTurns > 0  保留最近 N 轮人类提问（老行为；tailTurns: 0 关闭）
 *   tailSteps > 0  保留最近 N 步模型调用（新；和 tailTurns 同时开时哪个留得少听哪个）
 *   trimBatch      轮数模式下中间攒够几轮才裁
 *   trimBatchSteps 步数模式下中间攒够几步才裁（0 = 回落到 trimBatch）
 *
 * @module dsh-whale-trim
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'whale-trim'

/** 插件内默认策略；策略文件与 config 覆盖它。 */
export const DEFAULTS = Object.freeze({
  enabled: true,
  /** 保留最早的人类轮数（system prompt 之外的上下文）。 */
  headTurns: 2,
  /**
   * 保留最近的人类轮数。老口径：一轮人类提问 = 一次 turn，里面可能几十步。
   * 0 = 关掉轮数窗口，只看 tailSteps。
   */
  tailTurns: 18,
  /** 保留最近的步数（step = 一次模型请求）。0 = 不做步数窗口。 */
  tailSteps: 0,
  /** 中间积攒到这么多轮才裁一次（轮数模式用；避免每一轮都产生一条压缩标记）。 */
  trimBatch: 3,
  /** 中间积攒到这么多步才裁一次（步数模式用；0 = 回落到 trimBatch）。 */
  trimBatchSteps: 12,
  /** checkpoint 文本里列出被删轮次的提问摘录。 */
  outline: true,
  outlinePerTurnChars: 80,
  outlineMaxChars: 4000,
  /** checkpoint 正文上限（字符）。 */
  maxCheckpointChars: 6000,
  /** 空字符串 = %DSH_HOME%/whale-trim.json */
  policyFile: '',
  /** 记一行诊断日志到 %DSH_HOME%/whale-trim.log。 */
  log: true,
  /** 只计算不解、把计划写进日志。 */
  dryRun: false,
})

export function apply(ctx, config) {
  const base = { ...DEFAULTS, ...(config ?? {}) }

  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    try {
      if (!signal?.aborted) trimStep(ctx, agent, base)
    } catch (error) {
      note(base, `trim failed: ${messageOf(error)}`)
    }
    return next()
  })

  // 手动裁剪命令（/trim）：不走 trimBatch 闸门，立刻按当前策略裁一次。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['commands'], (commandCtx) => {
      commandCtx.commands.register({
        name: 'trim',
        description: '手动立即裁剪一次会话历史（长聊版 whale-trim）',
        handler: ({ agent }) => manualTrim(commandCtx, agent, base),
      })
    })
  }

  note(base, `whale-trim mounted v${ownVersion()}`)
}

/** 本包版本，写进 mounted 日志——用来确认宿主加载的到底是哪一版（ESM 缓存很爱骗人）。 */
function ownVersion() {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    return JSON.parse(raw).version ?? '?'
  } catch {
    return '?'
  }
}

/* ------------------------------------------------------------------ 主流程 */

/**
 * 手动裁剪入口（/trim 命令）：无视 trimBatch / trimBatchSteps 闸门，立刻裁一次。
 * 返回 CommandResult 形状：{ kind: 'success' | 'error', text }。
 */
export function manualTrim(ctx, agent, base) {
  const session = agent?.session
  if (!session || typeof session.append !== 'function') {
    return { kind: 'error', text: '当前会话没有可裁剪的历史。' }
  }
  const policy = loadPolicy(base)
  if (!policy.enabled) return { kind: 'error', text: 'whale-trim 在策略里是关的（enabled: false）。' }
  if (policy.dryRun) return { kind: 'success', text: 'dryRun 开着：只记计划，没动会话。' }
  // 把闸门压到 1：只要窗口外还有 ≥1 步/轮就裁。
  const plan = planTrim(session, { ...policy, trimBatch: 1, trimBatchSteps: 1 })
  if (plan === null) return { kind: 'success', text: '没有可裁的：当前已经在窗口内。' }
  try {
    const result = commitTrim(ctx, session, plan, policy)
    note(policy, `manual trim ${result.omittedTurns} turns / ${result.omittedSteps} steps:`
      + ` shadowed ${plan.shadowedSeqs.length} surface nodes (seq ${plan.startSeq}..${plan.endSeq}),`
      + ` kept ${result.keptTurns} turns / ${result.keptSteps} steps,`
      + ` ~${result.shadowedTokenCount} tokens -> ${result.checkpointChars} char checkpoint`)
    return {
      kind: 'success',
      text: `已裁剪：${result.omittedTurns} 轮 / ${result.omittedSteps} 步（~${result.shadowedTokenCount} tokens），`
        + `现在剩 ${result.keptTurns} 轮 / ${result.keptSteps} 步。`,
    }
  } catch (error) {
    return { kind: 'error', text: `trim 失败：${messageOf(error)}` }
  }
}

function trimStep(ctx, agent, base) {
  const session = agent?.session
  if (!session || typeof session.append !== 'function') return

  const policy = loadPolicy(base)
  if (!policy.enabled) return

  const plan = planTrim(session, policy)
  if (plan === null) return
  if (policy.dryRun) {
    note(policy, `dryRun: would shadow seqs ${plan.shadowedSeqs[0]}..${plan.shadowedSeqs.at(-1)}`
      + ` (${plan.shadowedSeqs.length} nodes, ${plan.omittedTurns} turns / ${plan.omittedSteps} steps)`)
    return
  }

  const result = commitTrim(ctx, session, plan, policy)
  note(policy, `trimmed ${result.omittedTurns} turns / ${result.omittedSteps} steps:`
    + ` shadowed ${plan.shadowedSeqs.length} surface nodes (seq ${plan.startSeq}..${plan.endSeq}),`
    + ` kept ${result.keptTurns} turns / ${result.keptSteps} steps,`
    + ` ~${result.shadowedTokenCount} tokens -> ${result.checkpointChars} char checkpoint`)
}

/**
 * 计算一次裁剪计划；不需要裁剪时返回 null。
 *
 * 边界用 surface 节点定位，而不是 `turn/start` 的 seq 窗口：replace 之后
 * checkpoint 节点的 seq 很高、surface 位置却很靠前，按 seq 划窗会错位。
 *
 * 两种口径：
 *  - 轮数（tailTurns）：切在人类提问之间，一定不劈开 tool 配对，但一轮可能几十步；
 *  - 步数（tailSteps）：一步从它的 assistant/message 开始、以工具结果收尾，
 *    切在 assistant/message 前面同样不会劈开 tool-call / tool-result。
 * 两者同时开时取更早的边界（保留更少）。
 */
export function planTrim(session, policy) {
  const events = surfaceEvents(session)
  if (events.length < 4) return null

  const human = []
  const steps = []
  for (let index = 0; index < events.length; index += 1) {
    if (isHumanTurn(events[index])) human.push(index)
    if (events[index].type === 'assistant/message') steps.push(index)
  }

  const stepMode = policy.tailSteps > 0
  const turnMode = policy.tailTurns > 0
  if (!stepMode && !turnMode) return null

  // ── 可裁区起点（head）────────────────────────────────────────────
  // 轮数模式：保留最早的 headTurns 轮。
  // 步数模式：同样保留最早的 headTurns 轮，但当会话里连 headTurns 轮都不满时
  // （一轮人类提问跑了几百步的极端情况）没有 head 可留，直接退成硬窗口，
  // 从 system 之后开始裁——否则这种会话永远裁不动、必定爆窗。
  let startIdx
  if (stepMode) {
    startIdx = human.length > policy.headTurns ? human[policy.headTurns] : 1
  } else {
    startIdx = human[policy.headTurns]
    if (startIdx === undefined) return null
  }

  // 上一次裁剪留下的 checkpoint 不是「人类轮」（isHumanTurn 不认它），不专门
  // 吞掉就会一直卡在 surface 中间、每裁一次多一条。老版本（左扩所有非人类节点）
  // 在长会话里已经堆出过 108 条 checkpoint；这里把紧挨着的**一整串** checkpoint
  // 都并进来（replace 是连续区间），中间的 runtime-context / system 注入顺带一起。
  // 但左侧扫到人类提问、assistant/message 或 tool/result 就停：再往左吃就会
  // 拆开上一轮，甚至留下没有结果的 tool-call。
  let scan = startIdx - 1
  let earliestCheckpoint = -1
  while (scan > 0) {
    const event = events[scan]
    if (isHumanTurn(event) || event.type === 'assistant/message' || event.type === 'tool/result') break
    if (isCheckpoint(event)) earliestCheckpoint = scan
    scan -= 1
  }
  if (earliestCheckpoint > 0) startIdx = earliestCheckpoint
  // surface[0] 的 system prompt 受保护，不能从 0 开始遮蔽。
  if (startIdx < 1) startIdx = 1

  const boundaries = []
  if (stepMode && steps.length > 0) {
    const keep = Math.min(policy.tailSteps, steps.length)
    const stepBoundary = steps[steps.length - keep]
    // 先对齐到轮首；对齐完跟 head 撞上了（没空间）就退回步边界：拆一轮
    // 也比一直不裁、最后爆窗强。
    const aligned = alignToTurnStart(events, stepBoundary, startIdx)
    boundaries.push(aligned > startIdx ? aligned : stepBoundary)
  }
  if (turnMode && human.length > 0) {
    const keep = Math.min(policy.tailTurns, human.length)
    boundaries.push(human[human.length - keep])
  }
  if (boundaries.length === 0) return null
  const tailStart = Math.min(...boundaries)

  // 最后一个节点必须留在表面上：正在进行的这一步不能被折叠。
  const endIdx = Math.min(tailStart - 1, events.length - 1)
  if (endIdx < startIdx) return null

  const shadowedEvents = events.slice(startIdx, endIdx + 1)
  const shadowedSeqs = shadowedEvents.map((event) => event.seq)
  if (shadowedSeqs.length === 0) return null

  const omitted = shadowedEvents.filter((event) => isHumanTurn(event))
  const omittedSteps = shadowedEvents.filter((event) => event.type === 'assistant/message')

  // 攒够一批再裁：轮数模式看轮，步数模式看步。步数模式下一轮可能就几百步，
  // 所以不能再用轮数当闸门。
  const stepBatch = policy.trimBatchSteps > 0 ? policy.trimBatchSteps : policy.trimBatch
  if (stepMode && omittedSteps.length < stepBatch) return null
  if (!stepMode && omitted.length < policy.trimBatch) return null
  if (stepMode && omittedSteps.length === 0) return null

  return {
    startSeq: shadowedSeqs[0],
    endSeq: shadowedSeqs.at(-1),
    shadowedSeqs,
    shadowedEvents,
    omittedTurns: omitted.length,
    omittedSteps: omittedSteps.length,
    keptTurns: human.length - omitted.length,
    keptSteps: steps.length - omittedSteps.length,
    omittedPrompts: omitted.map((event) => promptLine(event)),
  }
}

/**
 * 步边界往前对齐到它所在轮的人类提问：宁可多留半步（这一轮在边界前已跑的步数），
 * 也不要把一轮拆开——让模型看到某轮的答案却看不到问题、或者看到问题却看不到答案，
 * 都会把它搞糊涂。找不到人类提问就退回步边界本身（assistant/message 开头，
 * 工具调用对一样是完整的）；撞到上一条 checkpoint 就把它留在被裁区间里。
 */
function alignToTurnStart(events, stepStart, floor) {
  for (let index = stepStart - 1; index >= floor; index -= 1) {
    if (isHumanTurn(events[index])) return index
    if (isCheckpoint(events[index])) return index + 1
  }
  return stepStart
}

function commitTrim(ctx, session, plan, policy) {
  const compactionId = `history-window-${randomUUID()}`
  const turn = openTurn(session)
  const text = checkpointText(plan, policy)
  const shadowedTokenCount = shadowedTokens(ctx, plan.shadowedEvents)
  const content = [{ type: 'text', text }]

  const startEvent = session.append('compaction/start', { compactionId, turn })

  let summaryEvent
  try {
    summaryEvent = session.append('compaction/summary', {
      compactionId,
      summary: content,
      shadowedRange: { start: plan.startSeq, end: plan.endSeq },
      shadowedSeqs: plan.shadowedSeqs,
      shadowedTokenCount,
      provider: 'history-window',
      model: 'truncate-v1',
    })

    session.append('user/message', {
      id: randomUUID(),
      role: 'user',
      content,
      source: { kind: 'compact-checkpoint', compactionId },
    }, {
      surfaceOp: { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq },
      sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...plan.shadowedSeqs],
    })
  } catch (error) {
    // 事务已经起了个头：必须补一条带 error 的 end，否则日志里留下一个
    // 永远不会关闭的 compaction 锁（官方后端同样这样收尾）。
    try {
      session.append('compaction/end', { compactionId, turn, error: messageOf(error) })
    } catch { /* 已经写不进日志了，交给上层 log */ }
    throw error
  }

  session.append('compaction/end', { compactionId, turn })
  return {
    omittedTurns: plan.omittedTurns,
    omittedSteps: plan.omittedSteps,
    keptTurns: plan.keptTurns,
    keptSteps: plan.keptSteps,
    shadowedTokenCount,
    checkpointChars: text.length,
  }
}

/* -------------------------------------------------------------- 会话读取 */

function surfaceEvents(session) {
  const nodes = session.surface?.nodes
  if (!nodes) return []
  const events = []
  for (const seq of nodes) {
    const event = session.eventAt(seq)
    if (event) events.push(event)
  }
  return events
}

/**
 * 人类自己打的字：user/message，来源是 `'user'`（Web / CLI），或 QQ 通道的
 * `'plugin:dsh-onebot'`（群聊、私聊都由 onebot 插件写进会话）。
 *
 * 以前只认 `'user'`，于是 QQ 会话在裁剪器眼里「一句人话都没有」——轮次统计全错。
 * 不能放宽成所有 `plugin:` 前缀：`plugin:openviking-memory` 这类是上下文注入。
 */
function isHumanTurn(event) {
  if (event.type !== 'user/message') return false
  const kind = event.data?.source?.kind
  if (typeof kind !== 'string' || kind === '') return false
  if (kind === 'user') return true
  return kind.startsWith('plugin:dsh-onebot')
}

/** 本插件上一次裁剪留下的 checkpoint（不是人类轮，也不是模型的一步）。 */
function isCheckpoint(event) {
  return event.type === 'user/message' && event.data?.source?.kind === 'compact-checkpoint'
}

// onebot 原文：`[16:41 测试用户(1234567890)] <user_message qq="…" nickname="测试用户">\n正文\n</user_message>`
// 前缀前还可能叠回复闸的 `[受限用户:仅问答]`。checkpoint 里只要正文。
function stripOnebotEnvelope(text) {
  const s = String(text ?? '')
  if (!/<user_message\b/i.test(s) && !/^\s*\[[^\]\n]*\]/.test(s)) return s
  return s
    .replace(/<\/?user_message\b[^>]*>/gi, ' ')
    .replace(/^\s*(?:\[[^\]\n]*\]\s*)+/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 当前还开着的 turn 编号；没有（两次 turn 之间）返回 null。 */
function openTurn(session) {
  let lastStart
  let lastEndSeq = -1
  const last = session.seq ?? 0
  for (let seq = 0; seq < last; seq += 1) {
    const event = session.eventAt(seq)
    if (!event) continue
    if (event.type === 'turn/start') lastStart = { seq, turn: event.data?.turn }
    else if (event.type === 'turn/end') lastEndSeq = seq
  }
  if (!lastStart) return null
  return lastStart.seq > lastEndSeq ? lastStart.turn : null
}

function promptOf(event) {
  const blocks = Array.isArray(event.data?.content) ? event.data.content : []
  const parts = []
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block?.type === 'image') parts.push('[图片]')
    else if (block?.type === 'file' || block?.type === 'document') parts.push('[文件]')
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

/** 会话里的某句人话 → checkpoint 里的一行（剥掉 onebot 包装）。 */
function promptLine(event) {
  return stripOnebotEnvelope(promptOf(event))
}

function shadowedTokens(ctx, events) {
  const meter = typeof ctx?.get === 'function' ? ctx.get('tokenMeter') : undefined
  let total = 0
  for (const event of events) {
    const message = event.data?.message
    if (message === undefined) continue
    if (meter && typeof meter.estimateMessage === 'function') {
      try {
        total += meter.estimateMessage(message)
        continue
      } catch { /* 退回字符估算 */ }
    }
    total += roughTokens(textOf(message))
  }
  return total
}

function textOf(message) {
  if (typeof message === 'string') return message
  const parts = []
  for (const block of message?.content ?? []) {
    if (typeof block?.text === 'string') parts.push(block.text)
  }
  return parts.join(' ')
}

function roughTokens(text) {
  return Math.ceil(text.length / 3)
}

/* ------------------------------------------------------------- checkpoint */

function checkpointText(plan, policy) {
  const lines = []
  lines.push('［历史裁剪 checkpoint］中间这段对话已经被本地代码直接删除，不是模型总结出来的。'
    + '被删掉的内容不会再出现在上下文里。')
  const head = policy.headTurns
  if (policy.tailSteps > 0) {
    lines.push(`保留：最早的 ${head} 轮 + 最近的 ${policy.tailSteps} 步模型调用`
      + `（现在表面还剩 ${plan.keptSteps} 步 / ${plan.keptTurns} 轮人类提问）；`
      + `中间 ${plan.omittedSteps} 步 / ${plan.omittedTurns} 轮被折叠成这条消息。`)
  } else {
    lines.push(`保留：最早的 ${head} 轮 + 最近的 ${policy.tailTurns} 轮人类提问；`
      + `中间 ${plan.omittedSteps} 步 / ${plan.omittedTurns} 轮被折叠成这条消息。`)
  }
  if (policy.outline && plan.omittedPrompts.length > 0) {
    lines.push('')
    lines.push('被删轮次的提问（节选）：')
    let used = 0
    for (let index = 0; index < plan.omittedPrompts.length; index += 1) {
      const prompt = plan.omittedPrompts[index]
      const body = prompt.length > policy.outlinePerTurnChars
        ? `${prompt.slice(0, policy.outlinePerTurnChars)}…`
        : prompt
      const line = `${index + 1}. ${body || '（无文字内容）'}`
      if (used + line.length > policy.outlineMaxChars) {
        lines.push(`…（还有 ${plan.omittedPrompts.length - index} 轮，略）`)
        break
      }
      used += line.length + 1
      lines.push(line)
    }
  }
  lines.push('')
  lines.push('需要旧内容时自己去翻，别拿“那段被裁掉了”当借口、也不要让本人重讲：'
    + '先翻记忆本（固定记忆 / 滚动摘要 / archive\\v3 按日期归档），'
    + '再用 search_context 搜压缩摘要、decompress 还原原始对话，'
    + '还不够就解压会话原文 sessions\\<工作目录>\\<会话>\\session.v4.jsonl.zstd 全文 grep。'
    + '翻到了就说清是从哪儿翻的；确实哪儿都没有，再说自己记不清。')
  const text = lines.join('\n')
  return text.length > policy.maxCheckpointChars
    ? `${text.slice(0, policy.maxCheckpointChars)}\n…（截断）`
    : text
}

/* ---------------------------------------------------------------- 策略文件 */

const policyCache = new Map()

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function policyPath(base) {
  if (typeof base.policyFile === 'string' && base.policyFile.length > 0) return base.policyFile
  if (typeof process.env.DSH_WHALE_TRIM_POLICY === 'string' && process.env.DSH_WHALE_TRIM_POLICY.length > 0) {
    return process.env.DSH_WHALE_TRIM_POLICY
  }
  return join(dshHome(), 'whale-trim.json')
}

function loadPolicy(base) {
  const file = policyPath(base)
  let mtime = -1
  try {
    mtime = statSync(file).mtimeMs
  } catch { /* 文件不存在：用默认值，并尝试生成一份 */ }

  const cached = policyCache.get(file)
  if (cached && cached.mtime === mtime) return cached.policy

  let fromFile = {}
  if (mtime >= 0) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) fromFile = parsed
    } catch (error) {
      // 文件写坏了就用上一份好的（或默认值），不要因此打断对话。
      note(base, `policy file ${file} is unreadable: ${messageOf(error)}; keeping previous policy`)
      if (cached) {
        // 记住这次的 mtime，否则每个 step 都会重复读、重复写日志。
        policyCache.set(file, { mtime, policy: cached.policy })
        return cached.policy
      }
    }
  } else {
    writeDefaultPolicy(file, base)
  }

  const policy = normalize({ ...base, ...fromFile })
  policyCache.set(file, { mtime, policy })
  return policy
}

function writeDefaultPolicy(file, base) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify({
      enabled: base.enabled,
      headTurns: base.headTurns,
      tailTurns: base.tailTurns,
      tailSteps: base.tailSteps,
      trimBatch: base.trimBatch,
      trimBatchSteps: base.trimBatchSteps,
    }, null, 2)}\n`, 'utf8')
  } catch { /* 只读家目录也不影响默认值生效 */ }
}

function normalize(policy) {
  const int = (value, fallback, min, max) => {
    const number = Math.trunc(Number(value))
    if (!Number.isFinite(number)) return fallback
    return Math.min(max, Math.max(min, number))
  }
  return {
    ...policy,
    enabled: policy.enabled !== false,
    headTurns: int(policy.headTurns, DEFAULTS.headTurns, 0, 1_000),
    // 0 = 关掉这一种窗口（轮/步至少得开一个，否则 planTrim 直接不裁）。
    tailTurns: int(policy.tailTurns, DEFAULTS.tailTurns, 0, 10_000),
    tailSteps: int(policy.tailSteps, DEFAULTS.tailSteps, 0, 100_000),
    trimBatch: int(policy.trimBatch, DEFAULTS.trimBatch, 1, 10_000),
    trimBatchSteps: int(policy.trimBatchSteps, DEFAULTS.trimBatchSteps, 0, 100_000),
    outlinePerTurnChars: int(policy.outlinePerTurnChars, DEFAULTS.outlinePerTurnChars, 0, 4_000),
    outlineMaxChars: int(policy.outlineMaxChars, DEFAULTS.outlineMaxChars, 0, 40_000),
    maxCheckpointChars: int(policy.maxCheckpointChars, DEFAULTS.maxCheckpointChars, 200, 60_000),
  }
}

/* ------------------------------------------------------------------- 日志 */

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function note(policy, line) {
  if (policy.log === false) return
  try {
    const file = join(dshHome(), 'whale-trim.log')
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${localStamp()} ${line}\n`, 'utf8')
  } catch { /* 日志写不了就算了 */ }
}

/**
 * 本地时间 `YYYY-MM-DD HH:mm:ss`。
 * 别用 toISOString() —— 那个是 UTC，日志时间会比墙上的钟少 8 小时。
 */
function localStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  const d = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  const t = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  return `${d} ${t}`
}
