import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { runScenario } from '../src/sim/scenario.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const demoPath = join(root, 'scripts', 'demo.mjs')
const analyzePath = join(root, 'scripts', 'analyze.mjs')

test('内存链路端到端场景：全部关键不变量成立', async () => {
  const { report, queryText } = await runScenario({ transport: 'memory' })

  const failures = Object.entries(report.assertions).filter(([, v]) => typeof v === 'boolean' && v !== true)
  assert.deepEqual(failures, [], `场景断言失败: ${JSON.stringify(failures)}`)

  // 旅客查询的核心答案
  assert.equal(report.query.gateDecision.gate, 'K2')
  assert.equal(report.query.gateDecision.revision, 4)
  assert.match(queryText, /实际登机口】G82 最新有效修订 r4 → 登机口 K2/)
  assert.match(queryText, /W1（legacy）：✅ 真正震动 槽1 boot=w8 tick=7/)
  assert.match(queryText, /med-1 旅客自用服药闹钟/)
  assert.match(queryText, /尚未确认写入/)
  assert.match(queryText, /W002/) // 半写尝试可见
  assert.match(queryText, /接触\/断连分诊时间线/)

  // 三个关键时刻的分诊快照都被记录
  assert.equal(report.coverageSnapshots.length, 3)
  const t22 = report.coverageSnapshots[0]
  assert.equal(t22.coverage.find(c => c.key === 'G82#r4#lead20#adj0').verdict, 'phone-only')
  const t24 = report.coverageSnapshots[1]
  assert.equal(t24.coverage.find(c => c.key === 'G82#r4#lead20#adj0').verdict, 'phone+watch')

  // 客舱在 00:15 接触窗口内呈现 K2
  assert.equal(report.cabin.presentations.length, 1)
  assert.equal(report.cabin.presentations[0].gate, 'K2')

  // DST 巡检无重复震动/到达
  assert.equal(report.dstGuard.newWatchFiringsDuringWarp.length, 0)
  assert.equal(report.dstGuard.noDuplicateArrival, true)

  // 报告可 JSON 序列化（--json 模式的前提）
  const json = JSON.stringify(report)
  assert.ok(json.length > 1000)
  JSON.parse(json)
})

test('CLI demo --json（默认真实 loopback TCP 分片链路）端到端通过', { timeout: 45000 }, () => {
  const r = spawnSync(process.execPath, [demoPath, '--json'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 40000,
  })
  assert.equal(r.status, 0, `demo 退出码 ${r.status}\nstderr: ${r.stderr}\nstdout: ${r.stdout.slice(0, 500)}`)
  const report = JSON.parse(r.stdout)
  const failures = Object.entries(report.assertions).filter(([, v]) => typeof v === 'boolean' && v !== true)
  assert.deepEqual(failures, [], `TCP demo 断言失败: ${JSON.stringify(failures)}`)
  assert.equal(report.transport, 'tcp')
  // 真实 TCP 路径确实承载了资料里的 UART 分片捕获
  const w1Fire = report.ledger.vibrations.find(f => f.watch === 'W1' && f.boot === 'w8' && f.local === '2026-10-25T02:26')
  assert.ok(w1Fire, 'TCP 路径应收到 UART 分片重组的 W1 fired')
  assert.equal(w1Fire.resolution.resolved, Date.parse('2026-10-25T00:26:00Z'))
})

test('CLI analyze --json：重组 UART 并给出歧义 aware 的 K2 结论', { timeout: 15000 }, () => {
  const r = spawnSync(process.execPath, [analyzePath, '--json'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 10000,
  })
  assert.equal(r.status, 0, `analyze 退出码 ${r.status}\nstderr: ${r.stderr}`)
  const out = JSON.parse(r.stdout)
  assert.equal(out.uartFrames.length, 1)
  assert.equal(out.uartFrames[0].json.op, 'fired')
  assert.equal(out.duplicateUartIngest[0], true)
  assert.equal(out.query.gateDecision.gate, 'K2')
  const w1 = out.query.evidence.vibrated.find(f => f.watch === 'W1')
  assert.equal(w1.resolution.resolved, null, '纯资料缺少 boot 同步证据，不得把重复小时裁决为确定时点')
  assert.equal(w1.resolution.candidates.length, 2)
})
