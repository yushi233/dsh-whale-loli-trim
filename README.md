# dsh-whale-trim

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）加三件本地能力：

- **按轮次裁剪历史**：保留开头 N 轮 + 最近 M 轮，中间的轮次由本地代码折叠成一条 checkpoint——不调用模型、不做 LLM 总结。
- **每轮自动写滚动摘要**（`whale-autonote`）：每轮结束后由代码调用 `deepseek-flash`，把「当前这轮」压成一句话写进记忆文件的滚动摘要区。
- **QQ 冷场回顾**（`whale-review`）：QQ 会话 5 分钟没有下一轮，就往原会话注入一条回顾提示，让模型自己决定接不接话。

附带一个现成的 **「鲸鱼娘长聊Agent预设」**：人设（涩涩版 v3）与记忆模块都随插件自带，装好这个插件就能用，不需要另外安装 `dsh-whale-loli`。人设与人设文本、记忆模块 `src/memory.js` 移植自 `dsh-whale-loli`（MIT），记忆文件仍沿用 `whale-loli-v3-naughty.md`、变量 `whale_memory_v3`，和 loli 的「鲸鱼娘涩涩版Agent预设」共用同一份记忆。署名见文末「致谢与许可」。

## 它到底做了什么

DSH 的会话历史是「表面节点序列」，模型看到的历史由 `deriveMessages()` 从这些节点投影出来。表面只支持两种改动：追加，或者用一条新事件 **replace** 掉一段连续节点（被替换的节点从此不再进入模型请求）。官方压缩走的就是这个机制，只是摘要来自模型。

本插件复用同一套事件协议，但摘要是本地生成的：

```
compaction/start    事务开始（log-only）
compaction/summary  { provider: 'history-window', model: 'truncate-v1', shadowedRange, ... }
                    ↑ 就是 token-meter 认的 shadow price，不带 rawOutput/llmStreamCall = 模板摘要器
user/message        checkpoint 消息 + surfaceOp: { op: 'replace', startSeq, endSeq }
compaction/end      事务结束
```

因为是官方形状，聊天界面会把它显示成正常的**压缩标记**，不会当成你自己发的消息。

## 轮次怎么算

「一轮」= 你亲手发的一条消息（`user/message` 且 `source.kind` 是 `'user'` 或 `'plugin:dsh-onebot'`——QQ 消息用后者）。运行时注入的上下文、notice 不算。

裁剪边界永远落在两次提问之间，所以不会劈开 tool call / tool result 配对。

触发时机：每轮的第 1 步（`agent/pre-step`），先算后聊——裁剪在你这一轮真正发请求之前就已经生效。

## 参数

默认策略文件：`%DSH_HOME%\whale-trim.json`，**第一次挂载时自动生成**，改完下一轮就生效，不用重启：

```json
{
  "enabled": true,
  "headTurns": 2,
  "tailTurns": 18,
  "trimBatch": 3
}
```

这组默认值 = 上下文里最多留 20 轮（最早 2 轮 + 最近 18 轮），中间攒够 3 轮就折叠一次。想留得更少就把 `tailTurns` 调小，比如 30 轮上限用 `headTurns: 2, tailTurns: 28`。

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 关掉就完全不裁 |
| `headTurns` | `2` | 保留最早几轮（system prompt 之外的开场上下文） |
| `tailTurns` | `18` | 保留最近几轮（和 `headTurns` 一起决定上限：2 + 18 = 20） |
| `trimBatch` | `3` | 中间积攒到这么多轮才裁一次，避免每一轮都留一个压缩标记 |
| `trimBatchSteps` | `12` | 步数模式（`tailSteps > 0`）下，中间攒够这么多步才裁一次（0 = 回落到 `trimBatch`） |
| `outline` | `true` | checkpoint 里列出被删轮次的提问摘录 |
| `outlinePerTurnChars` | `80` | 每条摘录的字符上限 |
| `outlineMaxChars` | `4000` | 摘录总字符上限 |
| `maxCheckpointChars` | `6000` | checkpoint 正文总上限 |
| `dryRun` | `false` | 只算不裁，计划写进日志 |
| `log` | `true` | 诊断写 `%DSH_HOME%\whale-trim.log` |

策略文件路径可用环境变量 `DSH_WHALE_TRIM_POLICY` 或插件配置的 `policyFile` 改到别处（相对路径按当前工作目录解析）。

参数也可以写进预设行（可选；生成器默认不写）：

```yaml
- id: whale-trim
  name: dsh-whale-trim
  config:
    headTurns: 2
    tailTurns: 18
    trimBatch: 3
```

**优先级**：默认值 < 插件行 config < 策略文件。只要 `%DSH_HOME%\whale-trim.json` 存在，它就是最终生效的那份。

文件改了但 JSON 写坏时，插件会沿用上一份能用的策略，不会打断对话。

## 手动裁剪：`/trim`

在 Web 对话输入框里发 `/trim`，立刻按当前策略裁一次 —— 不看 `trimBatch` / `trimBatchSteps` 的“攒够一批”闸门，只要有可裁的就裁。返回一句话：裁掉几轮 / 几步 / 多少 token，现在还剩多少。

没得裁（已经在窗口内）时会回「没有可裁的」。

## 安装

前置：

- Node.js ≥ 20，一个可用的 DSH 安装；
- 不需要 `dsh-whale-loli`：预设人设（v3）与记忆模块（`src/memory.js`，移植自 loli、带本地补丁的导出）都已随本插件打包。

关于记忆文件，别被名字绕住：

- `whale_memory_v3` 是**提示变量名**，由预设里的 `whale-memory` 行（`file: whale-loli-v3-naughty.md`、`variableName: whale_memory_v3`）注册，不是文件；
- 真正的记忆文件是 `%DSH_HOME%\whale-loli-v3-naughty.md`，**只存在于本机**，不会打进 tarball、也不会进仓库（本仓库里只有人设、变量占位和插件代码，没有任何记忆内容）；
- 文件第一次写入时由本插件自带的 `src/memory.js` 的 `ensureMemoryFile()` 自动创建（带空白骨架，目录不存在会先建）；`whale-autonote` 每轮写入前也会先调它，所以装好后不用手工建文件；
- 没有 `dsh-whale-loli` 时本插件照常工作：`whale-autonote` / `whale-review` 从包内 `src/memory.js` import，不再依赖外部包。

本插件**不 import 任何宿主包**（只用 node 内置模块），但装法要用 tarball，不要用 `link:` + 目录联接——pnpm 重装时会把跨盘绝对路径拼成坏链，bundle 直接解析不到。

```
node scripts/pack-install.mjs            # 用当前 package.json 的版本
node scripts/pack-install.mjs 0.2.5      # 先改版本再打包
```

它做四件事：

1. `npm pack` 出 `dist\dsh-whale-trim-<version>.tgz`；
2. 把 tgz 解成 `%DSH_HOME%\profiles\web\node_modules\dsh-whale-trim` 的真实目录；
3. 把 profile `package.json` 的 `dependencies.dsh-whale-trim` 写成 `file:<tgz 绝对路径>`；
4. 确认 `dsh.profile.bundles` 里有它。

装完不用重启整个 DSH：profile 的 bundle 列表会被热加载，刷新页面后 Agent 预设里就出现「鲸鱼娘长聊Agent预设」，选它开新会话即可。

改了预设组成（重新生成 patch、换人设源）之后，预设的名称/描述是启动期 compose 出来的，需要再热重载一次本 bundle 才会刷新：

```
plugin_manager set_bundle  target=dsh-whale-trim  enabled=false
plugin_manager set_bundle  target=dsh-whale-trim  enabled=true
```

`set_bundle` 有时会回 `application: "restart-required"`（理由 `unmanaged-plugin`，因为已有会话挂过这个插件）；刷新页面后新的预设描述一般也已生效。

改完代码后，判断宿主真的加载了新代码的唯一凭据是 **mounted 日志里带版本号**：

```
%DSH_HOME%\whale-trim.log       whale-trim mounted v0.2.x
%DSH_HOME%\whale-autonote.log   mounted v0.2.x (file=…, summarizer=…, provider=…, model=…)
```

日志里没版本号 = 跑的是老代码，重启 DSH 后才会替换 profile 里已安装模块。

## 每轮自动记忆（whale-autonote）

DSH 里「写记忆」如果交给模型自己调工具，模型每步都想调。这里改成**每轮 idle 由代码自动跑一次**，模型只负责把「当前这轮」压成一句话：

- 触发：每次 `agent/status === 'idle'`，fire-and-forget；同一会话同一轮去重，并发加锁。
- 输入 = 本轮轨迹 + 本群详细区（带标记）。本轮轨迹 = 主人原话 + 小鱼最终回复 + **小鱼的思考**（`reasoning` 块，超长留头一半 + 尾一半，默认 800 字）+ **工具调用摘要**（每次一行 `工具 name：参数80字 → 结果80字`，失败标 `✗`；超过 30 次只列最后 30 次并注明总数）。工具与思考都只以摘要形态进提示词，不会整段喂给模型。
- 工具结果按 `message.toolCallId` 配对：一步并发调多个工具时结果不会串位；`message.isError` 或文本里的 `[exit code: ≥1]` 都会被标成失败。
- 两种提示词：
  - **A（每轮）**：判断当前这轮有没有值得记的信息；有 → ≤60 字摘要写滚动区，没有 → `SKIP`；
  - **B（flush）**：只要有行要被顶掉，就把该会话在详细区里的**全部行**发给模型（已摘要的只当背景，禁止重压），它只合并标 `[未摘要]` 的那几行；合并出的摘要会把这些行全部标成同一个新摘要号；
  - **B 之后照样走 A**：本轮新行没被 B 标记，就按 A 再判断一次。
- 详细区每行末尾带标记：`⟦已摘要 R0039⟧` 或 `⟦未摘要⟧`；详细区按 FIFO 追加、超出 `detailLimit` 顶最旧。
- 模型固定 `deepseek-flash` + `reasoningEffort: low`，`maxTokens: 8192`，15s 超时；失败/空回时用本轮原文裁剪兜底。
- 防重表落盘到 `%DSH_HOME%\whale-autonote-seen.json`，宿主重启后不会把「重启前最后那一轮」再处理一遍；子代理（`session.meta.origin === 'subagent'`）不写。
- 参数（provider/model/summarizer/timeout 等）在 `src/autonote.js` 的 `DEFAULTS`。
- 日志：`%DSH_HOME%\whale-autonote.log`，每次 idle 会落 `B 请求：…` / `A 请求：…` 两行（带行数/字数），方便对时序。

## QQ 冷场回顾（whale-review）

- 每个会话一个钟：`agent/status === 'idle'` 上钟（默认 5 分钟后到期），`running` 拆钟。
- **只给 QQ 触发的会话上钟**：`agent/inbox/inserted` 的 `message.source.kind` 是 `plugin:dsh-onebot` 才算 QQ；Web/宿主消息拆钟且不上钟；其他注入既不改来源也不拆钟。
- 钟响后三项核对，任一不成立就放弃：期间没有新回合、此刻仍是 `idle`、距最后活动 ≥ `reviewAfterMs`。
- 注入的是一段提示（`src/review.js` 的 `REVIEW_PROMPT`），`source.kind = 'plugin:whale-review'`。用途是「有人抛梗没人接 → 接一句」「提问没人理 → 闹点小情绪」，并明确禁止报冷场时长、@ 人催、连发。
- 回顾回合的 kind 不是 onebot ⇒ 回顾结束后只拆钟、不上钟：一次冷场只回顾一次；宿主重启 / `/new` 不会恢复钟。
- 回不回由模型按 onebot 的沉默哨兵决定：输出以 `[[不回]]` / `[[NO_REPLY]]`（全角也认）开头就被吞掉。

**必须一起打宿主补丁**：`dsh-onebot-qq` 默认只投递「本插件派发的回合」，冷场回顾这种外部插件直接 followup 进来的回合会被当成宿主回合、整轮回复被吞掉。补丁产物在 `patches\dsh-onebot-qq-0.10.0-whale-review.patch`，针对 npm 上 `dsh-onebot-qq@0.10.0` 的 `lib\bridge.js`，加了四处逻辑：

1. `turn/start` 记 `chat.hostInputTurn`：`pendingTurnRoles` 里有角色 = 本插件派发的 QQ 回合，队列为空 = 宿主/Web/外部插件回合；
2. `user/message` 收到 `source.kind === 'plugin:dsh-onebot'` 或 `'plugin:whale-review'` 时把 `hostInputTurn` 纠偏回 `false`；
3. `assistant/message` 对宿主回合跳过投递；
4. `turn/end` 对宿主回合只收尾本地状态，不发 QQ。

打补丁（在解包后的 `dsh-onebot-qq` 目录里）：

```powershell
cd %DSH_HOME%\profiles\web\node_modules\dsh-onebot-qq
git apply -p1 <本仓库>\patches\dsh-onebot-qq-0.10.0-whale-review.patch
# 没有 git 就把 patch 内容手动插进去：结构就上面四条，锚点是 user/message / turn/start / assistant/message / turn/end 四个分支
```

验证：

```powershell
Select-String -Path lib\bridge.js -Pattern 'plugin:whale-review'
```

能搜到就算打上了。**升级或重装 `dsh-onebot-qq` 会覆盖 `bridge.js`，需要重打**；不打的话，回顾照常跑、DSH 里能看到，但 QQ 里收不到回复。

<details>
<summary>手工插入的最小片段（不想用 patch 时）</summary>

`user/message` 分支，在 `user-question-reply` 那段后面：

```js
if (source?.kind === 'plugin:dsh-onebot')
    chat.hostInputTurn = false;
if (source?.kind === 'plugin:whale-review')
    chat.hostInputTurn = false;
```

`turn/start` 分支，把这一行：

```js
chat.activeTurnRole = chat.pendingTurnRoles.shift() ?? this.hostTurnRole(chatId);
```

换成：

```js
const dispatchedRole = chat.pendingTurnRoles.shift();
chat.hostInputTurn = dispatchedRole === undefined;
chat.activeTurnRole = dispatchedRole ?? this.hostTurnRole(chatId);
```

`assistant/message` 分支开头加：

```js
if (chat.hostInputTurn === true)
    return;
```

`turn/end` 分支开头加（内容照 patch 原文，只收尾本地状态）：

```js
if (chat.hostInputTurn === true) { /* stopTyping / busy=false / flush / return */ }
```
</details>

参数在 `src/review.js` 的 `DEFAULTS`：`reviewAfterMs`（默认 `300000`）、`scopes`（`onebot-private-` / `onebot-group-`）、`dryRun`。日志：`%DSH_HOME%\whale-review.log`。

## 换掉 persona / 复制别的预设

`cordis.patch.yml` 是从 `dsh-whale-loli` 的「鲸鱼娘涩涩版Agent预设」整块复制来的（patch 的 override 是按 key 整块覆盖，想把插件塞进已有预设就必须重述整个 `config.plugins`）。上游预设更新后重跑一次生成器（**维护者用**，需要本机装有 loli 作为源）：

```
node scripts/build-patch.mjs                                        # 默认源：涩涩版（v3）
node scripts/build-patch.mjs whatever preset-鲸鱼娘活人版Agent预设   # 换源（第 3 个参数是预设行 id）
```

生成器会把源预设的 entry id / 名字 / order 改成本预设的，把 persona 里的 `【MODE_BASE: …】` 换成新预设名，并把记忆行从 `dsh-whale-loli` 改挂到本包 `dsh-whale-trim`（`row: memory`）；**记忆文件、变量名沿用源预设**，所以和源预设共用同一份记忆。换源后重新生成 patch → 热重载一次 bundle → 刷新页面。注意：本仓库只带 v3 人设，换到 v1/v2 源等于把对应人设文本一起复制进来，按需自行取舍。

## 测试

```
node test/smoke.mjs                                        # 默认策略 h2/t18/b3，120 轮
node test/smoke.mjs '{"headTurns":2,"tailTurns":10,"trimBatch":3}'      # 换策略
node test/smoke.mjs '{"headTurns":2,"tailTurns":10,"trimBatch":3}' 15   # 顺带换轮数

node test/autonote.test.mjs   # 自动摘要：提取/防重/写入/B 合并/工具摘要/思考截断等
node test/onebot.mjs          # QQ 消息来源识别与详细区
node test/review.mjs          # 冷场回顾
```

`smoke.mjs` 用一个假 Session 驱动真插件：验证中间轮数攒够 `trimBatch` 才裁、保留 head+tail、checkpoint 落在原位置、第二次调用是 no-op、replace 引用了全部被遮蔽节点。它会把 `DSH_HOME` 指到临时目录，避免读到本机策略文件覆盖命令行参数。

测试使用包内自带的 `src/memory.js`，不需要另外安装 `dsh-whale-loli`；`test/count-humans.mjs`、`test/fold-session.mjs` 用环境变量 `DSH_INSTALL` 指向本机 DSH 安装目录，`test/onebot.mjs` 读 `DSH_HOME` 下的会话目录（默认 `%USERPROFILE%\.dsh`）。

## 已知限制

- 被删掉的原文仍然在 session 日志里，只是不再进入模型上下文；`deriveMessages()` 看不到它们。
- 跟官方 `compaction-basic` 共存时，两边都往 `session` 里写 replace；因为各自独立按当前表面算范围，正常不会打架，但同一 agent 同时开两个裁剪器没有意义。
- checkpoint 是 `user/message`，所以它会占一条用户消息的位置（官方压缩也一样）。
- 与 `billion-context` 同时用时，本插件的整体 replace 会让 bili 手里的折叠快照失配，长期会话可能报 `messages.2 ... tool_use ids were found without tool_result`；见下面「排障」。

## 排障：和 billion-context 一起用时「本轮运行失败」

`billion-context`（简称 bili）通过 `DEEPSEEK_BASE_URL` 接管 dsh 的 LLM 请求，并在代理层做折叠压缩。当它和本插件的裁剪同时作用于一个会话时，可能报：

```
本轮运行失败 messages.2: `tool_use` ids were found without `tool_result` blocks immediately after: call_...
```

原因：本插件的裁剪是**宿主级 surface replace**（每次把中间一大段整体换成一个 checkpoint），而 bili 手里还握着裁剪前的折叠快照；裁剪之后它的轮次对不上，会反复 `fold-reconcile` 失败，最终在转发时剥掉一条 `tool_result`，上游直接 400。重启 dsh 也不能自愈，因为坏掉的表面已经写进 session 文件。

### 救法：把该会话从 bili 的折叠存储里摘出去

`scripts/fix-bili-session.mjs` 专门做这件事：

```bash
# 先列出 bili 里的 dsh 会话（id / 标题 / 最近活动），认准出问题的那条
node scripts/fix-bili-session.mjs

# 再把那条会话归档出 bili 的存储；bili 下一次请求会从 dsh 的原始记录重建
node scripts/fix-bili-session.mjs onebot-private-1234567890-mwyszhel
```

- 会话 id 就是 `%DSH_HOME%\sessions\--<工作目录>--\` 下的目录名，比如 `onebot-private-1234567890-mwyszhel`。
- 脚本默认到 `<DSH_HOME>/profiles/web/node_modules/billion-context` 找 bili；装在别处就用 `BILI_DIST` 指向它的 `dist/index.js`。数据目录不是默认的 `~/.local/share/billion-context/sessions` 时，用 `BILI_DATA` 指向它。
- 脚本内部调用 `bili sessions archive <id>`：只摘掉 bili 自己的折叠行，**dsh 的 session 日志不受影响**，历史不会丢。
- 归档后如果 dsh 还报同一条错，重启一次 dsh（bili 内存里还留着旧的 fold id）。
- 这是「保留本插件 + 出事再救」方案的配套动作。想让它根本不复现，就去掉预设里的 `whale-trim` 行，把压缩整个交给 bili。

## 致谢与许可

本插件按 MIT 许可发布。其中「鲸鱼娘涩涩版（v3）」人设文本与记忆模块参考、移植自 [dsh-whale-loli](https://github.com/wxzjss/dsh-whale-loli)（MIT License，Copyright (c) 2026 dsh-whale-loli contributors）：

- `src/memory.js`：记忆变量注册、记忆文件读写、滚动区归档瘦身，以及 `detectChatTag` / `recentTurnLines` / `humanTurnParts` / `localLogStamp` 等带本地补丁的导出；
- `cordis.patch.yml` 内联的 v3 人设文本（只保留 v3，没有收 v1 原版 / v2 活人版的人设数据）；
- `whale-autonote` / `whale-review` 对记忆模块的调用方式沿用上游约定。

完整 MIT 条款与上游版权声明见仓库根目录的 `LICENSE`。
