import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { PhoneLedger } from '../src/ledger.mjs'
import { PhoneAgent } from '../src/agents/phone.mjs'
import { SimWorld } from '../src/sim/world.mjs'
import { allocateSlot } from '../src/domain.mjs'
import { parseInstant } from '../src/time.mjs'

const inputs = JSON.parse(await readFile(new URL('../data/inputs.json', import.meta.url), 'utf8'))
const rev3 = inputs.notices[0]
const rev4 = inputs.notices[1]
const R4_KEY = 'G82#r4#lead20#adj0'
const T0 = parseInstant('2026-10-25T00:22:00Z')

function ledgerWithRev4(now = T0) {
  const ledger = new PhoneLedger({ now: () => now })
  ledger.device('W1', { id: 'W1', mode: 'legacy', zone: 'Europe/Paris', slots: 2 })
  ledger.device('W2', { id: 'W2', mode: 'absolute', zone: 'Asia/Dubai', slots: 4 })
  ledger.applyNotice(rev3, { at: parseInstant('2026-10-24T23:50:00Z'), source: 'provisioning' })
  ledger.applyNotice(rev4, { at: T0, source: 'transfer-delivery' })
  return ledger
}

test('迟来旧修订不能回滚当前版本，也不能重置提前量与旅客确认', () => {
  const ledger = ledgerWithRev4()
  ledger.passengerConfirm({ notice: 'G82', revision: 4, at: T0 + 60_000, text: '确认 K2' })
  ledger.adjustLead('G82', 25, { at: T0 + 120_000 })

  const stale = ledger.applyNotice(
    { ...rev3, gate: 'K11', leadMinutes: 10, boarding: '2026-10-25T02:37:00+01:00' },
    { at: T0 + 180_000, source: 'late-replay' },
  )
  assert.equal(stale.applied, false)
  assert.equal(stale.reason, 'stale')
  assert.equal(ledger.currentRevision.get('G82'), 4)
  assert.equal(ledger.notices.get('G82').get(4).gate, 'K2')
  assert.equal(ledger.adjustments.get('G82').leadMinutes, 25)
  assert.equal(ledger.passengerAcks.some(a => a.type === 'confirmation' && a.revision === 4), true)
  assert.equal(ledger.staleRejections.length, 1)

  // 同修订重复投递幂等
  assert.equal(ledger.applyNotice(rev4, { at: T0 + 240_000 }).reason, 'duplicate')

  // 新修订到来时旅客提前量沿用（不被通知携带的 leadMinutes 覆盖）
  const plan = ledger.currentPlans().find(p => p.notice === 'G82')
  assert.equal(plan.leadMinutes, 25)
  assert.equal(plan.key, 'G82#r4#lead25#adj1')
  assert.equal(plan.fireAt, parseInstant('2026-10-25T00:46:00Z') - 25 * 60_000)
})

test('设备回报三分类：真正震动 / 设备已安排 / 未确认写入严格分开', () => {
  const ledger = ledgerWithRev4()

  const armed = ledger.ingestDeviceReport(
    { watch: 'W2', boot: 'n6', slot: 2, op: 'armed', revision: 4, reminder: 'G82', at: '2026-10-25T00:26:00Z' },
    { at: T0 + 60_000 },
  )
  assert.equal(armed.kind, 'scheduled')

  const firedLegacy = ledger.ingestDeviceReport(
    { watch: 'W1', boot: 'w8', slot: 1, op: 'fired', tick: 7, local: '2026-10-25T02:26' },
    { at: parseInstant('2026-10-25T00:33:00Z') },
  )
  assert.equal(firedLegacy.kind, 'vibrated')

  const firedNew = ledger.ingestDeviceReport(
    { watch: 'W2', boot: 'n6', slot: 2, op: 'fired', revision: 4, reminder: 'G82', at: '2026-10-25T00:26:00Z', fired: true },
    { at: parseInstant('2026-10-25T00:33:00Z') },
  )
  assert.equal(firedNew.kind, 'vibrated')

  ledger.beginWrite({ watch: 'W1', slot: 0, key: 'personal:x', kind: 'personal', payload: { local: '2026-10-25T09:00' } })

  const buckets = ledger.evidenceBuckets()
  assert.equal(buckets.vibrated.length, 2)
  assert.equal(buckets.scheduled.length, 1)
  assert.equal(buckets.unconfirmedWrites.length, 1)
  assert.equal(buckets.unconfirmedWrites[0].status, 'offered')
})

test('同一逻辑提醒跨时区/跨端/重传只计一次到达，各端震动全部保留', () => {
  const ledger = ledgerWithRev4()
  ledger.recordPhoneFiring(R4_KEY, parseInstant('2026-10-25T00:26:00Z'))
  ledger.ingestDeviceReport({ watch: 'W1', boot: 'w8', slot: 1, op: 'fired', tick: 7, local: '2026-10-25T02:26' })
  ledger.ingestDeviceReport({ watch: 'W2', boot: 'n6', slot: 2, op: 'fired', revision: 4, reminder: 'G82', at: '2026-10-25T00:26:00Z', fired: true })

  assert.equal(ledger.arrivals.size, 1)
  const arrival = ledger.arrivals.get(R4_KEY)
  assert.deepEqual(arrival.ends.map(e => e.end).sort(), ['W1', 'W2', 'phone'])
  assert.equal(ledger.vibrations.length, 2)

  // 同一 W1 回报（分片重放/重复来件）按指纹去重
  const replay = ledger.ingestDeviceReport({ watch: 'W1', boot: 'w8', slot: 1, op: 'fired', tick: 7, local: '2026-10-25T02:26' })
  assert.equal(replay.duplicate, true)
  assert.equal(ledger.vibrations.length, 2)
  assert.equal(ledger.arrivals.get(R4_KEY).ends.length, 3)
})

test('手机兜底不被同步命令或 armed 回执撤销，并独立到点震动', async () => {
  const world = new SimWorld('2026-10-25T00:20:00Z')
  const ledger = new PhoneLedger({ now: () => world.clock.now })
  ledger.device('W1', { id: 'W1', mode: 'legacy', zone: 'Europe/Paris', slots: 2 })
  const phone = new PhoneAgent({ ledger, world })
  phone.id = 'PHONE'
  world.add(phone)
  ledger.applyNotice(rev4, { at: T0, source: 'transfer-delivery' })
  phone.syncFallback()
  assert.equal(phone.fallback.get(R4_KEY).status, 'scheduled')

  const plan = ledger.currentPlans().find(p => p.key === R4_KEY)
  const written = phone.planWatchWrite('W1', plan)
  ledger.markAttempt(written.attempt.id, 'sent')
  assert.equal(phone.fallback.get(R4_KEY).status, 'scheduled')

  ledger.ingestDeviceReport({ watch: 'W1', boot: 'w8', slot: written.allocation.slot, op: 'armed', tick: 5, local: '2026-10-25T02:26' })
  assert.equal(phone.fallback.get(R4_KEY).status, 'scheduled', '设备已安排也不能撤手机兜底')

  await world.advanceTo('2026-10-25T00:27:00Z')
  assert.equal(phone.fallback.get(R4_KEY).status, 'fired')
  assert.ok(ledger.phoneVibrations.some(p => p.key === R4_KEY && p.at === parseInstant('2026-10-25T00:26:00Z')))
})

test('槽位分配：同航段修订更新复用原槽；旅客不可替换闹钟受保护；槽满无措', () => {
  // W1 两槽：槽0 旅客 med 不可替换；槽1 旧 r3 截止提醒 → r4 复用槽1
  const slots = [
    { slot: 0, key: 'personal:med-1', kind: 'personal', replaceable: false, protected: true },
    { slot: 1, key: 'G82#r3#lead20#adj0', kind: 'deadline', notice: 'G82', revision: 3, replaceable: true },
  ]
  const r4req = { key: R4_KEY, kind: 'deadline', notice: 'G82', revision: 4 }
  const a1 = allocateSlot(slots, r4req)
  assert.equal(a1.ok, true)
  assert.equal(a1.slot, 1)
  assert.equal(a1.action, 'reuse')

  // 两个槽都被不可替换内容占据 → 无法腾出位置
  const blocked = allocateSlot(
    [
      { slot: 0, key: 'personal:a', kind: 'personal', replaceable: false, protected: true },
      { slot: 1, key: 'personal:b', kind: 'personal', replaceable: false, protected: true },
    ],
    r4req,
  )
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'no-replaceable-slot')
  assert.deepEqual(blocked.blockedBy, [0, 1])

  // 有可替换的无关占用 → 驱逐
  const evict = allocateSlot(
    [
      { slot: 0, key: 'old', kind: 'deadline', notice: 'X', revision: 1, replaceable: true },
      null,
    ],
    { key: 'new', kind: 'deadline', notice: 'Y', revision: 1 },
  )
  assert.equal(evict.slot, 1) // 空槽优先于驱逐
  const evict2 = allocateSlot(
    [
      { slot: 0, key: 'old', kind: 'deadline', notice: 'X', revision: 1, replaceable: true },
      { slot: 1, key: 'other', kind: 'personal', replaceable: true },
    ],
    { key: 'new', kind: 'deadline', notice: 'Y', revision: 1 },
  )
  assert.equal(evict2.ok, true)
  assert.equal(evict2.action, 'evict')
  assert.equal(evict2.slot, 0)
})

test('半写恢复：armed 回执丢失时，后续 fired 震动为最近一次写入背书', () => {
  const ledger = ledgerWithRev4()
  ledger.recordBootSync('W1', 'w8', 0, parseInstant('2026-10-25T00:19:00Z'))
  const attempt = ledger.beginWrite({
    watch: 'W1', slot: 1, key: R4_KEY, kind: 'deadline', notice: 'G82', revision: 4,
    payload: { local: '2026-10-25T02:26' },
  })
  ledger.markAttempt(attempt.id, 'sent')
  // 没有 armed，只有开机后槽号+短计数的 fired 回报
  const res = ledger.ingestDeviceReport({ watch: 'W1', boot: 'w8', slot: 1, op: 'fired', tick: 7, local: '2026-10-25T02:26' })
  assert.equal(res.kind, 'vibrated')
  assert.equal(res.firing.resolution.resolved, parseInstant('2026-10-25T00:26:00Z'))
  const updated = ledger.writeAttempts.find(a => a.id === attempt.id)
  assert.equal(updated.confirmedBy, 'firing-evidence')
  assert.equal(ledger.evidenceBuckets().unconfirmedWrites.length, 0)
})

test('断连覆盖分诊：r4 刚到手机而 W1 仍是旧槽时为 phone-only；补齐腕表后 phone+watch；过后 delivered', () => {
  const ledger = ledgerWithRev4()
  // W1 台账停留在 r3 标签
  ledger.device('W1')
  ledger.devices.get('W1').slots.set(1, { slot: 1, key: 'G82#r3#lead20#adj0', kind: 'deadline', notice: 'G82', revision: 3, local: '2026-10-25T02:17', status: 'armed' })

  const at22 = parseInstant('2026-10-25T00:22:00Z')
  const snap1 = ledger.coverageAt(at22).find(c => c.key === R4_KEY)
  assert.equal(snap1.verdict, 'phone-only')
  assert.equal(snap1.phone.fallback, true)
  assert.equal(snap1.watches.length, 0) // 旧 r3 槽不匹配 r4

  // W2 已 armed 绝对槽
  ledger.devices.get('W2').slots.set(2, { slot: 2, key: R4_KEY, kind: 'deadline', notice: 'G82', revision: 4, at: '2026-10-25T00:26:00Z', status: 'armed' })
  const snap2 = ledger.coverageAt(parseInstant('2026-10-25T00:23:00Z')).find(c => c.key === R4_KEY)
  assert.equal(snap2.verdict, 'phone+watch')
  assert.ok(snap2.watches.some(w => w.watch === 'W2' && w.inFuture))

  // 时点已过且无任何震动证据 → missed（根本赶不上的判定分支）
  const bare = new PhoneLedger({ now: () => at22 })
  bare.applyNotice(rev4, { at: at22 })
  const missed = bare.coverageAt(parseInstant('2026-10-25T00:30:00Z')).find(c => c.key === R4_KEY)
  assert.equal(missed.verdict, 'missed')
})
