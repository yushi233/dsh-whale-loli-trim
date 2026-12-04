#!/usr/bin/env node
// 一键修复：dsh-whale-trim 的裁剪（宿主级 surface replace）和 billion-context
// 的折叠快照失配后，长聊会话会持续报
//   messages.2: tool_use ids were found without tool_result blocks ...
//   INVALID_REQUEST 400
// 本脚本把该会话从 bili 的折叠存储里摘出去（bili sessions archive），
// bili 下一次请求会退回 dsh 的原始 session 记录重新建 fold。
//
// 用法：
//   node fix-bili-session.mjs                  # 列出 bili 里的 dsh 会话，认准出问题那条
//   node fix-bili-session.mjs <sessionId>      # 归档该会话（bili sessions archive）
//
// 可选环境变量：
//   BILI_DIST  bili 的 dist/index.js 路径。
//              默认 <DSH_HOME>/profiles/web/node_modules/billion-context/dist/index.js
//   BILI_DATA  bili 数据目录。默认 ~/.local/share/billion-context/sessions
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);

const dshHome = process.env.DSH_HOME ?? path.join(homedir(), '.dsh');
const biliDist = process.env.BILI_DIST ?? path.join(
  dshHome, 'profiles', 'web', 'node_modules', 'billion-context', 'dist', 'index.js',
);
const biliData = process.env.BILI_DATA ?? path.join(
  homedir(), '.local', 'share', 'billion-context', 'sessions',
);

function listSessions() {
  const dbPath = path.join(biliData, 'index.db');
  if (!existsSync(dbPath)) {
    console.error(`找不到 bili 数据库：${dbPath}`);
    console.error('请用 BILI_DATA 指向 billion-context/sessions 目录。');
    return false;
  }
  // 只读打开，不触发 bili 的存储初始化；sqlite 是唯一持久副本但读不需要写锁。
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    let rows;
    try {
      rows = db.prepare(
        "SELECT session_id, host_title, status, updated_at FROM sessions WHERE namespace = 'dsh' ORDER BY updated_at DESC LIMIT 40",
      ).all();
    } catch {
      rows = db.prepare(
        'SELECT session_id, host_title, status, updated_at FROM sessions ORDER BY updated_at DESC LIMIT 40',
      ).all();
    }
    for (const r of rows) {
      const when = new Date(Number(r.updated_at)).toISOString().replace('T', ' ').slice(0, 16);
      console.log(`${String(r.status).padEnd(9)} ${when}  ${r.session_id}  ${r.host_title ?? ''}`);
    }
    return true;
  } finally {
    db.close();
  }
}

const id = process.argv[2];
if (!id) {
  if (!listSessions()) process.exit(1);
  console.log('\n用法：node fix-bili-session.mjs <sessionId>');
  process.exit(0);
}

if (!existsSync(biliDist)) {
  console.error(`找不到 bili：${biliDist}`);
  console.error('请用 BILI_DIST 指向 billion-context/dist/index.js 的实际位置。');
  process.exit(1);
}
console.log(`归档 bili 会话 ${id} ...`);
const out = execFileSync(process.execPath, [biliDist, 'sessions', 'archive', id], {
  encoding: 'utf8',
  env: { ...process.env, BILI_SILENT: '1' },
});
console.log(out.trim());
console.log('\n如果 dsh 仍报同一条错，重启一次 dsh（bili 内存里还留着旧的 fold id）。');
