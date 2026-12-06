// 合成时间与 IANA 时区工具。
//
// 所有业务时刻都以 RFC 3339 绝对毫秒（epoch ms）为权威表示；
// 旧腕表只有 "YYYY-MM-DDTHH:mm" 本地标签，在夏令时回拨日会出现
// 同一个墙钟时间对应两个绝对时刻的情况。本模块负责把本地标签还原成
// “候选绝对时刻集合”，但绝不替后台把重复的一小时自行断定为唯一时点。

export const MINUTE_MS = 60_000
export const HOUR_MS = 60 * MINUTE_MS
export const DAY_MS = 24 * HOUR_MS

const partFormatterCache = new Map()

function zonedFormatter(zone) {
  let fmt = partFormatterCache.get(zone)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    partFormatterCache.set(zone, fmt)
  }
  return fmt
}

/** 解析 RFC 3339（带 Z 或偏移）为 epoch ms。 */
export function parseInstant(value) {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return value
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) throw new Error(`无法解析时刻: ${value}`)
  return ms
}

/** 某绝对时刻在指定 IANA 时区下的偏移（分钟，东为正）。 */
export function offsetMinutesAt(epochMs, zone) {
  const parts = zonedFormatter(zone).formatToParts(new Date(epochMs))
  const p = {}
  for (const part of parts) {
    if (part.type !== 'literal') p[part.type] = part.value
  }
  const hour = Number(p.hour) % 24 // h23 下午夜可能给出 "24"
  const asUtc = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    hour,
    Number(p.minute),
    Number(p.second ?? 0),
  )
  return Math.round((asUtc - epochMs) / MINUTE_MS)
}

/** 取某绝对时刻在时区下的墙钟分量。 */
export function zonedParts(epochMs, zone) {
  const parts = zonedFormatter(zone).formatToParts(new Date(epochMs))
  const p = {}
  for (const part of parts) {
    if (part.type !== 'literal') p[part.type] = part.value
  }
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour) % 24,
    minute: Number(p.minute),
    second: Number(p.second ?? 0),
  }
}

const pad2 = n => String(n).padStart(2, '0')

/** 格式化为 "YYYY-MM-DDTHH:mm"（旧机 local 字段的形态）。 */
export function formatLocalMinute(epochMs, zone) {
  const z = zonedParts(epochMs, zone)
  return `${z.year}-${pad2(z.month)}-${pad2(z.day)}T${pad2(z.hour)}:${pad2(z.minute)}`
}

/** 格式化为带偏移的 RFC 3339，例如 2026-10-25T02:26:00+02:00。 */
export function formatZonedRfc3339(epochMs, zone) {
  const z = zonedParts(epochMs, zone)
  const off = offsetMinutesAt(epochMs, zone)
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  const offText = `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
  return `${z.year}-${pad2(z.month)}-${pad2(z.day)}T${pad2(z.hour)}:${pad2(
    z.minute,
  )}:${pad2(z.second)}${offText}`
}

/** 格式化为 UTC RFC 3339（...Z）。 */
export function formatUtcRfc3339(epochMs) {
  const d = new Date(epochMs)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(
    d.getUTCHours(),
  )}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}Z`
}

/**
 * 把旧机的本地标签 "YYYY-MM-DDTHH:mm" 还原为所有可能的绝对时刻。
 * 回拨日返回两个候选（按时间升序），春令跳时返回空数组（该墙钟不存在）。
 *
 * 做法：墙钟分量先按 UTC 记为 W；在 W 前后 14 小时内逐小时采样时区偏移，
 * 收集该日附近实际生效过的全部偏移；对每个偏移求不动点 c = W - offset(c)，
 * 最后用 Intl 反向校验墙钟确实等于标签。
 */
export function localWallToCandidates(local, zone) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local)
  if (!m) throw new Error(`旧机 local 标签格式应为 YYYY-MM-DDTHH:mm: ${local}`)
  const [, y, mo, d, h, mi] = m.map(Number)
  const wallAsUtc = Date.UTC(y, mo - 1, d, h, mi, 0)

  // 采样覆盖任何常见 UTC 偏移（-12..+14）与相邻 DST 跳变。
  const offsets = new Set()
  for (let hour = -14; hour <= 14; hour += 1) {
    offsets.add(offsetMinutesAt(wallAsUtc + hour * HOUR_MS, zone))
  }

  const candidates = new Set()
  for (const off of offsets) {
    let c = wallAsUtc - off * MINUTE_MS
    // 不动点迭代：c = W - offsetAt(c)，通常一次即收敛。
    for (let i = 0; i < 4; i += 1) {
      const next = wallAsUtc - offsetMinutesAt(c, zone) * MINUTE_MS
      if (next === c) break
      c = next
    }
    if (formatLocalMinute(c, zone) === local) candidates.add(c)
  }
  return [...candidates].sort((a, b) => a - b)
}

/** 描述一个本地标签的歧义程度。 */
export function describeLocalWall(local, zone) {
  const candidates = localWallToCandidates(local, zone)
  return {
    local,
    zone,
    repeated: candidates.length === 2,
    gap: candidates.length === 0,
    candidates: candidates.map(at => ({
      at,
      rfc: formatUtcRfc3339(at),
      zoneRfc: formatZonedRfc3339(at, zone),
      offsetMinutes: offsetMinutesAt(at, zone),
      occurrence:
        candidates.length === 2
          ? at === candidates[0]
            ? 'first'
            : 'second'
          : 'unique',
    })),
  }
}

/**
 * 综合台账证据裁决旧机一次震动对应的绝对时刻。
 *
 * 证据包括：设备时区、开机代号 boot、开机内 16 位分钟计数 tick，
 * 以及手机在接触时段做时钟同步时记下的 boot->epoch 证据。
 * 没有足够证据时返回 ambiguous=true 与全部候选，调用方不得把
 * resolved 当作确定时点。
 */
export function resolveLegacyFire({ local, zone, boot, tick, bootEpochByBoot = {} }) {
  const info = describeLocalWall(local, zone)
  const result = {
    local,
    zone,
    boot: boot ?? null,
    tick: tick ?? null,
    ambiguous: info.candidates.length !== 1,
    candidates: info.candidates,
    resolved: null,
    confidence: 'none',
    inferredAt: null,
    reasons: [],
  }

  const bootEpoch = boot != null ? bootEpochByBoot[boot] : undefined
  if (bootEpoch != null && Number.isInteger(tick)) {
    // tick 是启动内分钟计数；回报生成于该分钟计数对应的时刻。
    const inferred = bootEpoch + tick * MINUTE_MS
    result.inferredAt = inferred
    const match = info.candidates.find(c => Math.abs(c.at - inferred) <= MINUTE_MS)
    if (match) {
      result.resolved = match.at
      result.confidence = 'tick-boot-evidence'
      result.reasons.push(
        `boot ${boot} 起始于 ${formatUtcRfc3339(bootEpoch)}，tick=${tick} 推断 ${formatUtcRfc3339(
          inferred,
        )} 与候选 ${formatUtcRfc3339(match.at)} 吻合`,
      )
    } else {
      result.reasons.push(
        `boot/tick 推断 ${formatUtcRfc3339(inferred)} 不落在本地标签候选中，证据冲突`,
      )
    }
  } else if (info.candidates.length === 1) {
    result.resolved = info.candidates[0].at
    result.confidence = 'unique-wall'
    result.reasons.push('该本地墙钟在时区下只有一个绝对时刻')
  } else if (info.candidates.length === 2) {
    result.reasons.push(
      `本地时间 ${local} 在 ${zone} 回拨日重复：${info.candidates
        .map(c => formatUtcRfc3339(c.at))
        .join(' 或 ')}；缺少可定位 boot 起始的同步证据，两次均有物理可能`,
    )
  } else {
    result.reasons.push(`本地时间 ${local} 在 ${zone} 是春令跳时中不存在的墙钟`)
  }
  return result
}

/** 可被脚本推进的合成时钟（不依赖真实定时器）。 */
export class SimClock {
  constructor(start) {
    this.t = parseInstant(start ?? '2026-10-25T00:00:00Z')
  }
  get now() {
    return this.t
  }
  rfc() {
    return formatUtcRfc3339(this.t)
  }
  set(value) {
    this.t = parseInstant(value)
    return this.t
  }
  addMinutes(minutes) {
    this.t += Math.round(minutes) * MINUTE_MS
    return this.t
  }
}
