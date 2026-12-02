/**
 * 把本 bundle 打包成 tarball 并装进 DSH profile。
 *
 * 为什么不用 `link:` + 目录联接：profile 里再跑一次 pnpm install（例如装别的插件）时，
 * pnpm 会把 `link:E:/...` 这类跨盘绝对路径当成相对路径，把联接目标写成
 * `<profile>\E:\...`（坏链），于是 bundle 解析不到、预设直接从列表里消失。
 * 用 `file:<tgz>` 让 pnpm 解出一份真实目录，就不会再被重装弄坏。
 *
 * 用法：
 *   node scripts/pack-install.mjs            # 用当前 package.json 的版本
 *   node scripts/pack-install.mjs 0.1.2      # 先改版本再打包
 *
 * 改动 trim.js / cordis.patch.yml 之后跑一次这个脚本即可，不用重启 DSH：
 * 目录被替换成新解出来的副本，再关/开一次 bundle 让宿主重新 compose。
 */
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const bundleDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const profileDir = process.env.DSH_PROFILE_DIR ?? join(process.env.DSH_HOME ?? join(process.env.USERPROFILE, '.dsh'), 'profiles', 'web')

const requestedVersion = process.argv[2]
const manifestPath = join(bundleDir, 'package.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
if (requestedVersion && requestedVersion !== manifest.version) {
  manifest.version = requestedVersion
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  console.log(`version -> ${requestedVersion}`)
}
const name = manifest.name
const version = manifest.version

const distDir = join(bundleDir, 'dist')
mkdirSync(distDir, { recursive: true })
console.log(`packing ${name}@${version} ...`)
// Windows 上 spawn 不了 npm.cmd（Node 24 要求 shell），所以拼一条命令串；路径都在本仓库内，无注入风险
const packed = execFileSync(`npm pack --pack-destination "${distDir}"`, {
  cwd: bundleDir,
  encoding: 'utf8',
  shell: true,
})
const tgzName = packed.trim().split(/\r?\n/).pop()
const tgz = join(distDir, tgzName)
if (!existsSync(tgz)) throw new Error(`npm pack did not produce ${tgz}`)

// 解包 -> 替换 profile/node_modules 下的真实目录
const tmp = join(process.env.TEMP ?? '/tmp', `whale-trim-pack-${process.pid}`)
rmSync(tmp, { recursive: true, force: true })
mkdirSync(tmp, { recursive: true })
execFileSync('tar', ['-xzf', tgz, '-C', tmp])
const target = join(profileDir, 'node_modules', name)
rmSync(target, { recursive: true, force: true })
renameSync(join(tmp, 'package'), target)
rmSync(tmp, { recursive: true, force: true })
console.log(`installed -> ${target}`)

// profile 清单：依赖指向 tgz、bundle 列表登记
const profileManifestPath = join(profileDir, 'package.json')
const profileManifest = JSON.parse(readFileSync(profileManifestPath, 'utf8'))
const dep = `file:${tgz.replace(/\\/g, '/')}`
profileManifest.dependencies ??= {}
profileManifest.dependencies[name] = dep
profileManifest.dsh ??= {}
profileManifest.dsh.profile ??= {}
profileManifest.dsh.profile.bundles ??= []
if (!profileManifest.dsh.profile.bundles.includes(name)) profileManifest.dsh.profile.bundles.push(name)
writeFileSync(profileManifestPath, `${JSON.stringify(profileManifest, null, 2)}\n`, 'utf8')
console.log(`profile dependency -> ${dep}`)

const requireProfile = createRequire(join(profileDir, 'index.js'))
const resolved = requireProfile.resolve(`${name}/package.json`)
console.log(`resolve ok -> ${resolved}`)
