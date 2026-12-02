// memory 行自检：row: memory 分派到包内 src/memory.js（不再依赖 dsh-whale-loli），
// 注册提示变量、能读到文件路径提示，并在 %DSH_HOME%\whale-memory.log 落 mounted 行。
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'whale-memory-row-'))
process.env.DSH_HOME = home

const vars = new Map()
const child = {
  systemPrompt: {
    variable(name, read) {
      vars.set(name, read)
      return () => {}
    },
    getSectionOrder: () => 0,
    section: () => () => {},
  },
  effect(fn) {
    try {
      const disposer = fn()
      return typeof disposer === 'function' ? disposer : () => {}
    } catch {
      return () => {}
    }
  },
  on() {
    return () => {}
  },
}

const { apply } = await import('../src/index.js')
// 只把 inject 的分派当入口：宿主会用子 fiber 调 callback。
apply({ inject(deps, cb) { cb(child) } }, {
  row: 'memory',
  file: 'whale-test-memory.md',
  variableName: 'whale_test_memory',
  maxChars: 32000,
})

let passed = 0
let failed = 0
function assert(cond, message) {
  if (cond) {
    passed += 1
    console.log('ok   ' + message)
  } else {
    failed += 1
    console.error('FAIL ' + message)
  }
}

assert(vars.has('whale_test_memory'), '注册了提示变量 whale_test_memory')
const rendered = vars.get('whale_test_memory')?.() ?? ''
assert(rendered.includes('whale-test-memory.md'), '变量正文带记忆文件名')
assert(rendered.includes(join(home, 'whale-test-memory.md')), '变量正文带记忆文件绝对路径')

const logPath = join(home, 'whale-memory.log')
assert(existsSync(logPath), '写了 whale-memory.log')
assert(existsSync(logPath) && readFileSync(logPath, 'utf8').includes('whale-memory mounted'), '日志里有 mounted 行')

if (failed > 0) throw new Error(`${failed} failed`)
console.log(`\n${passed} passed`)
