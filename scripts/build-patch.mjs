/**
 * 从 dsh-whale-loli 的 cordis.patch.yml 里复制一个已有预设整块，
 * 改 id / name / description / order，并在 plugins 末尾追加两条插件行：
 *   - whale-trim    （按轮次裁剪会话历史，配置来自策略文件）
 *   - whale-autonote（每轮 idle 自动记忆，配置来自所在预设行的 config）
 * 生成我们自己的 cordis.patch.yml。
 *
 * 为什么复制而不是 override：patch 的非 insert 形式是按 key 整块覆盖，
 * 想把一个插件加进已有预设，必须把整个 config.plugins 重述一遍。
 *
 * 默认源 = 「鲸鱼娘涩涩版Agent预设」（v3 人设，记忆文件 whale-loli-v3-naughty.md、
 * 变量 whale_memory_v3、工具 whale_memory_v3_add）。复制时这些记忆相关配置原样保留，
 * 但把记忆行改挂到本包自己（dsh-whale-trim 的 row: memory，src/memory.js 移植自
 * dsh-whale-loli），所以装本插件即可独立工作。
 *
 * 用法：node scripts/build-patch.mjs [whale-loli 的 patch 路径] [源预设 id]
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 出厂默认值只写在 src/trim.js 里；描述与插件行都从这里取，避免两处漂移。
import { DEFAULTS } from '../src/trim.js'

const here = dirname(fileURLToPath(import.meta.url))
const bundleDir = resolve(here, '..')
const sourcePath = process.argv[2]
  ?? join(process.env.DSH_PROFILE_DIR ?? join(process.env.DSH_HOME ?? '', 'profiles', 'web'),
    'node_modules', 'dsh-whale-loli', 'cordis.patch.yml')

const SOURCE_PRESET = process.argv[3] ?? 'preset-鲸鱼娘涩涩版Agent预设'
const SOURCE_ID = SOURCE_PRESET.replace(/^preset-/, '')
const NEW_PRESET_ID = '鲸鱼娘长聊Agent预设'
const NEW_ORDER = 9
const HEAD_TURNS = DEFAULTS.headTurns
const TAIL_TURNS = DEFAULTS.tailTurns
const CAP_TURNS = HEAD_TURNS + TAIL_TURNS

// 描述里不写死轮次：上限由策略文件决定，这里只报插件自己的出厂默认。
const NEW_DESCRIPTION = '鲸鱼娘涩涩版（v3）人设 + 本地历史裁剪（长聊模式）：自带 v3 人设与记忆模块'
  + '（移植自 dsh-whale-loli，记忆文件 whale-loli-v3-naughty.md / 变量 whale_memory_v3）。轮次上限由策略文件决定（出厂默认保留最早 '
  + `${HEAD_TURNS} 轮 + 最近 ${TAIL_TURNS} 轮，即最多 ${CAP_TURNS} 轮），中间的轮次由本地代码折叠成一条 checkpoint，`
  + '不经过模型总结。当前策略在 %DSH_HOME%\\whale-trim.json，改完下一轮生效。'

const lines = readFileSync(sourcePath, 'utf8').split(/\r?\n/)

const start = lines.findIndex((line) => line.startsWith(`    - id: ${SOURCE_PRESET}`))
if (start < 0) throw new Error(`preset ${SOURCE_PRESET} not found in ${sourcePath}`)
let end = lines.length
for (let index = start + 1; index < lines.length; index += 1) {
  if (lines[index].startsWith('    - id: preset-')) { end = index; break }
}

const block = lines.slice(start, end)
// 上游在两个预设之间留了空行和「预设四」分隔注释；它们不属于本预设。
while (block.length > 0) {
  const last = block.at(-1).trim()
  if (last === '' || last.startsWith('#')) block.pop()
  else break
}

const sourceOrder = block.find((line) => line.startsWith('        order: '))
const replaced = block.map((line) => {
  if (line.startsWith(`    - id: ${SOURCE_PRESET}`)) return `    - id: preset-${NEW_PRESET_ID}`
  if (line === `        id: ${SOURCE_ID}`) return `        id: ${NEW_PRESET_ID}`
  if (line === `        name: ${SOURCE_ID}`) return `        name: ${NEW_PRESET_ID}`
  if (line.startsWith('        description: ')) return `        description: ${NEW_DESCRIPTION}`
  if (line === '              maxChars: 16000') return '              maxChars: 32000'
  if (line === sourceOrder) return `        order: ${NEW_ORDER}`
  return line
})

// 只改 persona 前缀里的模式名，别的东西（记忆文件、变量名、工具名）一律不动。
const rewritten = replaced.map((line) => line.replaceAll(`【MODE_BASE: ${SOURCE_ID}】`, `【MODE_BASE: ${NEW_PRESET_ID}】`))

// 上游预设里那段「whale-history-window 不挂 / 此路不通」的长注释，对我们这一份已经过时
// （我们没走 ctx.compaction，而是自己按协议写 session 事件），换成一句准确的说明。
const STALE_START = '          # ⚠️ whale-history-window'
const STALE_END = '          # 代码与单测留在'
const OWN_NOTE = [
  '          # 裁剪由本 bundle 末尾的 whale-trim 插件行负责：它不走预设作用域里的',
  '          # ctx.compaction（那条路确实不通），而是按官方 compaction/* + replace 协议',
  '          # 自己往 session 里写事件，所以不需要宿主额外开放 API。',
  '          # whale-loli 自带的 src/history-window.js 仍然是不挂的。',
]
const annotated = []
let dropping = false
for (const line of rewritten) {
  if (line.startsWith(STALE_START)) {
    annotated.push(...OWN_NOTE)
    dropping = true
    continue
  }
  if (dropping) {
    if (line.startsWith(STALE_END)) dropping = false
    continue
  }
  annotated.push(line)
}

// 从记忆行里取出文件与两个上限，autonote 行直接用同一份，避免两处漂移。
const memFile = block.find((line) => /^\s+file: \S/.test(line))?.replace(/^\s+file: /, '').trim() ?? 'whale-loli.md'
const memTurnLimit = block.find((line) => /^\s+turnLimit: \d+/.test(line))?.replace(/^\s+turnLimit: /, '').trim() ?? '80'
const memDetailLimit = block.find((line) => /^\s+detailLimit: \d+/.test(line))?.replace(/^\s+detailLimit: /, '').trim() ?? '5'

const pluginRow = [
  '          # 长聊裁剪：保留最早 headTurns 轮 + 最近 tailTurns 轮，中间的轮次折叠成一条',
  '          # 本地生成的 checkpoint（不调用模型）。参数来自策略文件，缺省值见 src/trim.js 的 DEFAULTS。',
  '          - id: whale-trim',
  '            name: dsh-whale-trim',
  '          # 每轮 idle 自动记忆：prompt A 判断当前这轮要不要写滚动摘要（写入/跳过由模型判断），',
  '          # 详细区每行带 已摘要/未摘要 标记；未摘要行快被顶掉时切 prompt B 强制写一条。',
  '          # LLM 固定 flash + low，失败回退确定性拼贴；参数缺省值见 src/autonote.js 的 DEFAULTS。',
  '          - id: whale-autonote',
  '            name: dsh-whale-trim',
  '            config:',
  '              row: autonote',
  `              file: ${memFile}`,
  `              turnLimit: ${memTurnLimit}`,
  `              detailLimit: ${memDetailLimit}`,
  '          # QQ 冷场回顾：QQ 会话聊完后静了 reviewAfterMs（默认 5 分钟）仍无下一轮，',
  '          # 就往原会话注入一句回顾提示，让会话自己判断要不要回句话热场。',
  '          # Web 会话不管；回顾回合自身的 idle 不再上钟。见 src/review.js。',
  '          - id: whale-review',
  '            name: dsh-whale-trim',
  '            config:',
  '              row: review',
]

const output = [
  '# dsh-whale-trim bundle patch — 「鲸鱼娘长聊Agent预设」',
  '#',
  `# 这条预设 = 鲸鱼娘涩涩版（v3）人设（源自 dsh-whale-loli 的「${SOURCE_ID}」）+`,
  '# 本插件自带的记忆模块（src/memory.js，移植自 dsh-whale-loli）+ 一个 whale-trim 插件行。',
  '# 装本插件即可独立工作，不需要另外安装 dsh-whale-loli。插件在每轮第一步检查：去掉最早留下的 N 轮和最近的 M 轮，中间还有',
  '# trimBatch 轮以上，就把中间那些表面节点 replace 成一条本地生成的 checkpoint',
  '# 消息（不经过模型总结）。',
  '#',
  '# 由 scripts/build-patch.mjs 生成；改上游预设后重跑一次即可。',
  '- insert:',
  '',
  ...annotated.map((line) => line.replace("name: 'dsh-whale-loli'", 'name: dsh-whale-trim')),
  ...pluginRow,
  '',
]

const target = join(bundleDir, 'cordis.patch.yml')
writeFileSync(target, output.join('\n'), 'utf8')
console.log(`wrote ${target} (${output.length} lines, preset block ${block.length} lines, source ${SOURCE_PRESET})`)
