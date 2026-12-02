/**
 * dsh-whale-trim 的插件入口：按 config.row 分发到具体插件。
 *
 *   row === 'autonote' → whale-autonote（每轮 idle 自动记忆：摘要 + 详细区标记）
 *   row === 'review'   → whale-review（QQ 冷场 5 分钟后往原会话注入一条回顾提示）
 *   其它 / 缺省         → whale-trim（按轮次裁剪会话历史）
 *
 * 之所以要这层分发：patch 里一个包名（dsh-whale-trim）可以被多条插件行复用，
 * 靠每条行自己的 config.row 区分。和 dsh-whale-loli 用 config.row 区分
 * persona / memory 是同一个套路。
 *
 * @module dsh-whale-trim
 */

import { apply as applyTrim } from './trim.js'
import { apply as applyAutonote } from './autonote.js'
import { apply as applyReview } from './review.js'

export const name = 'dsh-whale-trim'

// ⚠️ 不要在插件级写 inject: ['llm']：
//   1. 宿主读的是 default export 上的 inject；namespace 上的会被忽略（我们踩过，
//      症状是运行时 ctx.get('llm') 抛 `cannot get property "llm" without inject`）；
//   2. 就算写对，插件级 inject 会让整个预设等 llm —— 一旦 llm 不可见，预设直接挂不上。
// autonote 改成在自己的 apply 里用 ctx.inject(['llm']) 子 fiber 按需拿，
// 见 src/autonote.js 的 apply()。
export function apply(ctx, config) {
  if (config?.row === 'autonote') return applyAutonote(ctx, config)
  if (config?.row === 'review') return applyReview(ctx, config)
  return applyTrim(ctx, config ?? {})
}

export default { name, apply }
