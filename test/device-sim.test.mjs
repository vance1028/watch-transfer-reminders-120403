import assert from 'node:assert/strict'
import test from 'node:test'
import { LegacyWatch, AbsoluteWatch } from '../src/agents/watches.mjs'
import { SimWorld } from '../src/sim/world.mjs'
import { parseInstant } from '../src/time.mjs'

test('旧腕表：SET→armed 回执字段符合台架协议；READ 返回各槽', () => {
  const world = new SimWorld('2026-10-25T00:14:00Z')
  const w = new LegacyWatch({ id: 'W1', zone: 'Europe/Paris', capacity: 2, bootId: 'w7', bootEpoch: parseInstant('2026-10-24T23:51:00Z'), world })
  const replies = []
  w.handleWire({ op: 'SYNC', at: '2026-10-25T00:14:00Z' }, { reply: r => replies.push(r) })
  assert.equal(replies[0].op, 'sync')
  assert.equal(replies[0].tick, 23)
  assert.equal(replies[0].local, '2026-10-25T02:14')

  w.handleWire({ op: 'SET', slot: 1, local: '2026-10-25T02:17' }, { reply: r => replies.push(r) })
  const armed = replies.at(-1)
  assert.deepEqual(armed, { watch: 'W1', boot: 'w7', slot: 1, op: 'armed', tick: 23, local: '2026-10-25T02:17' })

  const reads = []
  w.handleWire({ op: 'READ' }, { reply: r => reads.push(r) })
  assert.equal(reads.length, 1)
  assert.equal(reads[0].op, 'read')
  assert.equal(reads[0].local, '2026-10-25T02:17')
})

test('旧腕表：r4 标签 02:26 在 w8 tick=7 时于第一次重复小时震动，回报与 inputs.replies[1] 同构', async () => {
  const world = new SimWorld('2026-10-25T00:19:00Z')
  const w = new LegacyWatch({
    id: 'W1', zone: 'Europe/Paris', capacity: 2, bootId: 'w8', bootEpoch: parseInstant('2026-10-25T00:19:00Z'), world,
    initialSlots: [{ local: '2026-10-25T02:26', armedAt: parseInstant('2026-10-25T00:24:00Z') }],
  })
  world.add(w)
  await world.advanceTo('2026-10-25T00:26:00Z')
  const queue = w.drainQueue()
  assert.equal(queue.length, 1)
  assert.deepEqual(queue[0], { watch: 'W1', boot: 'w8', slot: 0, op: 'fired', tick: 7, local: '2026-10-25T02:26' })
})

test('旧腕表：回拨后第二个重复墙钟不会让一次性槽位再次震动', async () => {
  const world = new SimWorld('2026-10-25T00:26:00Z')
  const w = new LegacyWatch({
    id: 'W1', zone: 'Europe/Paris', capacity: 2, bootId: 'w8', bootEpoch: parseInstant('2026-10-25T00:19:00Z'), world,
    initialSlots: [{ local: '2026-10-25T02:26', armedAt: parseInstant('2026-10-25T00:24:00Z'), fired: true, firedAt: parseInstant('2026-10-25T00:26:00Z') }],
  })
  world.add(w)
  await world.advanceTo('2026-10-25T01:35:00Z') // 穿过第二次 02:26（01:26Z）
  assert.equal(w.drainQueue().length, 0)
})

test('旧腕表：重启换 boot、tick 清零但槽位保留', () => {
  const world = new SimWorld('2026-10-25T00:33:00Z')
  const w = new LegacyWatch({
    id: 'W1', zone: 'Europe/Paris', capacity: 2, bootId: 'w8', bootEpoch: parseInstant('2026-10-25T00:19:00Z'), world,
    initialSlots: [{ local: '2026-10-25T02:26', fired: true }, { local: '2026-10-25T02:32' }],
  })
  const info = w.reboot(parseInstant('2026-10-25T01:40:00Z'), 'w9')
  assert.equal(info.boot, 'w9')
  assert.equal(info.tick, 0)
  assert.equal(w.slots[0].local, '2026-10-25T02:26')
  assert.equal(w.slots[1].local, '2026-10-25T02:32')
  assert.equal(w.reboots.length, 1)
})

test('旧腕表局限演示：未做歧义防护的 02:17 槽会在第一次重复小时（00:17Z）就触发', async () => {
  const world = new SimWorld('2026-10-25T00:14:00Z')
  const w = new LegacyWatch({
    id: 'W1', zone: 'Europe/Paris', capacity: 2, bootId: 'w7', bootEpoch: parseInstant('2026-10-24T23:51:00Z'), world,
    initialSlots: [{ local: '2026-10-25T02:17', armedAt: parseInstant('2026-10-24T23:50:00Z') }],
  })
  world.add(w)
  await world.advanceTo('2026-10-25T00:18:00Z')
  const queue = w.drainQueue()
  assert.equal(queue.length, 1)
  assert.equal(queue[0].local, '2026-10-25T02:17')
  assert.equal(queue[0].tick, 26) // 00:17 - 23:51
  // 该物理震动对应第一次出现；后台必须结合证据，不能把它当作 r3 意图的第二次 02:17（01:17Z）
})

test('新机 W2：按绝对时点触发，回执保留 revision/at/fired', async () => {
  const world = new SimWorld('2026-10-25T00:20:00Z')
  const w = new AbsoluteWatch({
    id: 'W2', zone: 'Asia/Dubai', capacity: 4, bootId: 'n6', bootEpoch: parseInstant('2026-10-25T00:00:00Z'), world,
  })
  world.add(w)
  const receipt = w.handleV2Command({ cmd: 'SET', slot: 2, reminder: 'G82', revision: 4, at: '2026-10-25T00:26:00Z' })
  assert.deepEqual(receipt, { watch: 'W2', boot: 'n6', slot: 2, op: 'armed', revision: 4, reminder: 'G82', at: '2026-10-25T00:26:00Z' })
  await world.advanceTo('2026-10-25T00:27:00Z')
  const queue = w.drainQueue()
  assert.equal(queue.length, 1)
  assert.equal(queue[0].op, 'fired')
  assert.equal(queue[0].fired, true)
  assert.equal(queue[0].revision, 4)
  assert.equal(queue[0].at, '2026-10-25T00:26:00Z')
})
