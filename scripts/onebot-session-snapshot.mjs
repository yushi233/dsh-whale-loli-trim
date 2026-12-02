// 一次性诊断脚本：快照 onebot 的会话绑定状态，供重启前后对比。
// 用法: node scripts/onebot-session-snapshot.mjs <输出路径>
import fs from 'node:fs'
import path from 'node:path'

const out = process.argv[2]
if (!out) {
  console.error('need output path')
  process.exit(2)
}
const HOME = process.env.DSH_HOME ?? path.join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.dsh')
const MEDIA = path.join(HOME, 'media', 'onebot')
const SESSIONS = path.join(HOME, 'sessions', '--E-ds_harness_zone--')

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return fallback }
}

function statSafe(p) {
  try {
    const s = fs.statSync(p)
    return { mtime: new Date(s.mtimeMs).toISOString(), size: s.size }
  } catch { return null }
}

const mapping = readJson(path.join(MEDIA, 'chat-sessions.json'), {})
const retired = readJson(path.join(MEDIA, 'retired-sessions.json'), [])
const switchable = readJson(path.join(MEDIA, 'switchable-sessions.json'), {})

const sessions = []
if (fs.existsSync(SESSIONS)) {
  for (const name of fs.readdirSync(SESSIONS)) {
    if (!/^onebot-private-2205265514/.test(name) && name !== 'onebot-private-2205265514') continue
    const f = path.join(SESSIONS, name, 'session.v4.jsonl.zstd')
    sessions.push({ id: name, log: statSafe(f) })
  }
}
sessions.sort((a, b) => String(a.log?.mtime).localeCompare(String(b.log?.mtime)))

const logFile = path.join(HOME, 'whale-onebot-resume.log')
let resumeLogTail = []
if (fs.existsSync(logFile)) {
  resumeLogTail = fs.readFileSync(logFile, 'utf8').trim().split('\n').slice(-40)
}

const snap = {
  takenAt: new Date().toISOString(),
  home: HOME,
  privateMapping: mapping['private:2205265514'] ?? null,
  allMapping: mapping,
  retiredPrivate: (Array.isArray(retired) ? retired : []).filter((x) => String(x).includes('2205265514')),
  retiredCount: Array.isArray(retired) ? retired.length : null,
  switchablePrivate: switchable['private:2205265514'] ?? null,
  sessionDirs: sessions,
  mappingFile: statSafe(path.join(MEDIA, 'chat-sessions.json')),
  retiredFile: statSafe(path.join(MEDIA, 'retired-sessions.json')),
  resumeLog: statSafe(logFile),
  resumeLogTail
}
fs.writeFileSync(out, JSON.stringify(snap, null, 2), 'utf8')
console.log(`snapshot → ${out}`)
console.log(`  private mapping : ${JSON.stringify(snap.privateMapping)}`)
console.log(`  retired private : ${snap.retiredPrivate.join(', ') || '(none)'}`)
console.log(`  session dirs    : ${sessions.length}（最新 ${sessions.at(-1)?.id ?? '-'}）`)
console.log(`  resume log      : ${snap.resumeLog ? snap.resumeLog.size + 'B @ ' + snap.resumeLog.mtime : '不存在'}`)
