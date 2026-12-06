// 对 src/ 与 scripts/ 下所有 ESM 文件做 node --check 语法检查。
import { readdirSync, statSync } from 'node:fs'
import { join, extname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dirs = ['src', 'scripts']
const files = []
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) walk(full)
    else if (extname(name) === '.mjs') files.push(full)
  }
}
for (const d of dirs) walk(join(root, d))

let failed = 0
for (const file of files.sort()) {
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
  if (r.status !== 0) {
    failed += 1
    console.error(`语法错误: ${file}\n${r.stderr}`)
  } else {
    console.log(`ok ${file.replace(root + '/', '')}`)
  }
}
if (failed) {
  console.error(`\n${failed} 个文件语法检查失败`)
  process.exit(1)
}
console.log(`\n全部 ${files.length} 个模块语法通过`)
