#!/usr/bin/env node
// 端到端演示：两个手持终端（手机与 W1/W2 腕表）经真实 loopback TCP
// 发生短时接触、同步时钟、重启腕表、真正推进合成时间，最后由旅客查询。
//
// 用法：
//   npm run demo                 # 人类可读报告（默认 tcp 真实链路）
//   node scripts/demo.mjs --json # 机器可读 JSON（供测试/接线）
//   node scripts/demo.mjs --transport memory   # 进程内确定性链路
//   node scripts/demo.mjs --input <path>       # 另一份同格式资料

import { runScenario, renderQueryText } from '../src/sim/scenario.mjs'

const args = process.argv.slice(2)
const asJson = args.includes('--json')
const transport = (() => {
  const i = args.indexOf('--transport')
  return i !== -1 ? args[i + 1] : 'tcp'
})()
const inputIndex = args.indexOf('--input')
const inputPath = inputIndex !== -1 ? args[inputIndex + 1] : undefined

const started = Date.now()
const { report, queryText } = await runScenario({ transport, inputPath })

if (asJson) {
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
} else {
  const modeLabel = transport === 'tcp' ? '真实 loopback TCP 分片链路' : '进程内确定性链路'
  console.log(`\n离线腕表换乘提醒 · 端到端合成演示（${modeLabel}，耗时 ${Date.now() - started}ms）\n`)
  for (const step of report.steps) {
    console.log(`${step.rfc}  ${step.text}`)
  }
  console.log('')
  console.log(queryText)
  console.log('\n关键断言：')
  const booleanAssertions = Object.entries(report.assertions).filter(([, v]) => typeof v === 'boolean')
  for (const [name, ok] of booleanAssertions) {
    console.log(`  ${ok ? '✅' : '❌'} ${name}`)
  }
  if (report.assertions.bucketCounts) {
    console.log(`  ℹ️ 证据计数：${JSON.stringify(report.assertions.bucketCounts)}`)
  }
  const failed = booleanAssertions.filter(([, v]) => v === false)
  if (failed.length) {
    console.error(`\n场景断言失败 ${failed.length} 项`)
    process.exitCode = 1
  }
}
