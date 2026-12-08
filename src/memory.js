/**
 * whale-memory —— 鲸鱼娘的「长期记忆」记忆行。
 *
 * ── 为什么是变量，而不是独立 section ──────────────────────────────────
 *
 * `@deepseek-ai/dsh-system-prompt` 的 assemble() 末尾有这么一段（lib/index.js:401）：
 *
 *     return { ...transformed,
 *              sections: completeSection === void 0 ? transformed.sections : [completeSection] }
 *
 * 意思是：**只要组合里存在一个 `complete: true` 的 section，最终提示就只剩它一个**，
 * 其余 section 全被丢掉。本包三个预设的 persona 都是 `complete: true`（照官方 minimal
 * 的写法，用来把 harness 身份、工具说明等统统剥掉），所以早先那种「另注册一个
 * section 放记忆」的做法**从来没生效过**：实测本机 34 条真实系统提示里，记忆段出现 0 次。
 *
 * 正确入口是 **prompt variable**：complete section 本身仍会被插值
 * （renderPrompt 对 `interpolate !== false` 的 section 调 interpolate），
 * 于是把记忆注册成变量 `{{whale_memory}}`、再让人设 prefix 引用它，
 * 记忆就会随人设一起进入最终提示。
 *
 * 本模块因此：
 *   1. 注册一个 variable（默认 `whale_memory`），provider 每次组装时实时读盘；
 *   2. 默认**不再**注册独立 section（在 complete 预设里那是死代码）；
 *      传 `emitSection: true`（给非 complete 预设用）才额外注册。
 *
 * ── 记忆文件格式（区标题单独一行，内容写在标题行下面）───────────────
 *
 *     # 固定记忆（不自动删除，定期合并去重）
 *     ## 任务目标
 *     ## 用户约束/偏好
 *     ## 当前状态
 *     ## 待办
 *     ## 关键决策
 *     ## 关键事实（已验证）
 *     ## 文件/路径/命令
 *     ## 错误与修复
 *     # 滚动摘要（最多80条，FIFO）
 *     - R0001 [时间] 摘要：...
 *     # 最近详细区（最近 3~5 轮保留更详细摘要或原文）
 *     - R0081 ...
 *     # 归档索引
 *     - 归档文件在 `archive/<stem>/`，一天一个 `YYYY-MM-DD.md`（不列清单）
 *
 * 固定区永久保留；滚动区上限 turnLimit（默认 80），超出的从最旧滚出并归档到
 * archive/<stem>/YYYY-MM-DD.md，同时在归档索引里记一笔。
 *
 * 多预设隔离：同一个包被挂载多次（每个预设一次），各自用不同的
 * `variableName` / `file` 区分，所以三份记忆互不相通。变量名必须匹配 [a-z][a-z0-9_]*。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

/** Cordis 插件名（loader 诊断用）。 */
export const name = 'whale-memory';

/** 构建标记：写进 whale-memory.log，用来确认宿主加载的是不是这一版（改代码就顺手改它）。 */
export const MEMORY_BUILD = '2026-11-25-onebot-source';

/**
 * 需要 prompt registry（读记忆）与 tool registry（写记忆）。
 *
 * `tools` 是后加的：早先只注册变量、不注册工具，于是人设里写着「每轮都要往
 * 滚动摘要加一条」，agent 手里却没有笔 —— 实测新会话连聊十几轮，文件里一条
 * 都没多。写入必须由 agent 主动调工具完成，所以这一项是硬依赖。
 */
export const inject = ['systemPrompt', 'tools'];

/** 默认记忆文件名（放在 <DSH_HOME> 下）。 */
export const DEFAULT_MEMORY_FILE = 'whale-loli.md';

/** 默认变量名。 */
export const DEFAULT_VARIABLE = 'whale_memory';

/** 默认 section 名（仅 emitSection: true 时使用）。 */
export const MEMORY_SECTION = 'whale-loli-memory';

/** 注入总长上限。 */
export const MEMORY_MAX_CHARS = 16000;

/** 滚动摘要上限（条）。固定记忆不占这个名额。 */
export const DEFAULT_TURN_LIMIT = 80;

/** 最近详细区保留多少轮。 */
export const DEFAULT_DETAIL_LIMIT = 5;

/** 固定区标题。 */
export const ZONE_FIXED = '# 固定记忆';

/** 滚动摘要区标题。 */
export const ZONE_ROLL = '# 滚动摘要';

/** 最近详细区标题。 */
export const ZONE_DETAIL = '# 最近详细区';

/** 归档索引区标题。 */
export const ZONE_ARCHIVE = '# 归档索引';

/** 固定区的 8 个小节（顺序即写入顺序）。 */
export const FIXED_SECTIONS = [
  '## 任务目标',
  '## 用户约束/偏好',
  '## 当前状态',
  '## 待办',
  '## 关键决策',
  '## 关键事实（已验证）',
  '## 文件/路径/命令',
  '## 错误与修复',
];

/** DSH 家目录：DSH_HOME 优先，否则 ~/.dsh。 */
export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh');
}

/** 解析记忆文件路径（绝对路径原样，否则挂到 DSH 家目录下）。 */
export function memoryPath(file = DEFAULT_MEMORY_FILE) {
  if (!file) return join(dshHome(), DEFAULT_MEMORY_FILE);
  if (/^[a-zA-Z]:[\\/]/.test(file) || file.startsWith('/') || file.startsWith('\\')) return file;
  return join(dshHome(), file);
}

/** 记忆文件不带扩展名的名字，用作归档子目录名（三个预设各自独立）。 */
export function memoryStem(file = DEFAULT_MEMORY_FILE) {
  return basename(memoryPath(file)).replace(/\.[^.]+$/, '');
}

/**
 * 本预设的归档目录。
 *
 * v3 这份（whale-loli-v3-naughty）固定落在 `<DSH_HOME>/archive/v3/` —— 2026-11-24
 * 主人嫌 `archive/<记忆文件名去掉.md>` 那种写法还得自己换算、一次找不到，要求挪到
 * 一眼就能认出来的地方，所以给它一个短名字带 v3 的独立目录。
 * 另外两个预设（whale-loli / whale-loli-v2-live）保持 `<DSH_HOME>/archive/<stem>/` 不变，
 * 别互相污染。
 */
export function archiveDir(file = DEFAULT_MEMORY_FILE) {
  const stem = memoryStem(file);
  // 注意：DEFAULT_MEMORY_FILE 是 `whale-loli.md`（原版），v3 这份必须按文件名单独认。
  if (stem === 'whale-loli-v3-naughty') return join(dshHome(), 'archive', 'v3');
  return join(dshHome(), 'archive', stem);
}

/** 新格式骨架。 */
export function memoryTemplate(file = DEFAULT_MEMORY_FILE, turnLimit = DEFAULT_TURN_LIMIT) {
  return `# 鲸鱼娘记忆 · ${file}

> 小鱼的长期记忆本。每次开口前先看这里；只追加有用的事实，别把寒暄塞进来。

${ZONE_FIXED}（不自动删除，定期合并去重）

${FIXED_SECTIONS.join('\n\n')}

${ZONE_ROLL}（最多${turnLimit}条，FIFO）

${ZONE_DETAIL}（最近 ${DEFAULT_DETAIL_LIMIT} 轮保留原文，图片/文件用 [图片]/[文件] 占位）

`;
}

/** @deprecated 保留旧名。 */
export const MEMORY_TEMPLATE = memoryTemplate();

/** 去掉「底下什么都没有」的 `###`/`##` 小标题（骨架预置的空标题不该占位）。 */
function keepPopulatedHeads(lines) {
  const out = [];
  let head = null;
  let body = [];
  const flush = () => {
    if (head !== null && body.length > 0) {
      if (out.length > 0) out.push('');
      out.push(head, ...body);
    }
    head = null;
    body = [];
  };
  for (const line of lines) {
    if (/^#{2,6}\s+\S/.test(line.trim())) {
      flush();
      head = line;
      continue;
    }
    if (head === null) out.push(line);
    else body.push(line);
  }
  flush();
  return out;
}

/** 解析一条滚动摘要行 → `{ id, num, text }`；不是 R 行则返回 null。 */
function parseRollLine(line) {
  const m = /^-\s*(R\d+)\s*(.*)$/.exec(line.trim());
  if (!m) return null;
  return { id: m[1], num: Number(m[1].slice(1)), text: line.trim() };
}

/** 一级标题属于哪个区。 */
function zoneOfTitle(title) {
  if (title.startsWith('固定记忆')) return 'fixed';
  if (title.startsWith('滚动摘要')) return 'roll';
  if (title.startsWith('最近详细区')) return 'detail';
  if (title.startsWith('归档索引')) return 'archive';
  return null;
}

/**
 * 解析记忆文件。
 *
 * 兼容旧格式：没有任何新分区标题时，整篇按「固定记忆」处理（旧内容一条不丢）。
 *
 * @returns `{ fixed, roll, detail, archive }`；roll 为 `{id,num,text}[]`。
 */
export function parseMemory(raw) {
  const text = String(raw ?? '').replace(/\r\n?/g, '\n');
  const zones = { fixed: [], roll: [], detail: [], archive: [] };
  let zone = null;
  let sawZone = false;

  for (const line of text.split('\n')) {
    const h1 = /^#\s+(.+?)\s*$/.exec(line);
    if (h1) {
      const z = zoneOfTitle(h1[1]);
      if (z) {
        zone = z;
        sawZone = true;
        continue;
      }
      zone = null; // 其它一级标题（如文件标题）不属于任何区
      continue;
    }
    if (zone === null) continue;
    if (zone === 'fixed') zones.fixed.push(line.replace(/\s+$/, ''));
    else if (zone === 'roll') {
      const r = parseRollLine(line);
      if (r) zones.roll.push(r);
    } else if (zone === 'detail') {
      const t = line.trim();
      if (t !== '' && !t.startsWith('>')) zones.detail.push(line.replace(/\s+$/, ''));
    } else if (zone === 'archive') {
      if (/^-\s+\S/.test(line.trim())) zones.archive.push(line.trim());
    }
  }

  if (!sawZone) {
    // 旧格式：整篇当固定记忆，只丢掉文件标题与引用行
    const legacy = keepPopulatedHeads(
      text
        .split('\n')
        .map((l) => l.replace(/\s+$/, ''))
        .filter((l) => {
          const t = l.trim();
          if (t === '') return false;
          if (t.startsWith('>')) return false;
          if (/^#\s+/.test(t) && !/^##/.test(t)) return false;
          return true;
        }),
    )
      .join('\n')
      .trim();
    return { fixed: legacy, roll: [], detail: [], archive: [] };
  }

  const fixed = keepPopulatedHeads(
    zones.fixed.filter((l) => {
      const t = l.trim();
      if (t === '') return false;
      if (t.startsWith('>')) return false;
      return true;
    }),
  )
    .join('\n')
    .trim();

  const detailLines = keepPopulatedHeads(zones.detail.filter((l) => l.trim() !== ''));
  const detail = detailLines.join('\n').trim();

  return { fixed, roll: zones.roll, detail, archive: zones.archive };
}

/** 渲染整份记忆文件。 */
export function renderMemory(file = DEFAULT_MEMORY_FILE, options = {}) {
  const {
    fixed = '',
    roll = [],
    detail = '',
    archive = [],
    turnLimit = DEFAULT_TURN_LIMIT,
    detailLimit = DEFAULT_DETAIL_LIMIT,
  } = options;

  const rollLines = roll.slice(-turnLimit).map((r) => (typeof r === 'string' ? r : r.text));
  // detail 有两种来源：字符串（外部调用/旧数据）和行数组（appendRolling、pruneMemoryFile
  // 传的是数组）。数组必须逐条处理，不能 String(detail) —— 数组的 String() 会退化成
  // join(',')，把 N 条拼成一行（即历史文件里那行 17K 的 `- R0001 …, - R0002 …`）。
  // 拼成一行后 `.split('\n')` 只剩 1 个元素，`.slice(-detailLimit)` 永远裁不掉，
  // 详细区就会无上限膨胀，最后在 composeMemory 里把滚动摘要挤爆。
  const detailLines = (Array.isArray(detail) ? detail : String(detail ?? '').split('\n'))
    .flatMap((l) => String(l).split('\n'))
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l) => l.trim() !== '')
    .slice(-detailLimit);

  return [
    `# 鲸鱼娘记忆 · ${file}`,
    '',
    '> 小鱼的长期记忆本。每次开口前先看这里；只追加有用的事实，别把寒暄塞进来。',
    '',
    `${ZONE_FIXED}（不自动删除，定期合并去重）`,
    '',
    fixed.trim(),
    '',
    `${ZONE_ROLL}（最多${turnLimit}条，FIFO）`,
    '',
    rollLines.join('\n'),
    '',
    `${ZONE_DETAIL}（最近 ${detailLimit} 轮保留原文，图片/文件用 [图片]/[文件] 占位）`,
    '',
    detailLines.join('\n'),
    '',
  ].join('\n');
}

/** 把记忆组装成要注入的正文（不含横幅）。返回 `{ text, keptRoll, totalRoll }`。 */
export function composeMemory(file = DEFAULT_MEMORY_FILE, options = {}) {
  const maxChars = typeof options.maxChars === 'number' ? options.maxChars : MEMORY_MAX_CHARS;
  const turnLimit = typeof options.turnLimit === 'number' ? options.turnLimit : DEFAULT_TURN_LIMIT;
  const detailLimit = typeof options.detailLimit === 'number' ? options.detailLimit : DEFAULT_DETAIL_LIMIT;

  let raw;
  try {
    raw = readFileSync(memoryPath(file), 'utf8');
  } catch {
    return { text: '', keptRoll: 0, totalRoll: 0 };
  }

  const { fixed, roll, detail, archive } = parseMemory(raw);
  const detailLines = String(detail ?? '')
    .split('\n')
    .filter((l) => l.trim() !== '');

  // 一个字的真内容都没有 → 什么都不注入，别白占提示位
  if (fixed === '' && roll.length === 0 && detailLines.length === 0 && archive.length === 0) {
    return { text: '', keptRoll: 0, totalRoll: 0 };
  }

  const totalRoll = roll.length;
  let keptRoll = roll.slice(-turnLimit);
  let keptDetail = detailLines.slice(-detailLimit);
  let keptFixed = fixed;
  let keptArchive = archive;

  const build = () =>
    [
      `${ZONE_FIXED}（不自动删除）`,
      '',
      keptFixed || '（还没记下固定事实）',
      '',
      `${ZONE_ROLL}（${keptRoll.length}/${turnLimit} 条${totalRoll > turnLimit ? ` · 共 ${totalRoll} 条，更早的已滚出` : ''}）`,
      '',
      keptRoll.map((r) => r.text).join('\n'),
      '',
      `${ZONE_DETAIL}（最近 ${keptDetail.length} 轮）`,
      '',
      keptDetail.join('\n'),
      '',
    ]
      .join('\n')
      .trim();

  let text = build();
  // 超长：先丢最旧的滚动摘要，再丢详细区，最后才动固定记忆
  while (keptRoll.length > 0 && text.length > maxChars) {
    keptRoll = keptRoll.slice(1);
    text = build();
  }
  while (keptDetail.length > 0 && text.length > maxChars) {
    keptDetail = keptDetail.slice(1);
    text = build();
  }
  if (text.length > maxChars) {
    keptArchive = [];
    keptFixed = `${keptFixed.slice(0, Math.max(0, maxChars - 320))}\n…（固定记忆太长，已截断）`;
    text = build();
  }

  return { text, keptRoll: keptRoll.length, totalRoll };
}

/** 读记忆正文（供自检/调试）。 */
export function readMemory(file = DEFAULT_MEMORY_FILE, maxChars = MEMORY_MAX_CHARS, turnLimit = DEFAULT_TURN_LIMIT) {
  return composeMemory(file, { maxChars, turnLimit }).text;
}

/** @deprecated 旧接口：只剥骨架、不分区。 */
export function memoryBody(raw) {
  return String(raw ?? '')
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim();
      return t !== '' && !t.startsWith('#') && !t.startsWith('>');
    })
    .join('\n')
    .trim();
}

/** 确保记忆文件存在，返回路径。 */
export function ensureMemoryFile(file = DEFAULT_MEMORY_FILE, turnLimit = DEFAULT_TURN_LIMIT) {
  const p = memoryPath(file);
  if (!existsSync(p)) {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, memoryTemplate(file, turnLimit), 'utf8');
  }
  return p;
}

/** 下一个可用的 R 编号（四位）。 */
export function nextTurnId(file = DEFAULT_MEMORY_FILE) {
  let raw = '';
  try {
    raw = readFileSync(memoryPath(file), 'utf8');
  } catch {
    return 'R0001';
  }
  const { roll, detail } = parseMemory(raw);
  let max = 0;
  for (const r of roll) if (r.num > max) max = r.num;
  for (const line of String(detail ?? '').split('\n')) {
    const m = /R(\d+)/.exec(line);
    if (m && Number(m[1]) > max) max = Number(m[1]);
  }
  return `R${String(max + 1).padStart(4, '0')}`;
}

/**
 * 归档区固定只放这一行（不给逐日清单）。
 *
 * 为什么：归档文件已经在归档目录里一天一个文件了，索引只是重复记账——
 * 模型看它没意义，逐日条数纯占 maxChars 预算。文件里、注入正文都用这一行。
 *
 * 2026-11-24：从「`<DSH_HOME>/archive/<记忆文件名去掉.md>/`」改成**直接写绝对路径**
 * ——原写法还得自己换算，主人说「一次找不到」，现在写出来就是能直接打开的那种。
 */
export function archiveHint(file = DEFAULT_MEMORY_FILE) {
  return `- 归档文件在 \`${archiveDir(file)}\`，一天一个 \`YYYY-MM-DD.md\`。要翻某天直接读那个文件，这里不列清单。`;
}

/**
 * 归档索引区归一化：永远只留一行目录规则，不记归档文件名、不记条数。
 *
 * 历史：旧实现每次归档都往索引里 `push` 一行「archive/<stem>/YYYY-MM-DD.md（N 条）」，
 * 同一天能堆几十行，一天天滚下去单是索引就能涨到上万字符，把注入正文的 maxChars
 * 预算吃光（composeMemory 先丢滚动摘要、再丢详细区，最后才丢索引），滚动摘要因此
 * 永远进不了提示词。
 *
 * 2026-11-24 主人要求彻底不写这些：归档文件本身还在 `archive/<stem>/` 目录里，
 * 一天一个 `YYYY-MM-DD.md`，要翻某天自己 glob 就行，不值得占提示词额度。
 * 所以这里不看输入，固定返回 `[ARCHIVE_HINT]`。
 */
export function mergeArchiveIndex(_lines, file = DEFAULT_MEMORY_FILE) {
  return [];
}

/**
 * 把条目追加进 archive/<stem>/YYYY-MM-DD.md，**按 R 编号去重**。
 *
 * 2026-12-08 主人改的规则：摘要一生成就落 archive（写它自己那天），
 * 滚动区只当「最近 N 条」的缓存 —— 满了直接丢最旧，不再靠「顶出那一刻」才补写。
 * 所以这里要伺候两种来源：
 *   ① 刚生成的那条 —— 正常情况下文件里一定没有它，去重只当保险；
 *   ② 被顶出滚动区的那批 —— 改规则之前它们只活在滚动区里，
 *      顶掉瞬间靠这里的去重补录一次，既不重复也不丢。
 *
 * 按条目自己那一行的时间分组落盘（2026-11-30 主人指出的 bug）：
 * 以前用「写入这一刻」的日期当文件名，跨零点时会整批塞进新一天，
 * 2026-11-27.md 里躺着一堆 [2026-11-26 21:53] 的条目就是这么来的。
 *
 * 索引区不再记「哪天哪个文件几条」（见 mergeArchiveIndex）。
 *
 * @returns 实际写入的文件条数（全部去重命中就是 0）
 */
export function archiveAppend(file, entries) {
  const list = (entries ?? [])
    .map((r) => String((typeof r === 'string' ? r : r?.text) ?? ''))
    .filter((t) => t.trim() !== '');
  if (list.length === 0) return 0;
  const dir = archiveDir(file);
  mkdirSync(dir, { recursive: true });
  const fallbackDay = localDay();
  const groups = new Map();
  for (const text of list) {
    const m = /^\s*-\s*(R\d+)\s+\[(\d{4}-\d{2}-\d{2})/.exec(text);
    const day = m ? m[2] : fallbackDay;
    if (!groups.has(day)) groups.set(day, []);
    groups.get(day).push({ id: m ? m[1] : '', text });
  }
  let written = 0;
  for (const [day, rows] of [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    const dest = join(dir, `${day}.md`);
    let existing = '';
    try {
      existing = readFileSync(dest, 'utf8');
    } catch {
      existing = '';
    }
    const have = new Set();
    for (const hit of existing.matchAll(/\bR\d+\b/g)) have.add(hit[0]);
    const fresh = rows.filter((r) => r.id === '' || !have.has(r.id));
    if (fresh.length === 0) continue;
    const head = existing === '' ? `# ${memoryStem(file)} 归档 · ${day}\n\n` : existing.endsWith('\n') ? '' : '\n';
    appendFileSync(dest, `${head}${fresh.map((r) => r.text).join('\n')}\n`, 'utf8');
    written += fresh.length;
  }
  return written;
}

/**
 * 认出来当前会话是哪个 QQ 群，返回写进摘要行的小标签（如 `群1034296247`）。
 *
 * 来源只有会话 id：onebot 插件按 chatId 生成会话 id（`onebot-group-1034296247-xxxx`、
 * `onebot-private-1234567890-xxxx`），所以不用跨插件取数据、也不依赖工作目录。
 * 认不出来（Web 会话、别的通道、会话 id 被改过）时返回空串，摘要行格式保持原样。
 *
 * 只标群聊：私聊不加标签（群号才是「这条摘要在哪个群说的」的关键信息）。
 */
export function detectChatTag(agent) {
  const id = agent?.session?.id;
  if (typeof id !== 'string') return '';
  const m = /^onebot-group-(\d+)/.exec(id);
  return m ? `群${m[1]}` : '';
}

/**
 * 内容块 → 一行纯文本。图片/文件这类非文字块只用 `[图片]`/`[文件]` 标出类型，
 * 不带路径、不带字节数（详细区是给人看和给模型当线索的，不是附件清单）。
 * 工具调用/思考不是「说出来的话」，返回空串（调用方会跳过）。
 */
/**
 * 本地时间戳 `YYYY-MM-DD HH:mm`（滚动摘要用 —— 跟人看表的时间一致，别再写 UTC）。
 * 机器时区就是北京时间，取本地时区即北京；withSeconds 为 true 时带秒。
 */
export function localStamp(date = new Date(), withSeconds = false) {
  const pad = (n) => String(n).padStart(2, '0');
  const d = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const t = withSeconds ? `${hm}:${pad(date.getSeconds())}` : hm;
  return `${d} ${t}`;
}

/** 本地日期 `YYYY-MM-DD`（归档按本地日期切文件，跨零点别按 UTC 算） */
export function localDay(date = new Date()) {
  return localStamp(date).slice(0, 10);
}

/** 本地时间戳带毫秒，日志用 */
export function localLogStamp(date = new Date()) {
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${localStamp(date, true)}.${ms}`;
}

export function blockText(block) {
  if (!block || typeof block !== 'object') return '';
  switch (block.type) {
    case 'text':
      return typeof block.text === 'string' ? block.text : '';
    case 'image':
      return '[图片]';
    case 'file':
      return '[文件]';
    default:
      return '';
  }
}

/** 消息 content（块数组）→ 一行纯文本；思考块不进正文。 */
export function messageLineText(content) {
  const blocks = Array.isArray(content) ? content : [];
  const parts = [];
  for (const block of blocks) {
    const text = blockText(block);
    if (text !== '') parts.push(text);
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * 这条 `user/message` 是不是「有人真的在说话」的轮次入口。
 *
 * 人类在 Web/CLI 里打的字是 `source.kind === 'user'`；QQ 通道（群聊、私聊）由 onebot
 * 插件把用户消息写进会话，`source.kind` 是 `'plugin:dsh-onebot'`。以前只认前一种，
 * 于是群聊/私聊的原文永远进不了详细区（详细区一直是空的，摘要也拿不到原话）。
 *
 * 注意不能放宽成「所有 plugin: 前缀」：`plugin:openviking-memory` 这类是系统注入的
 * 上下文，会被当成主人发言污染详细区，所以只放行 onebot。
 */
export function isHumanSource(event) {
  const kind = event?.data?.source?.kind;
  if (typeof kind !== 'string' || kind === '') return false;
  if (kind === 'user') return true;
  return kind.startsWith('plugin:dsh-onebot');
}

// onebot 插件在原文前加的标签（可能叠好几个）：`[16:41 测试用户(1234567890)]`，
// 前面还可能带回复闸的 `[受限用户:仅问答]`。
const ONEBOT_PREFIX_RE = /^\s*(?:\[[^\]\n]*\]\s*)+/;
const ONEBOT_LEADING_TAG_RE = /\[([^\]\n]*)\]/g;
// onebot 插件把正文包在 <user_message qq="…" nickname="…">…</user_message> 里
const ONEBOT_WRAPPER_TAG_RE = /<\/?user_message\b[^>]*>/gi;
const ONEBOT_ATTR_RE = /\b(nickname|qq)="([^"]*)"/gi;
const ONEBOT_PREFIX_SPEAKER_RE = /^\S+\s+(.+?)\s*[（(]\d+[）)]\s*$/;

/**
 * 人类轮次的一句话原文 + 说话人。
 *
 * onebot 的消息长这样（`[16:41 测试用户(1234567890)]` 前缀 + 包装标签）：
 *
 *     [16:41 测试用户(1234567890)] <user_message qq="1234567890" nickname="测试用户">
 *     咕咕嘎嘎
 *     </user_message>
 *
 * 详细区要的是「测试用户：咕咕嘎嘎」这种干净一行，所以把前缀和包装标签剥掉，
 * 说话人优先取 `nickname` 属性，取不到再从前缀里抠（`16:41 测试用户(1234567890)` → `测试用户`）。
 * 非 onebot 消息原样返回，speaker 为空（调用方回落到「主人」）。
 */
export function humanTurnParts(event) {
  const raw = messageLineText(event?.data?.content);
  const fromOnebot = String(event?.data?.source?.kind ?? '').startsWith('plugin:dsh-onebot');
  if (!fromOnebot && !/<user_message\b/i.test(raw)) return { text: raw, speaker: '', qq: '' };
  let speaker = '';
  let qq = '';
  let m;
  ONEBOT_ATTR_RE.lastIndex = 0;
  while ((m = ONEBOT_ATTR_RE.exec(raw)) !== null) {
    if (m[1].toLowerCase() === 'nickname' && m[2].trim() !== '') speaker = m[2].trim();
    else if (m[1].toLowerCase() === 'qq') qq = m[2].trim();
  }
  if (speaker === '') {
    const lead = ONEBOT_PREFIX_RE.exec(raw);
    if (lead) {
      ONEBOT_LEADING_TAG_RE.lastIndex = 0;
      let t;
      while ((t = ONEBOT_LEADING_TAG_RE.exec(lead[0])) !== null) {
        const pm = ONEBOT_PREFIX_SPEAKER_RE.exec(t[1].trim());
        if (pm) {
          speaker = pm[1].trim();
          break;
        }
      }
    }
  }
  const text = raw
    .replace(ONEBOT_WRAPPER_TAG_RE, ' ')
    .replace(ONEBOT_PREFIX_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return { text, speaker, qq };
}

function clipText(text, max) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** 会话事件时间（毫秒）→ `YYYY-MM-DD HH:mm` 本地时间。 */
function formatEventTime(value) {
  const date = typeof value === 'number' ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 从会话表面取最近 limit 轮的真实原文，一行一轮：
 * `- [时间 · 群1034296247] 主人：… ｜ 小鱼：…`。
 *
 * 只认人类自己打的 user/message（`source.kind === 'user'`，以及 QQ 通道的
 * `'plugin:dsh-onebot'`，见 `isHumanSource`）；runtime-context、compact-checkpoint
 * 这些系统注入不算一轮。图片/文件块用占位符，思考不进正文；
 * 一轮里多次发言只留最后一段正文（工具循环里的中间话不算）。
 *
 * 说话人：onebot 消息优先用 `nickname`（详细区写成 `测试用户：…`），没有就回落到「主人」。
 *
 * 群聊会话的每行会带上群号（跟 `appendRolling` 的摘要行格式一致），Web/私聊
 * 认不出会话 id 就不带。这样「当前会话在详细区里的行」能被区分出来。
 *
 * 拿不到会话（离线调用、scope 里没有 session）时返回 null，调用方回落到摘要行。
 */
export function recentTurnLines(agent, limit = DEFAULT_DETAIL_LIMIT, options = {}) {
  const session = agent?.session;
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes) || limit <= 0) return null;
  const maxUserChars = typeof options.maxUserChars === 'number' ? options.maxUserChars : 400;
  const maxAssistantChars = typeof options.maxAssistantChars === 'number' ? options.maxAssistantChars : 400;
  const chatTag = detectChatTag(agent);
  const tag = chatTag ? ` · ${chatTag}` : '';
  const turns = [];
  let current = null;
  for (const seq of nodes) {
    const event = session.eventAt?.(seq);
    if (!event) continue;
    if (event.type === 'user/message') {
      // 系统注入（runtime-context / compact-checkpoint / 审批提示）不算一轮，也不切断
      // 归属：实际会话里它会插在人话和回复之间，切了就丢回复。
      // QQ 通道（群聊/私聊）的 kind 是 'plugin:dsh-onebot'，见 isHumanSource。
      if (!isHumanSource(event)) continue;
      const said = humanTurnParts(event);
      current = { time: event.time, user: said.text, speaker: said.speaker, assistant: '' };
      turns.push(current);
    } else if (event.type === 'assistant/message' && current) {
      const text = messageLineText(event.data?.message?.content);
      if (text !== '') current.assistant = text;
    }
  }
  const kept = turns.filter((turn) => turn.user !== '' || turn.assistant !== '').slice(-limit);
  return kept.map((turn) => {
    const parts = [];
    const who = turn.speaker !== '' ? turn.speaker : '主人';
    if (turn.user !== '') parts.push(`${who}：${clipText(turn.user, maxUserChars)}`);
    if (turn.assistant !== '') parts.push(`小鱼：${clipText(turn.assistant, maxAssistantChars)}`);
    return `- [${formatEventTime(turn.time)}${tag}] ${parts.join(' ｜ ')}`;
  });
}

/**
 * 把详细区整段换成给定的行（每轮 idle 刷新一次）。内容没变就不写盘。
 */
function rewriteDetail(file, detailLines, options = {}) {
  const turnLimit = typeof options.turnLimit === 'number' ? options.turnLimit : DEFAULT_TURN_LIMIT;
  const detailLimit = typeof options.detailLimit === 'number' ? options.detailLimit : DEFAULT_DETAIL_LIMIT;
  const p = memoryPath(file);
  let raw;
  try {
    raw = readFileSync(p, 'utf8');
  } catch {
    return false;
  }
  const { fixed, roll, detail, archive } = parseMemory(raw);
  const nextDetail = detailLines.map((l) => String(l).replace(/\s+$/, '')).filter((l) => l.trim() !== '').slice(-detailLimit);
  const currentDetail = String(detail ?? '')
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l) => l.trim() !== '')
    .slice(-detailLimit);
  if (nextDetail.join('\n') === currentDetail.join('\n')) return false;
  writeFileSync(
    p,
    renderMemory(file, { fixed, roll, detail: nextDetail, archive, turnLimit, detailLimit }),
    'utf8',
  );
  return true;
}

/**
 * 追加一轮滚动摘要：只写滚动区（超出的最旧条目归档），不碰最近详细区。
 * 详细区由 idle 钩子每轮单独用 recentTurnLines 刷新真实原文。
 *
 * `options.tag` 是来源标签（见 `detectChatTag`），有值时拼在时间后面：
 * `- R0001 [2026-11-20 18:30 · 群1034296247] 摘要：…`。解析侧只认行首的 `R\d+`，
 * 括号里多一段不会影响滚动/详细/归档的读回。
 *
 * @returns `{ id, path, archived }`
 */
export function appendRolling(file = DEFAULT_MEMORY_FILE, summary, options = {}) {
  const turnLimit = typeof options.turnLimit === 'number' ? options.turnLimit : DEFAULT_TURN_LIMIT;
  const detailLimit = typeof options.detailLimit === 'number' ? options.detailLimit : DEFAULT_DETAIL_LIMIT;
  const p = memoryPath(file);
  ensureMemoryFile(file, turnLimit);

  const { fixed, roll, detail, archive } = parseMemory(readFileSync(p, 'utf8'));
  const id = nextTurnId(file);
  const stamp = options.time ?? localStamp();
  const tag = typeof options.tag === 'string' && options.tag.trim() !== '' ? ` · ${options.tag.trim()}` : '';
  const line = `- ${id} [${stamp}${tag}] 摘要：${String(summary).trim()}`;

  const nextRoll = [...roll, { id, num: Number(id.slice(1)), text: line }];
  const overflow = nextRoll.length > turnLimit ? nextRoll.slice(0, nextRoll.length - turnLimit) : [];
  const keptRoll = nextRoll.slice(-turnLimit);

  // 2026-12-08 主人定的规则：这条摘要当场落到它自己那天的 archive 文件里；
  // 滚动区只是最近 turnLimit 条的缓存，满了直接丢最旧（丢之前顺手去重补录一次，
  // 兜住改规则之前只活在滚动区里的老条目）。索引区不再写，见 mergeArchiveIndex。
  archiveAppend(file, [{ id, text: line }]);
  if (overflow.length > 0) archiveAppend(file, overflow);
  const nextArchive = mergeArchiveIndex(archive, file);

  writeFileSync(
    p,
    renderMemory(file, {
      fixed,
      roll: keptRoll,
      detail,
      archive: nextArchive,
      turnLimit,
      detailLimit,
    }),
    'utf8',
  );
  return { id, path: p, archived: overflow.length };
}

/**
 * 把滚动区裁到 turnLimit 条、详细区裁到 detailLimit 条（超出的归档）。
 * 固定记忆原样保留。写盘是显式动作，组装热路径不会调用。
 */
export function pruneMemoryFile(file = DEFAULT_MEMORY_FILE, turnLimit = DEFAULT_TURN_LIMIT, options = {}) {
  const detailLimit = typeof options.detailLimit === 'number' ? options.detailLimit : DEFAULT_DETAIL_LIMIT;
  const p = memoryPath(file);
  let raw;
  try {
    raw = readFileSync(p, 'utf8');
  } catch {
    return { path: p, before: 0, after: 0, archived: 0 };
  }
  const { fixed, roll, detail, archive } = parseMemory(raw);
  const overflow = roll.length > turnLimit ? roll.slice(0, roll.length - turnLimit) : [];
  const keptRoll = roll.slice(-turnLimit);
  const keptDetail = String(detail ?? '')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .slice(-detailLimit);

  if (options.archive !== false && overflow.length > 0) archiveAppend(file, overflow);
  const nextArchive = mergeArchiveIndex(archive, file);

  writeFileSync(
    p,
    renderMemory(file, {
      fixed,
      roll: keptRoll,
      detail: keptDetail,
      archive: nextArchive,
      turnLimit,
      detailLimit,
    }),
    'utf8',
  );
  return { path: p, before: roll.length, after: keptRoll.length, archived: overflow.length };
}

/** 组装注入文本（含横幅），供自检/调试。 */
export function memorySectionText(
  file = DEFAULT_MEMORY_FILE,
  maxChars = MEMORY_MAX_CHARS,
  turnLimit = DEFAULT_TURN_LIMIT,
) {
  const { text } = composeMemory(file, { maxChars, turnLimit });
  const path = memoryPath(file);
  if (!text) return [`【鲸鱼记忆 · ${file}】`, `记忆文件还是空的（或不存在）：${path}`, '小鱼可以随时把重要的事写进去。'].join('\n');
  return [`【鲸鱼记忆 · ${file}】`, `文件：${path}`, '', text].join('\n');
}

/**
 * 挂载记忆。
 *
 * config：
 *   - `variableName` prompt 变量名（默认 whale_memory）—— **多预设隔离靠它**
 *   - `file`         记忆文件名（默认 whale-loli.md）—— 隔离的第二层
 *   - `maxChars`     注入总长上限（默认 16000）
 *   - `turnLimit`    滚动摘要上限（默认 80）
 *   - `detailLimit`  详细区保留轮数（默认 5）
 *   - `emitSection`  置 true 时**额外**注册独立 section
 *   - `sectionName`  该 section 的名字（emitSection 时用）
 *   - `disabled`     置 true 完全不挂载
 */
export function apply(ctx, config = {}) {
  if (config.disabled === true) return;

  const file = typeof config.file === 'string' && config.file ? config.file : DEFAULT_MEMORY_FILE;
  const maxChars = typeof config.maxChars === 'number' ? config.maxChars : MEMORY_MAX_CHARS;
  const turnLimit = typeof config.turnLimit === 'number' ? config.turnLimit : DEFAULT_TURN_LIMIT;
  const detailLimit = typeof config.detailLimit === 'number' ? config.detailLimit : DEFAULT_DETAIL_LIMIT;
  const variableName =
    typeof config.variableName === 'string' && config.variableName ? config.variableName : DEFAULT_VARIABLE;

  /**
   * 每次都重新读盘：改完文件下一个模型步就生效，不用重载宿主。
   *
   * 注意两点：
   * 1. 必须返回**字符串** —— 变量值为空串时 interpolate 只是替换成空，不会报错。
   * 2. **文件空（或不存在）时也要给出绝对路径**。否则新预设开局记忆是空骨架，
   *    agent 拿到的是一段空白，连该往哪个文件写都不知道（只能靠猜 ~/.dsh/…）。
   *    所以空文件回一段带路径的提示，注入标记也照样出现，便于审计。
   */
  const read = () => {
    const path = memoryPath(file);
    try {
      const { text } = composeMemory(file, { maxChars, turnLimit, detailLimit });
      if (!text) {
        return [
          `【鲸鱼记忆 · ${file}】`,
          `文件：${path}`,
          '（现在还是空的 —— 想到什么就直接写进这个文件；只写这一个，别动别的预设的记忆。）',
        ].join('\n');
      }
      return `【鲸鱼记忆 · ${file}】\n文件：${path}\n\n${text}`;
    } catch (err) {
      // 读失败也要让 agent 知道路径，而不是默默变成空串
      return [`【鲸鱼记忆 · ${file}】`, `文件：${path}`, `（这次没读出来：${String(err?.message ?? err)}）`].join('\n');
    }
  };

  // 主通道：变量。人设 prefix 里写 {{variableName}}，随 complete section 一起进提示。
  // 容错：少了 systemPrompt 服务时不能让整个预设被判 invalid（那会让四个预设全挂），
  // 只在控制台留一句警告，写入工具照常注册。
  ctx.effect(() => {
    const prompt = ctx.systemPrompt;
    if (typeof prompt?.variable !== 'function') {
      console.warn(`[whale-memory] 当前作用域没有 systemPrompt.variable，记忆 ${file} 这一轮不会自动注入`);
      return () => {};
    }
    return prompt.variable(variableName, read);
  }, `whale-memory.variable(${variableName})`);

  // 写入通道已移到 whale-autonote 插件：每轮 idle 由它自动摘要并写滚动区/详细区。
  // 不再注册 whale_memory_*_add 工具——人设里也不该让模型主动调它（会自循环，实测一轮 38 次）。

  /**
   * 每轮结束（agent 转为 idle）时，把超出 turnLimit 的滚动条目**归档并瘦身文件**。
   *
   * 为什么放这里而不是 `read()`：`read()` 是组装热路径（每次组装都会跑），
   * 在那里写盘既慢又容易和 agent 自己的编辑打架 —— `pruneMemoryFile` 的注释里
   * 也写明了「组装热路径不会调用」。而 idle 一轮只发生一次，时机正好。
   *
   * 不这么做的话：注入会按 turnLimit 截断（只喂最新 80 条），但文件本身无限增长，
   * `archive/` 目录永远空着 —— 与「超过 80 条就不断覆盖」的约定不符。
   *
   * 注意：最近详细区的写入不在这个钩子里——它由 whale-autonote 插件负责（每轮 idle
   * 摘要后，把带「已摘要/未摘要」标记的详细区行增量追加进来）。
   */
  ctx.effect(
    () =>
      typeof ctx.on === 'function' &&
      ctx.on('agent/status', ({ agent, status }) => {
        if (status !== 'idle') return;
        try {
          const { totalRoll } = composeMemory(file, { maxChars, turnLimit, detailLimit });
          if (totalRoll > turnLimit) pruneMemoryFile(file, turnLimit, { detailLimit });
        } catch {
          // 整理失败不影响对话
        }
      }),
    `whale-memory.trim(${file})`,
  );

  // 备用通道：仅在明确要求时注册独立 section（非 complete 预设才用得上）。
  if (config.emitSection === true) {
    const sectionName =
      typeof config.sectionName === 'string' && config.sectionName ? config.sectionName : MEMORY_SECTION;
    ctx.effect(
      () =>
        ctx.systemPrompt.section({
          name: sectionName,
          order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') - 1,
          text: read,
          interpolate: false,
        }),
      `whale-memory.section(${sectionName})`,
    );
  }

  // 挂载标记：宿主到底加载了哪一版 memory.js（ESM 缓存会让人误判，只认这行日志）。
  try {
    appendFileSync(
      `${dshHome()}/whale-memory.log`,
      `${localLogStamp()} whale-memory mounted ${MEMORY_BUILD} (file=${file})\n`,
      'utf8',
    );
  } catch {
    // 日志失败不影响功能
  }
}

export default { name, inject, apply };
