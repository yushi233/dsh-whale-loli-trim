import { readFileSync } from "node:fs"
import { zstdDecompressSync } from "node:zlib"
const file = process.argv[2]
const raw = readFileSync(file)
const text = zstdDecompressSync(raw).toString("utf8")
const lines = text.split("\n").filter(Boolean)
console.log("compressed bytes:", raw.length, " plaintext bytes:", Buffer.byteLength(text), " lines:", lines.length)
console.log("header:", lines[0].slice(0, 200))
const usermsg = lines.find((l) => l.includes("\"type\":\"user/message\""))
console.log("\nuser/message sample:\n", usermsg.slice(0, 400))
console.log("\nhas reasoning blocks:", text.includes("\"reasoning\""))
const types = {}
for (const l of lines) { const t = l.match(/"type":"([^"]+)"/); if (t) types[t[1]] = (types[t[1]] || 0) + 1 }
console.log("event types:", JSON.stringify(types))
