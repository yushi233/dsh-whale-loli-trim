/**
 * whale-review — QQ 冷场回顾。
 *
 * 主人的原话（2026-11-26）：QQ 里聊完 5 分钟没有下一轮对话，就开一个东西回顾一下，
 * 往原会话里发一条消息；如果 5 分钟内 QQ 又有下轮对话，就不要开。用途是「看为什么冷场了」。
 *
 * 做法（路线 A：注入回原会话）：
 *   - 每会话一个钟。`agent/status` → idle 时上钟（due = now + reviewAfterMs），
 *     running 时拆钟。钟响后再核对三件事，任一不成立就放弃：
 *       1. 期间没有新回合（bumps 计数器未变）
 *       2. agent 此刻仍然是 idle
 *       3. 距最后一次活动 ≥ reviewAfterMs（防止 setTimeout 早到）
 *   - 只给「被 QQ 消息触发」的会话上钟：`agent/inbox/inserted` 里 message.source.kind
 *     是 `plugin:dsh-onebot` 才算 QQ。Web/宿主消息（kind === 'user'）会**拆钟并且不上钟**。
 *   - 回顾消息自己用 kind = `plugin:whale-review`（不是 onebot）：所以回顾回合的 idle
 *     同样只会「拆钟 + 不上钟」—— 一次冷场只会被回顾一次，不会自己滚起来。
 *   - 注入的那条就是一句提示词（REVIEW_PROMPT），不自己拆材料：让会话自己去看上下文、
 *     自己决定要不要在 QQ 里回一句。回不回由模型按 onebot 的 `[[不回]]` 约定决定，
 *     出站是 onebot 自己的链路（bridge 里有一处放行补丁，见 README）。
 *
 * 不做的事：
 *   - 不落盘 pending 钟（宿主重启就重来；重启/`/new` 都不会自动开回顾）。
 *   - 不管 Web 会话（scope 只认 onebot 会话 id 前缀）。
 *
 * @module dsh-whale-trim/src/review
 */

import { appendFileSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { localLogStamp } from 'dsh-whale-loli/memory'

export const name = 'whale-review'

/** 回顾回合的消息来源。onebot 会把它当「宿主回合」，所以 bridge 里要放行（见 README）。 */
export const REVIEW_SOURCE_KIND = 'plugin:whale-review'

/**
 * 注入给会话的那一段。主人定稿（2026-11-26），2026-11-26 晚改写成「给判断标准 + 红线」：
 * 原来只有「看看为什么冷场了、判断要不要回」，模型容易一律硬热（尬聊）或一律不回（漏接）。
 */
export const REVIEW_PROMPT = `[冷场提醒] 这个会话已经静了 5 分钟，没有人再说话 —— 这不是新消息，是插件在提醒你回看一下。
先翻最后几条：谁最后说的、说了什么、你上一条回得怎么样，再决定。

**这两种就是让你开口的，别放过：**
- 有人抛了梗 / 甩了表情包 / 起了个话头，没人接 → 你接。接住那个笑点或情绪，别解释梗、别总结。
- 你上一条是问句、撒娇、求搭话，没人理 → 可以闹点小情绪：哼一声、嘟囔两句、假装生气、一句「人呢」都行。一条就够，别追第二次。

**这种补一句：**
- 话头明明断在你、你漏回了、有人问了没答 → 接着上文补一句，别另起话题。

**这几种别开口，回 \`[[不回]]\`：**
- 已经收尾：道过晚安、事说完了、约好了、对方说去忙。
- 群里一群人聊完散了，或者那个话头本来是别人俩之间的。
- 你刚闹过一次情绪没人接 —— 别连着追。

要回就一条，短，像接着聊。**不许**报冷场时长、不许说「刚才没人说话所以我来热场」、不许 @ 人催、不许连发。`

const DEFAULTS = Object.freeze({
  enabled: true,
  /** 多久没下轮对话就算冷场。 */
  reviewAfterMs: 5 * 60_000,
  /** 只给这些前缀的会话上钟（onebot 会话 id：onebot-group-<群号> / onebot-private-<QQ号>）。 */
  scopes: ['onebot-private-', 'onebot-group-'],
  /** 只记日志不真注入（验证用，别在真宿主里忘关）。 */
  dryRun: false,
  log: true,
})

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function log(msg) {
  try {
    appendFileSync(join(dshHome(), 'whale-review.log'), `${localLogStamp()} ${msg}\n`)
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

/** 这条 user/message 是不是 QQ 来的。 */
export function isQQSource(kind) {
  return typeof kind === 'string' && kind.startsWith('plugin:dsh-onebot')
}

/** 会话 id 字符串（SessionId 是 branded string）。 */
function sessionIdOf(agent) {
  try {
    const id = agent?.session?.id
    if (typeof id === 'string') return id
    return id == null ? '' : String(id)
  } catch {
    return ''
  }
}

export function apply(ctx, config = {}) {
  const policy = { ...DEFAULTS, ...config }
  const scopes = Array.isArray(policy.scopes) ? policy.scopes.filter((p) => typeof p === 'string' && p !== '') : []
  const prompt = typeof policy.prompt === 'string' && policy.prompt !== '' ? policy.prompt : REVIEW_PROMPT

  if (policy.enabled === false) {
    log('mounted（enabled=false，不做事）')
    return
  }

  /** sid -> { timer, dueAt, bumpsAtArm, state } */
  const clocks = new Map()
  /** sid -> 最近一次「上钟时的来源」：'qq' 才会在 idle 时上钟 */
  const origin = new Map()
  /** sid -> 回合计数器（每次进入 running 加一），用来发现「钟响前又聊了一轮」 */
  const bumps = new Map()
  /** sid -> 最后活动时刻（ms） */
  const lastActive = new Map()
  /** sid -> 最近一次见到的 agent（注入用；dispose 时删掉） */
  const agents = new Map()

  const inScope = (sid) => sid !== '' && scopes.some((p) => sid.startsWith(p))
  const bump = (sid) => bumps.set(sid, (bumps.get(sid) ?? 0) + 1)

  function disarm(sid) {
    const rec = clocks.get(sid)
    if (!rec) return
    if (rec.timer !== undefined) clearTimeout(rec.timer)
    clocks.delete(sid)
  }

  function arm(sid) {
    const rec = clocks.get(sid)
    if (rec) {
      // 同一会话重复上钟：以最后一次为准，重新计时
      if (rec.timer !== undefined) clearTimeout(rec.timer)
    }
    const now = Date.now()
    const dueAt = now + policy.reviewAfterMs
    const timer = setTimeout(() => fire(sid), policy.reviewAfterMs)
    // 挂着的钟不该让宿主进程活着
    if (typeof timer?.unref === 'function') timer.unref()
    clocks.set(sid, { timer, dueAt, bumpsAtArm: bumps.get(sid) ?? 0, state: 'armed' })
    log(`arm ${sid}（${Math.round(policy.reviewAfterMs / 1000)}s 后回顾）`)
  }

  function fire(sid) {
    const rec = clocks.get(sid)
    if (!rec || rec.state !== 'armed') return
    rec.state = 'firing'

    const agent = agents.get(sid)
    if (!agent) {
      clocks.delete(sid)
      log(`skip ${sid}：没有 live agent`)
      return
    }
    if ((bumps.get(sid) ?? 0) !== rec.bumpsAtArm) {
      clocks.delete(sid)
      log(`skip ${sid}：上钟后又有新回合`)
      return
    }
    if (agent.status !== 'idle') {
      clocks.delete(sid)
      log(`skip ${sid}：钟响时状态是 ${agent.status}`)
      return
    }
    const quietFor = Date.now() - (lastActive.get(sid) ?? 0)
    if (quietFor < policy.reviewAfterMs) {
      // setTimeout 早到（或最后活动被别的钩子推后了）：重新计时，别提前插话
      clocks.delete(sid)
      log(`reschedule ${sid}：只静了 ${Math.round(quietFor / 1000)}s`)
      arm(sid)
      return
    }

    clocks.delete(sid)
    if (policy.dryRun) {
      log(`dryRun ${sid}：本该注入「${prompt}」`)
      return
    }
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: prompt }],
      source: { kind: REVIEW_SOURCE_KIND },
    }
    try {
      agent.followup(message)
      log(`fire ${sid}：已注入回顾（静了 ${Math.round(quietFor / 60000)} 分钟）`)
    } catch (error) {
      log(`fire 失败 ${sid}：${error?.message ?? error}`)
    }
  }

  ctx.on('agent/created', ({ agent }) => {
    const sid = sessionIdOf(agent)
    if (!inScope(sid)) return
    agents.set(sid, agent)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    const sid = sessionIdOf(agent)
    if (!inScope(sid)) return
    disarm(sid)
    origin.delete(sid)
    agents.delete(sid)
    log(`dispose ${sid}：拆钟`)
  })

  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    const sid = sessionIdOf(agent)
    if (!inScope(sid)) return
    agents.set(sid, agent)
    const kind = message?.source?.kind
    if (isQQSource(kind)) {
      // QQ 又说话了：先拆钟（新回合马上就来），等这一轮 idle 再重新上钟
      origin.set(sid, 'qq')
      disarm(sid)
      return
    }
    if (kind === REVIEW_SOURCE_KIND) {
      // 自己的回顾：按宿主回合处理，并且不把它当成「QQ 又说话了」
      origin.set(sid, 'host')
      disarm(sid)
      return
    }
    if (kind === 'user') {
      // Web / 宿主面板里发的：拆钟，且不再上钟
      origin.set(sid, 'host')
      disarm(sid)
      return
    }
    // 其他注入（runtime-context / time-context / 别的插件）：不改来源、不拆钟
  })

  ctx.on('agent/status', ({ agent, status }) => {
    const sid = sessionIdOf(agent)
    if (!inScope(sid)) return
    agents.set(sid, agent)
    lastActive.set(sid, Date.now())

    if (status === 'running') {
      bump(sid)
      disarm(sid)
      return
    }
    if (status !== 'idle') return

    const from = origin.get(sid) ?? ''
    if (from === 'qq') {
      // 这一轮是 QQ 消息触发的：聊完了，开始计时
      origin.set(sid, 'host') // 只上钟一次；钟响/被拆之后要再有 QQ 消息才会上钟
      arm(sid)
      return
    }
    disarm(sid)
  })

  ctx.effect(() => {
    log(`mounted v${ownVersion()}（reviewAfterMs=${Math.round(policy.reviewAfterMs / 1000)}s, scopes=${scopes.join('|') || '∅'}${policy.dryRun ? ', dryRun' : ''}）`)
    return () => {
      for (const sid of [...clocks.keys()]) disarm(sid)
    }
  })
}

export const __internals = { isQQSource, REVIEW_PROMPT, REVIEW_SOURCE_KIND }

export default { name, apply }
