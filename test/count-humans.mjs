import { readFileSync } from "node:fs"
import { zstdDecompressSync } from "node:zlib"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
const installDir = "C:\\Users\\BYS\\AppData\\nvm\\v24.22.1\\node_modules\\@deepseek-ai\\dsh"
const require = createRequire(`${installDir}\\lib\\bin.js`)
const mod = await import(pathToFileURL(require.resolve("@deepseek-ai/dsh-session")).href)
const file = process.argv[2]
const lines = zstdDecompressSync(readFileSync(file)).toString("utf8").split("\n").filter(Boolean)
const header = JSON.parse(lines[0]); if (header.type === "session") lines.shift()
const fold = mod.foldSurface(lines.map((l) => JSON.parse(l)))
const bySeq = new Map(lines.map((l) => { const e = JSON.parse(l); return [e.seq, e] }))
const humans = fold.nodes.filter((seq) => {
  const e = bySeq.get(seq)
  return e?.type === "user/message" && e.data?.source?.kind === "user"
})
console.log("surface humans:", humans.length, "ids:", humans.map((s) => bySeq.get(s).data.content?.[0]?.text?.slice(0, 12)).join(" | "))
