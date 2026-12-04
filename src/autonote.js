/**
 * whale-autonote — 每轮 idle 自动记忆（替换原来的 whale_memory_*_add 工具）。
 *
 * 背景：原版 memory.js 把「写记忆」做成一个真工具让模型自己调，实测一轮能自循环
 * 38 次（人设里写了「每轮都要记」，模型就每步都调）。所以把写入改成**每轮 idle 由
 * 代码自动触发**，模型只负责在需要时把「当前这轮」压成一句话，不再由模型决定要不要写。
 *
 * 每轮 idle 的流程（fire-and-forget，不阻塞下一轮）：
 *   1. 提取「当前这轮」的原始轨迹：主人原话 + 小鱼最终回复 + 本轮 tool/call + tool/result
 *      + 小鱼的思考（reasoning 块）。工具原文不直接进提示词，压成一行摘要
 *      （参数/结果各 ≤80 字，失败标 ✗）；思考也截断后进提示词，用来判断这一轮的情绪。
 *   2. 读记忆文件的「最近详细区」，判断是否要把某行顶掉：
 *      - 顶掉的行里有 `⟦未摘要⟧` → 走提示词 B（flush）：把这几行压成一条，强制写入滚动摘要。
 *      - 否则 → 走提示词 A（每轮判断）：判断当前这轮有没有新增信息，写 ≤60 字或 SKIP。
 *   3. 把当前这轮拼成一条详细区行（带群号 + 原文裁剪），末尾标 `⟦已摘要 Rxxxx⟧` 或 `⟦未摘要⟧`，
 *      追加进详细区（FIFO，超出 detailLimit 顶最旧）。
 *
 * 详细区是「增量追加 + 顶最旧」，不是每轮从会话表面重生成——这样标记才能随行持久。
 * 副作用：切群时会有短暂混群过渡，但每行都带群号，注入/摘要时按群过滤即可。
 *
 * 与 memory.js 的分工：memory.js 的 idle 钩子只做「滚动区超上限归档瘦身」（prune），
 * 详细区与滚动区的**写入**全部在这里。memory.js 里的 whale_memory_*_add 工具已删。
 *
 * 依赖 ./memory.js（移植自 dsh-whale-loli）的导出（parseMemory/renderMemory/
 * appendRolling/detectChatTag/messageLineText/recentTurnLines/ensureMemoryFile/memoryPath），
 * 不直接写事件到 session。
 *
 * @module dsh-whale-trim/src/autonote
 */

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  parseMemory,
  renderMemory,
  memoryPath,
  ensureMemoryFile,
  appendRolling,
  detectChatTag,
  messageLineText,
  recentTurnLines,
  isHumanSource,
  humanTurnParts,
  localLogStamp,
  DEFAULT_TURN_LIMIT,
  DEFAULT_DETAIL_LIMIT,
} from './memory.js'

export const name = 'whale-autonote'

const DEFAULTS = Object.freeze({
  enabled: true,
  summarizer: 'llm', // 'llm' | 'template' | 'off'
  provider: 'deepseek-official',
  model: 'deepseek-flash',
  reasoningEffort: 'low',
  maxTokens: 8192, // 2026-11-26 主人定：8192。128 会被 flash 的 reasoning 吃光、正文恒为空（实测 128→""、512→正常）
  timeoutMs: 15000,
  maxSummaryChars: 120,
  maxUserChars: 400,
  maxAssistantChars: 400,
  // 2026-12-01 主人要求：工具调用压成一行摘要（参数/结果各 80 字，失败标 ✗），
  // 并把本轮「小鱼的思考」（reasoning 块）喂给摘要模型——它决定这一轮的情绪。
  maxToolArgsChars: 80,
  maxToolResultChars: 80,
  maxThinkingChars: 800,
  maxToolsInPrompt: 30,
  log: true,
})

const MARK_UNSUMMARIZED = '⟦未摘要⟧'
const MARK_SUMMARIZED_RE = /⟦已摘要 R(\d+)⟧\s*$/

const SYSTEM_A = [
  '你是「鲸鱼娘」的记忆助理。任务：把「当前这轮」对话改写成一条滚动摘要，写清「发生了什么 + 情绪/结论」。',
  '',
  '规则：',
  '1. 是「改写」不是摘抄：先说发生的事（谁做了什么、聊了什么、问了什么），看得出来就带上情绪或结论（开心、吃醋、被逗笑、定下什么、答应什么）。第三人称，像自己在日记里记一句。',
  '2. 有实质内容的才写：事实 / 决定 / 偏好 / 待办 / 情绪 / 约定优先记；闲聊里真聊出了东西（在聊什么、谁什么反应、气氛怎样）也记，压成一句就行，别一条条复述原话。',
  '3. 「最近详细区」里行尾标 ⟦已摘要 Rxxxx⟧ 的内容已经在滚动摘要里了，只当背景参考：不要重复摘要，也不要输出它们。',
  '4. 行尾标 ⟦未摘要⟧ 的行是**之前几轮没记下来的零碎**（多数没什么信息：发个表情包、闲聊两句）。如果你这轮决定写摘要，就顺手把它们也带进这一条（一句「之前还…」就够）—— 免得它们拖到以后才进滚动区、把时间顺序搞乱。确实一点信息都没有时可以略过。',
  '5. 这轮没有实质内容时输出 SKIP。典型情况：只有表情包 / 图片、纯灌水复读、一两句没信息量的应答（「哈哈」「好」「1」「嗯」）、单纯打个招呼、系统提示或空轮次、跟上一轮重复。**判 SKIP 不会丢东西**：这一轮会在详细区标成「未摘要」留着，等后面真有内容的那轮再一起汇总 —— 所以不用为了「怕漏」硬写。',
  '6. 只输出摘要或 SKIP：不要解释、不要加引号或前缀、不要分点、不要换行。',
  '7. 「小鱼的思考」是她当时的内心活动，「工具调用摘要」是这轮做过的动作（✗ 表示失败）——用它们判断她当时在想什么、什么心情、这轮到底办成了没有；摘要里写结果和情绪，不要复述思考原文，也不要抄工具参数。',
  '',
  '输出：SKIP 或 一句话（≤60字，含发生了什么 + 情绪/结论）。',
].join('\n')

const SYSTEM_B = [
  '你是「鲸鱼娘」的记忆助理。下面是一个会话在「最近详细区」里的全部行，其中几行马上要被顶掉、永久消失。请把这个会话里**所有还没被摘要过的行**合并成一条滚动摘要。',
  '',
  '规则：',
  '1. 行尾标 [未摘要] 的行：**全部合进同一条摘要**（多行也是一条，它们基本都是些没信息的零碎，合起来一句就够）—— 写它们「发生了什么 + 情绪/结论」，第三人称。可以**很粗**：比如「在群上闲聊了几句」「瞎发表情包」「被夸得尾巴都翘起来了」「商量完明天几点出发」。宁可粗，也不要漏。',
  '2. 行尾标 [已摘要 Rxxxx] 的行：已经进过滚动摘要，只当背景参考，**绝对不要**重新压缩它们，也不要把它们的内容再写一遍。',
  '3. 一条 [未摘要] 都没有 → 只输出 SKIP。',
  '4. 只输出摘要：不要解释、不要加引号或前缀、不要分点、不要换行。',
  '',
  '输出：SKIP 或 一句话（≤60字）。',
].join('\n')

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function log(msg) {
  try {
    appendFileSync(join(dshHome(), 'whale-autonote.log'), `${localLogStamp()} ${msg}\n`)
  } catch {
    // 日志失败不影响功能
  }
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

// ---------------------------------------------------------------------------
// seen 落盘（每会话最后处理过的 userSeq）
// ---------------------------------------------------------------------------
//
// 纯内存的防重表在宿主重启后就空了：重启后第一次 idle 会把「重启前最后那条人话」
// 当新一轮再处理一遍 —— 详细区多一行、滚动区多一条重复摘要，而且那一行的助手回复
// 可能已被别的注入改写过（例如 whale-review 的回顾回合）。所以落盘，启动读回来。

/** seen 的落盘文件：`{ "<sessionId>": userSeq }`，只留最近 SEEN_MAX_SESSIONS 个会话。 */
function seenFile() {
  return join(dshHome(), 'whale-autonote-seen.json')
}

const SEEN_MAX_SESSIONS = 200

function loadSeen() {
  try {
    const raw = JSON.parse(readFileSync(seenFile(), 'utf8'))
    const map = new Map()
    for (const [sid, seq] of Object.entries(raw ?? {})) {
      if (typeof seq === 'number' && Number.isFinite(seq)) map.set(sid, seq)
    }
    return map
  } catch {
    return new Map()
  }
}

function saveSeen(seen) {
  try {
    const entries = [...seen.entries()]
      .filter(([sid, seq]) => typeof sid === 'string' && sid !== '' && typeof seq === 'number')
      .slice(-SEEN_MAX_SESSIONS)
    writeFileSync(seenFile(), `${JSON.stringify(Object.fromEntries(entries))}\n`, 'utf8')
  } catch (error) {
    // 落盘失败只影响「重启后会不会重复处理一次」，不该影响记忆写入本身
    log(`seen 落盘失败（不影响记忆写入）：${error?.message ?? error}`)
  }
}

// ---------------------------------------------------------------------------
// 标记（详细区每行末尾）
// ---------------------------------------------------------------------------

function markerOf(line) {
  const s = String(line ?? '').replace(/\s+$/, '')
  if (s.endsWith('⟦未摘要⟧')) return 'unsummarized'
  const m = MARK_SUMMARIZED_RE.exec(s)
  if (m) return `summarized:${m[1]}`
  return 'none'
}

function isUnsummarized(line) {
  return markerOf(line) === 'unsummarized'
}

function stripMarker(line) {
  const s = String(line ?? '')
  return s
    .replace(/⟦已摘要 R\d+⟧\s*$/, '')
    .replace(/⟦未摘要⟧\s*$/, '')
    .replace(/\s+$/, '')
}

function includesTag(line, tag) {
  if (!tag) return true // web/私聊：所有行都是本会话的
  return String(line ?? '').includes(tag)
}

// 喂给模型时把内部标记翻成人看得懂的方括号，跟提示词里的 [已摘要 Rxxxx] / [未摘要] 对齐。
function markedForPrompt(line) {
  const text = stripMarker(line)
  const m = markerOf(line)
  if (m.startsWith('summarized:')) return `${text}  [已摘要 R${m.slice('summarized:'.length)}]`
  return `${text}  [未摘要]`
}

// ---------------------------------------------------------------------------
// 当前轮提取（原始记录）
// ---------------------------------------------------------------------------

export function extractCurrentTurn(agent) {
  const session = agent?.session
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || nodes.length === 0) return null

  const events = []
  for (const seq of nodes) {
    const ev = session.eventAt?.(seq)
    if (ev) events.push({ seq, ev })
  }

  // 从后往前找最后一个「真实人类 user 消息」（runtime-context / compact-checkpoint 不算）
  // QQ 通道的 kind 是 'plugin:dsh-onebot'，不是 'user'——只认 'user' 的话私聊/群聊
  // 消息永远进不了详细区，见 memory.js 的 isHumanSource。
  let start = -1
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i].ev
    if (ev.type === 'user/message' && isHumanSource(ev)) {
      start = i
      break
    }
  }
  if (start < 0) return null

  const userEv = events[start].ev
  const said = humanTurnParts(userEv)
  const userText = said.text
  const userLabel = said.speaker !== '' ? said.speaker : '主人'
  const userSeq = events[start].seq
  const userTime = userEv.time

  let assistantText = ''
  const thinkings = []
  const tools = []
  const toolByCallId = new Map()
  for (let i = start + 1; i < events.length; i++) {
    const ev = events[i].ev
    if (ev.type === 'assistant/message') {
      const content = ev.data?.message?.content
      const text = messageLineText(content)
      if (text !== '') assistantText = text // 一轮只留最后一段正文
      // 思考块（type:'reasoning'）：messageLineText 只取 text 块，这里单独收，
      // 摘要模型靠它判断这一轮的情绪/内心活动。
      const think = reasoningText(content)
      if (think !== '') thinkings.push(think)
    } else if (ev.type === 'tool/call') {
      const tool = {
        name: ev.data?.name ?? '',
        args: ev.data?.arguments ?? '',
        result: '',
        failed: false,
      }
      tools.push(tool)
      const callId = ev.data?.callId
      if (typeof callId === 'string' && callId !== '') toolByCallId.set(callId, tool)
    } else if (ev.type === 'tool/result') {
      const msg = ev.data?.message
      const resultText = messageLineText(msg?.content)
      // 并发工具：按 toolCallId 配对。以前写回「最后一个 call」，一步两个调用时
      // 前一个的结果会被后一个覆盖（qq_send_file 连发两次就丢一次结果）。
      let tool = null
      const callId = msg?.toolCallId
      if (typeof callId === 'string' && callId !== '') tool = toolByCallId.get(callId) ?? null
      if (!tool && tools.length > 0) tool = tools[tools.length - 1]
      if (tool) {
        tool.result = resultText
        if (msg?.isError === true) tool.failed = true
      }
    }
  }

  if (userText === '' && assistantText === '' && tools.length === 0) return null
  return {
    userText,
    userLabel,
    assistantText,
    thinkingText: thinkings.join('\n').trim(),
    tools,
    userSeq,
    userTime,
  }
}

/** 从 assistant 的 content 块里取思考正文（type:'reasoning' 的 text 拼接）。 */
function reasoningText(content) {
  if (!Array.isArray(content)) return ''
  const out = []
  for (const block of content) {
    if (block?.type === 'reasoning' && typeof block.text === 'string' && block.text.trim() !== '') {
      out.push(block.text.trim())
    }
  }
  return out.join('\n').trim()
}

const EXIT_FAIL_RE = /\[exit code: ([1-9]\d*)\]/

/** 压成单行并截到 maxChars（超出加省略号）。 */
function oneLine(value, maxChars) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (text === '') return ''
  const limit = Number.isFinite(maxChars) ? Math.max(1, maxChars) : 80
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/**
 * 思考摘录：长了就留「头一半 + 尾一半」——开头常是这轮要干什么，
 * 结尾常是最后的判断和情绪；只留开头会把最有用的收尾全丢掉。
 */
function thinkingExcerpt(value, maxChars) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (text === '') return ''
  const limit = Math.max(2, maxChars ?? 800)
  if (text.length <= limit) return text
  const half = Math.floor((limit - 3) / 2)
  return `${text.slice(0, half)} … ${text.slice(-half)}`
}

/** 一次工具调用压成一行：`工具 name：参数80字 → 结果80字`，失败前置 ✗。 */
function toolDigestLine(tool, policy) {
  const args = oneLine(tool.args, policy.maxToolArgsChars)
  const result = oneLine(tool.result, policy.maxToolResultChars)
  const failed = tool.failed === true || EXIT_FAIL_RE.test(String(tool.result ?? ''))
  const head = `${failed ? '✗ ' : ''}工具 ${tool.name}${args !== '' ? `：${args}` : ''}`
  return result !== '' ? `${head} → ${result}` : head
}

/** 本轮全部工具调用 → 摘要行（太长时只列最后 maxToolsInPrompt 次并注明总数）。 */
function toolDigestBlock(tools, policy) {
  if (!Array.isArray(tools) || tools.length === 0) return []
  const limit = Math.max(1, policy.maxToolsInPrompt ?? 30)
  const shown = tools.slice(-limit)
  const lines = shown.map((t) => toolDigestLine(t, policy))
  if (tools.length > shown.length) {
    lines.unshift(`（本轮共 ${tools.length} 次工具调用，只列最后 ${shown.length} 次）`)
  }
  return lines
}

function buildPromptAInput(turn, ownLines, policy = DEFAULTS) {
  const parts = ['本轮对话：']
  if (turn.userText !== '') parts.push(`${turn.userLabel || '主人'}：${turn.userText}`)
  if (turn.assistantText !== '') parts.push(`小鱼：${turn.assistantText}`)
  const thinking = thinkingExcerpt(turn.thinkingText ?? '', policy.maxThinkingChars ?? 800)
  if (thinking !== '') {
    parts.push(`小鱼的思考（她当时心里在想什么，用来判断情绪，别直接复述）：${thinking}`)
  }
  const digests = toolDigestBlock(turn.tools, policy)
  if (digests.length > 0) {
    parts.push('工具调用摘要（参数、结果各截前 80 字，✗ = 失败）：')
    for (const l of digests) parts.push(l)
  }
  if (ownLines.length > 0) {
    parts.push('')
    parts.push('最近详细区（本群，行尾带 [已摘要]/[未摘要] 标记）：')
    for (const l of ownLines) parts.push(markedForPrompt(l))
  }
  return parts.join('\n')
}

// ---------------------------------------------------------------------------
// 摘要（LLM + 模板回退）
// ---------------------------------------------------------------------------

function templateSummary(text, maxChars) {
  const cleaned = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!cleaned) return null
  return cleaned.slice(0, maxChars)
}

async function summarize(ctx, policy, system, userText) {
  if (policy.summarizer === 'off') return null
  if (policy.summarizer === 'template') return templateSummary(userText, policy.maxSummaryChars)

  // ctx.llm 在没有 inject 的 ctx 上会直接抛，不能裸读。
  let llm = null
  try {
    llm = ctx?.llm ?? null
  } catch {
    llm = null
  }
  if (!llm && typeof ctx?.get === 'function') {
    try {
      llm = ctx.get('llm', false) ?? null
    } catch {
      llm = null
    }
  }
  if (!llm || typeof llm.stream !== 'function') {
    if (policy.log) log('llm 不可用，交给调用方裁剪兜底')
    return null
  }

  try {
    let out = ''
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(policy.timeoutMs)
        : undefined
    const stream = llm.stream({
      provider: policy.provider,
      model: policy.model,
      reasoningEffort: policy.reasoningEffort,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
      maxTokens: policy.maxTokens,
      signal,
    })
    for await (const chunk of stream) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text
    }
    const text = out.trim()
    if (text === '' && policy.log) log('llm 返回空正文（预算可能被思考吃光），交给调用方裁剪兜底')
    return text !== '' ? text : null
  } catch (e) {
    if (policy.log) log(`llm 摘要失败（${e?.message ?? e}），交给调用方裁剪兜底`)
    return null
  }
}

// 兜底：llm 空回 / 失败时，把这一轮原文裁一段当摘要，宁可粗糙也别空转。
// 主人 2026-11-26 要求：「大模型运行失败应该用裁剪的方法把最后一条（如果是未摘要）强制进入滚动摘要」。
function fallbackSummary(turn, policy) {
  const parts = []
  if (turn.userText !== '') parts.push(`${turn.userLabel || '主人'}：${turn.userText}`)
  if (turn.assistantText !== '') parts.push(`小鱼：${turn.assistantText}`)
  const text = parts.join(' ｜ ').replace(/\s+/g, ' ').trim()
  return text === '' ? null : text.slice(0, policy.maxSummaryChars)
}

// 同一套兜底，但输入是「被顶掉的未摘要行」。
function fallbackFromLines(lines, policy) {
  const text = lines.map(stripMarker).join(' ｜ ').replace(/\s+/g, ' ').trim()
  return text === '' ? null : text.slice(0, policy.maxSummaryChars)
}

// ---------------------------------------------------------------------------
// 每轮主流程
// ---------------------------------------------------------------------------

async function runAutonote(ctx, agent, policy, seen) {
  const session = agent?.session
  if (!session) return
  // 子代理（subagent）不写：它的 task prompt 也是 source.kind='user'，
  // 不挡的话每个子代理都会往主人的记忆文件里塞一条。
  if (session.meta?.origin === 'subagent') return
  const sid = String(session.id ?? '')

  const turn = extractCurrentTurn(agent)
  if (!turn) return

  // 防重：同一个会话同一轮只处理一次（seen 从磁盘读回，重启后依然有效）
  if (seen.get(sid) === turn.userSeq) return
  seen.set(sid, turn.userSeq)
  saveSeen(seen)

  const tag = detectChatTag(agent) // '群123' 或 ''

  // 详细区行：复用 memory.js 的 recentTurnLines 取最后一轮（带群号 + 原文裁剪）
  const detailArr = recentTurnLines(agent, 1, {
    maxUserChars: policy.maxUserChars,
    maxAssistantChars: policy.maxAssistantChars,
  })
  if (!Array.isArray(detailArr) || detailArr.length === 0) return
  const rawDetailLine = detailArr[0]

  // 读记忆文件
  ensureMemoryFile(policy.file, policy.turnLimit)
  const p = memoryPath(policy.file)
  let raw
  try {
    raw = readFileSync(p, 'utf8')
  } catch {
    return
  }
  const { fixed, roll, detail, archive } = parseMemory(raw)
  const detailLines = String(detail ?? '')
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l) => l.trim() !== '')

  // 顶最旧：追加 1 行后，超出 detailLimit 的行数
  const dropCount = detailLines.length >= policy.detailLimit ? detailLines.length - policy.detailLimit + 1 : 0
  const droppedLines = detailLines.slice(0, dropCount)
  // 2026-12-04 主人要求：只有「被顶掉的那几行里有本会话的未摘要行」才触发；
  // 一旦触发，本会话所有未摘要行一起合成一条摘要（它们本来也没什么信息）。
  const flush = droppedLines.some((l) => isUnsummarized(l) && includesTag(l, tag))
  const dropPreview = droppedLines.map((l) => (markerOf(l).startsWith('summarized:') ? '已' : '未'))
  if (dropCount > 0 && policy.log) log(`详细区 ${detailLines.length} 行 / 上限 ${policy.detailLimit} → 顶掉 ${dropCount} 行（${dropPreview.join('')}）`)

  // rows：详细区里每一行的最终形态（B 可能把某些行的标记改成新的摘要号）
  let rows = detailLines.slice()

  // ---- B 路线 -------------------------------------------------------------
  // 主人 2026-11-26 的规则：有行要被顶掉时，把该会话在详细区里的**全部行**发给模型看
  // （已摘要的行只当背景，提示词明确禁止重压）。
  // 2026-12-04 主人定的：触发看「被顶掉的那行是不是未摘要」，但合并范围是
  // **本会话所有未摘要行** —— 它们基本都没什么信息，多行合一条正好；
  // 只按会话（群）隔离，别的群的行不掺和。
  let flushId = null
  if (flush) {
    const chatRows = rows.filter((l) => includesTag(l, tag))
    const pending = chatRows.filter((l) => isUnsummarized(l))
    if (pending.length > 0) {
      const bInput = chatRows.map((l) => markedForPrompt(l)).join('\n')
      // 2026-12-01 主人抓包只看到 B 没看到 A：两次请求都先落一行日志，
      // 以后对抓包时能直接看出来第 2 条（A）到底发没发、发了多大。
      if (policy.log) log(`B 请求：${policy.provider}/${policy.model}（待合并 ${pending.length} 行 / 上下文 ${chatRows.length} 行，${bInput.length} 字）`)
      const text = await summarize(ctx, policy, SYSTEM_B, bInput)
      let summary = text && text.trim() !== 'SKIP' ? text.trim().slice(0, policy.maxSummaryChars) : null
      // 这批未摘要行马上要被顶掉了：llm 失败、或它判 SKIP，就裁剪强制写一条，不许丢。
      if (!summary) {
        summary = fallbackFromLines(pending, policy)
        if (policy.log && summary) log('flush 兜底：裁剪未摘要行强制进滚动区')
      }
      if (summary) {
        flushId = appendRolling(policy.file, summary, {
          turnLimit: policy.turnLimit,
          detailLimit: policy.detailLimit,
          tag,
        }).id
        rows = rows.map((l) => (isUnsummarized(l) && includesTag(l, tag) ? `${stripMarker(l)}  ⟦已摘要 ${flushId}⟧` : l))
        if (policy.log) log(`summary ${flushId} (flush ${pending.length} 行): ${summary}`)
      }
    }
  }

  // ---- A 路线 -------------------------------------------------------------
  // B 走完照样可能再走一次 A：本轮这条新行没被 B 标记过，就按 A 再判断一轮，
  // 值得记就再补一条滚动摘要（之前是 A/B 二选一）。
  const ownLines = rows.filter((l) => includesTag(l, tag))
  const priorUnsummarized = ownLines.filter((l) => isUnsummarized(l)).length
  const aInput = buildPromptAInput(turn, ownLines, policy)
  if (policy.log) {
    log(
      `A 请求：${policy.provider}/${policy.model}（工具 ${turn.tools.length} 次，` +
        `思考 ${turn.thinkingText.length} 字，输入 ${aInput.length} 字）`,
    )
  }
  const textA = await summarize(ctx, policy, SYSTEM_A, aInput)
  let summaryText = textA && textA.trim() !== 'SKIP' ? textA.trim().slice(0, policy.maxSummaryChars) : null
  // 只有「调用失败 / 空回」才兜底；模型明确判 SKIP 是它觉得这轮不值，尊重它。
  if (textA === null) {
    summaryText = fallbackSummary(turn, policy)
    if (policy.log && summaryText) log('llm 空回/失败：裁剪本轮原文强制进滚动区')
  }

  // 写滚动摘要（appendRolling 内部处理归档 + 合并索引）
  let summaryId = null
  if (summaryText) {
    const r = appendRolling(policy.file, summaryText, {
      turnLimit: policy.turnLimit,
      detailLimit: policy.detailLimit,
      tag,
    })
    summaryId = r.id
    // 主人 2026-12-04：A 判定要写摘要时，把本会话之前那些未摘要的零碎也一并标成这条 ——
    // 提示词规则 4 已经让模型把它们带进去了，这里只是把标记对齐；不然它们会一直挂着、
    // 等到以后某轮 B 才被吞，滚动区里就会「新内容先进、旧内容后进」，时间顺序全乱。
    // 只认「模型自己写的摘要」：兜底那条是本轮原文裁剪，没包含旧行，不能把它们标掉。
    if (textA !== null && priorUnsummarized > 0) {
      rows = rows.map((l) => (isUnsummarized(l) && includesTag(l, tag) ? `${stripMarker(l)}  ⟦已摘要 ${summaryId}⟧` : l))
    }
    if (policy.log) log(`summary ${summaryId} (per-turn${priorUnsummarized > 0 ? `，并入 ${priorUnsummarized} 行旧未摘要` : ''}): ${summaryText}`)
  } else if (policy.log) {
    log(
      textA === null
        ? 'A 空回、兜底也没料 → 详细区标未摘要'
        : 'A 判 SKIP：本轮无实质内容 → 详细区标未摘要（等后面有内容的轮次一起汇总）',
    )
  }

  // 写详细区：顶掉最旧 + 追加当前这轮（A 判过就标已摘要，否则未摘要）。
  const marker = summaryText ? `⟦已摘要 ${summaryId}⟧` : MARK_UNSUMMARIZED
  const newDetailLines = [...rows.slice(dropCount), `${rawDetailLine}  ${marker}`]

  const fresh = parseMemory(readFileSync(p, 'utf8'))
  writeFileSync(
    p,
    renderMemory(policy.file, {
      fixed: fresh.fixed,
      roll: fresh.roll,
      detail: newDetailLines,
      archive: fresh.archive,
      turnLimit: policy.turnLimit,
      detailLimit: policy.detailLimit,
    }),
    'utf8',
  )
}

// ---------------------------------------------------------------------------
// 插件入口
// ---------------------------------------------------------------------------

export function apply(ctx, config) {
  const policy = { ...DEFAULTS, ...(config ?? {}) }
  const file = typeof policy.file === 'string' && policy.file !== '' ? policy.file : 'whale-loli.md'
  const turnLimit = typeof policy.turnLimit === 'number' ? policy.turnLimit : DEFAULT_TURN_LIMIT
  const detailLimit = typeof policy.detailLimit === 'number' ? policy.detailLimit : DEFAULT_DETAIL_LIMIT

  const seen = loadSeen() // sessionId -> 上一轮已处理的 userSeq（落盘，见 loadSeen）
  const processing = new Set()

  // llm 是宿主级服务，但预设 scope 不能直接 ctx.get('llm')（会抛
  // `cannot get property "llm" without inject`）。用子 fiber 声明依赖拿一份
  // 带 llm 的 ctx：拿到之前 idle 照常走，只是摘要回退模板，不会卡住预设加载。
  let llmCtx = null
  if (typeof ctx.inject === 'function') {
    ctx.inject(['llm'], (child) => {
      llmCtx = child
      if (policy.log) log('llm ready（子 fiber 拿到 llm）')
    })
  }

  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle') return
    if (!policy.enabled) return
    const sid = String(agent?.session?.id ?? '')
    if (processing.has(sid)) return
    processing.add(sid)
    const runPolicy = { ...policy, file, turnLimit, detailLimit }
    runAutonote(llmCtx ?? ctx, agent, runPolicy, seen)
      .catch((e) => {
        if (policy.log) log(`error: ${e?.message ?? e}`)
      })
      .finally(() => {
        processing.delete(sid)
      })
  })

  if (policy.log) {
    log(`mounted v${ownVersion()} (file=${file}, summarizer=${policy.summarizer}, provider=${policy.provider}, model=${policy.model})`)
  }
}

export default { name, apply }

// 给离线测试用：直接跑一轮，不经过 ctx.on 的 fire-and-forget。
export const __internals = {
  runAutonote,
  extractCurrentTurn,
  buildPromptAInput,
  markerOf,
  stripMarker,
  includesTag,
  markedForPrompt,
  DEFAULTS,
}
