// After the web build: a .gz copy beside every text asset, which the server sends to browsers that accept it.
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const dist = fileURLToPath(new URL('../dist', import.meta.url))
let before = 0
let after = 0
async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) await walk(path)
    else if (/\.(js|css|html|svg|json)$/.test(entry.name)) {
      const raw = await readFile(path)
      if (raw.length < 1024) continue
      const packed = gzipSync(raw, { level: 9 })
      await writeFile(`${path}.gz`, packed)
      before += raw.length
      after += packed.length
    }
  }
}
await walk(dist)
console.log(`compressed assets: ${(before / 1024).toFixed(0)} kB -> ${(after / 1024).toFixed(0)} kB`)
