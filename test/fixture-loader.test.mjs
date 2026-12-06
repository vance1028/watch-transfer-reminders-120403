import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { PhoneLedger } from '../src/ledger.mjs'
import { parseInstant } from '../src/time.mjs'

const inputs = JSON.parse(await readFile(new URL('../data/inputs.json', import.meta.url), 'utf8'))

test('loadFixtureSeed：把台架资料装载为可推理台账并保留歧义', () => {
  const ledger = new PhoneLedger({ now: () => parseInstant('2026-10-25T00:33:00Z') })
  ledger.loadFixtureSeed(inputs, { at: parseInstant('2026-10-25T00:33:00Z') })

  // 两个修订按序应用，当前为 r4
  assert.equal(ledger.currentRevision.get('G82'), 4)
  assert.equal(ledger.notices.get('G82').size, 2)

  // 设备与预留槽
  assert.deepEqual([...ledger.devices.keys()].sort(), ['W1', 'W2'])
  const w1 = ledger.devices.get('W1')
  assert.equal(w1.mode, 'legacy')
  assert.equal(w1.zone, 'Europe/Paris')
  assert.equal(w1.capacity, 2)
  assert.equal(w1.slots.get(0).key, 'personal:med-1')
  // 槽1 预留时是 r3/02:17；w8 的 02:26 fired 证明内容已被改写为 r4，
  // 台账由震动证据恢复实际槽内容（contentInferredFromFiring）。
  assert.equal(w1.slots.get(1).key, 'G82#r4#lead20#adj0')
  assert.equal(w1.slots.get(1).status, 'fired')
  assert.equal(w1.slots.get(1).contentInferredFromFiring, true)
  // w7 的历史 armed 证据仍归因于旧 r3
  assert.ok(ledger.scheduledEvidence.some(e => e.watch === 'W1' && e.boot === 'w7' && e.key === 'G82#r3#lead20#adj0'))

  // 三条 replies 分类：1 条 fired（W1 w8），2 条 scheduled（w7 armed、W2 armed）
  assert.equal(ledger.vibrations.length, 1)
  assert.equal(ledger.scheduledEvidence.length, 2)
  const w1Fired = ledger.vibrations[0]
  assert.equal(w1Fired.watch, 'W1')
  assert.equal(w1Fired.key, 'G82#r4#lead20#adj0') // 靠本地投影归因到 r4
  // 装载资料里没有 w8 的 boot 同步证据 → 不得裁决唯一时刻
  assert.equal(w1Fired.resolution.resolved, null)
  assert.equal(w1Fired.resolution.candidates.length, 2)

  // W2 armed 保留绝对时点与修订
  const w2armed = ledger.scheduledEvidence.find(e => e.watch === 'W2')
  assert.equal(w2armed.revision, 4)
  assert.equal(w2armed.at, '2026-10-25T00:26:00Z')
  assert.equal(w2armed.key, 'G82#r4#lead20#adj0')

  // 逻辑到达只记一次（W1 fired 一条）
  assert.equal(ledger.arrivals.size, 1)
  assert.ok(ledger.arrivals.has('G82#r4#lead20#adj0'))
})
