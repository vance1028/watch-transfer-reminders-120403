import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SimClock,
  describeLocalWall,
  formatLocalMinute,
  formatUtcRfc3339,
  formatZonedRfc3339,
  localWallToCandidates,
  offsetMinutesAt,
  parseInstant,
  resolveLegacyFire,
} from '../src/time.mjs'

const PARIS = 'Europe/Paris'
const DUBAI = 'Asia/Dubai'

test('巴黎回拨日 02:26 有两个物理可能的绝对时刻', () => {
  const c = localWallToCandidates('2026-10-25T02:26', PARIS)
  assert.deepEqual(c.map(formatUtcRfc3339), [
    '2026-10-25T00:26:00Z', // 第一次：CEST +02
    '2026-10-25T01:26:00Z', // 第二次：CET +01
  ])
  assert.equal(offsetMinutesAt(c[0], PARIS), 120)
  assert.equal(offsetMinutesAt(c[1], PARIS), 60)
  const info = describeLocalWall('2026-10-25T02:26', PARIS)
  assert.equal(info.repeated, true)
  assert.deepEqual(info.candidates.map(x => x.occurrence), ['first', 'second'])
})

test('资料中两个关键本地标签都落在重复小时', () => {
  assert.deepEqual(
    localWallToCandidates('2026-10-25T02:17', PARIS).map(formatUtcRfc3339),
    ['2026-10-25T00:17:00Z', '2026-10-25T01:17:00Z'],
  )
  assert.deepEqual(
    localWallToCandidates('2026-10-25T02:32', PARIS).map(formatUtcRfc3339),
    ['2026-10-25T00:32:00Z', '2026-10-25T01:32:00Z'],
  )
  // 与既有 fixtures 测试的格式化事实一致：两个 UTC 时刻显示同一墙钟
  const fmt = new Intl.DateTimeFormat('fr-FR', { timeZone: PARIS, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  assert.equal(fmt.format(new Date('2026-10-25T00:26:00Z')), fmt.format(new Date('2026-10-25T01:26:00Z')))
})

test('无 DST 的迪拜时间唯一，且 r4 提醒绝对时点为 00:26Z = 迪拜 04:26', () => {
  const c = localWallToCandidates('2026-10-25T04:26', DUBAI)
  assert.deepEqual(c.map(formatUtcRfc3339), ['2026-10-25T00:26:00Z'])
  assert.equal(formatLocalMinute(parseInstant('2026-10-25T00:26:00Z'), DUBAI), '2026-10-25T04:26')
  assert.equal(formatZonedRfc3339(parseInstant('2026-10-25T00:26:00Z'), DUBAI), '2026-10-25T04:26:00+04:00')
})

test('春令跳时中不存在的墙钟返回空候选（不能硬造时点）', () => {
  assert.deepEqual(localWallToCandidates('2026-03-29T02:30', PARIS), [])
  const info = describeLocalWall('2026-03-29T02:30', PARIS)
  assert.equal(info.gap, true)
  assert.equal(info.candidates.length, 0)
})

test('RFC3339 偏移直接给出权威绝对时刻：r4 比 r3 早 51 分钟', () => {
  const r3 = parseInstant('2026-10-25T02:37:00+01:00')
  const r4 = parseInstant('2026-10-25T02:46:00+02:00')
  assert.equal(formatUtcRfc3339(r3), '2026-10-25T01:37:00Z')
  assert.equal(formatUtcRfc3339(r4), '2026-10-25T00:46:00Z')
  assert.equal(Math.round((r3 - r4) / 60000), 51)
  // 提前 20 分钟的提醒
  assert.equal(formatUtcRfc3339(r4 - 20 * 60000), '2026-10-25T00:26:00Z')
  assert.equal(formatUtcRfc3339(r3 - 20 * 60000), '2026-10-25T01:17:00Z')
})

test('resolveLegacyFire：有 boot/tick 同步证据时裁决到第一次；无证据保持歧义', () => {
  const withEvidence = resolveLegacyFire({
    local: '2026-10-25T02:26',
    zone: PARIS,
    boot: 'w8',
    tick: 7,
    bootEpochByBoot: { w8: parseInstant('2026-10-25T00:19:00Z') },
  })
  assert.equal(withEvidence.resolved, parseInstant('2026-10-25T00:26:00Z'))
  assert.equal(withEvidence.confidence, 'tick-boot-evidence')
  assert.equal(withEvidence.ambiguous, true) // 本地标签本身仍重复，证据只是择优

  const noEvidence = resolveLegacyFire({ local: '2026-10-25T02:26', zone: PARIS, boot: 'w8', tick: 7 })
  assert.equal(noEvidence.resolved, null)
  assert.equal(noEvidence.confidence, 'none')
  assert.equal(noEvidence.candidates.length, 2)
  assert.match(noEvidence.reasons[0], /两次均有物理可能/)

  const unique = resolveLegacyFire({ local: '2026-10-25T04:26', zone: DUBAI })
  assert.equal(unique.resolved, parseInstant('2026-10-25T00:26:00Z'))
  assert.equal(unique.confidence, 'unique-wall')
})

test('SimClock 可逐分钟推进', () => {
  const clock = new SimClock('2026-10-25T00:14:00Z')
  assert.equal(clock.rfc(), '2026-10-25T00:14:00Z')
  clock.addMinutes(12)
  assert.equal(clock.rfc(), '2026-10-25T00:26:00Z')
  clock.set('2026-10-25T01:35:00Z')
  assert.equal(clock.now, parseInstant('2026-10-25T01:35:00Z'))
})
