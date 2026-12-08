// 验 archiveAppend：摘要生成即落盘、按条目自己的日期分文件、按 R 编号去重。
// 跑法：node test/archive-append.mjs
import { mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HOME = join(tmpdir(), 'whale-archive-append-test');
rmSync(HOME, { recursive: true, force: true });
mkdirSync(HOME, { recursive: true });
process.env.DSH_HOME = HOME;

const { archiveAppend } = await import(pathToFileURL(join(ROOT, 'src', 'memory.js')).href);
const FILE = 'whale-test.md';
const DIR = join(HOME, 'archive', 'whale-test');

const A = '- R9001 [2026-12-08 10:00] 摘要：第一条';
const B = '- R9002 [2026-12-07 23:59] 摘要：昨天的';
const C = '- R9003 [2026-12-08 11:00] 摘要：第二条';
const D = '- R9003 [2026-12-08 11:00] 摘要：第二条（重复投喂）';

let pass = 0;
let fail = 0;
const t = (name, cond, extra = '') => {
  if (cond) {
    pass++;
    console.log('  ok   ' + name);
  } else {
    fail++;
    console.log('  FAIL ' + name + (extra ? '  → ' + extra : ''));
  }
};
const read = (d) => (existsSync(join(DIR, d + '.md')) ? readFileSync(join(DIR, d + '.md'), 'utf8') : '');

console.log('1) 单条生成即落盘（写它自己那天）');
t('返回写入 1 条', archiveAppend(FILE, [A]) === 1);
const f8 = read('2026-12-08');
t('2026-12-08.md 里有 R9001', f8.includes('R9001'));
t('文件头正确', f8.startsWith('# whale-test 归档 · 2026-12-08'));
t('没生成 2026-12-07.md', read('2026-12-07') === '');

console.log('2) 同一条再喂一次 → 去重，不写第二行');
t('返回 0', archiveAppend(FILE, [A]) === 0);
t('R9001 只出现 1 次', (read('2026-12-08').match(/R9001/g) || []).length === 1);

console.log('3) 跨天：不同日期的条目各进各的文件');
t('返回写入 2 条', archiveAppend(FILE, [B, C]) === 2);
const f7 = read('2026-12-07');
t('B 落进 2026-12-07.md', f7.includes('R9002'));
t('2026-12-07.md 文件头正确', f7.startsWith('# whale-test 归档 · 2026-12-07'));
t('C 落进 2026-12-08.md', read('2026-12-08').includes('R9003'));

console.log('4) 同一批里混着已存在 + 新的');
t('只写新的那条（返回 1）', archiveAppend(FILE, [D, '- R9004 [2026-12-08 12:00] 摘要：新的']) === 1);
const f8b = read('2026-12-08');
t('R9003 仍只 1 次', (f8b.match(/R9003/g) || []).length === 1);
t('R9004 写进去了', f8b.includes('R9004'));

console.log('5) 不重复写文件头');
t('12-08 文件头只 1 次', (f8b.match(/# whale-test 归档/g) || []).length === 1);

console.log('6) 空输入 / 脏输入不炸');
t('空数组返回 0', archiveAppend(FILE, []) === 0);
t('无参数返回 0', archiveAppend(FILE, null) === 0);
t('空串被过滤', archiveAppend(FILE, ['   ', '']) === 0);

console.log('7) 没有日期标签的条目 → 落到今天');
const today = new Date();
const pad = (n) => String(n).padStart(2, '0');
const dayKey = today.getFullYear() + '-' + pad(today.getMonth() + 1) + '-' + pad(today.getDate());
t('返回 1', archiveAppend(FILE, ['- 没有编号也没有日期的一行']) === 1);
t('落进今天 ' + dayKey, read(dayKey).includes('没有编号也没有日期的一行'));

console.log('');
console.log(pass + ' passed, ' + fail + ' failed');
process.exit(fail === 0 ? 0 : 1);
