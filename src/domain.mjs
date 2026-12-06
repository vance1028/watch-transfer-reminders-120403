// 旅程领域模型：通知修订、生效区间、提醒身份、提前量与旅客确认。
//
// 关键不变量：
// 1. 一切时刻以 RFC3339 绝对时刻为准；本地墙钟只是设备投影。
// 2. 同一 (通知, 修订, 提前量版本) 的截止提醒只有一个逻辑身份，
//    投影到手机兜底 / 旧机槽 / 新机绝对槽后不得重复计为“已到达”。
// 3. 旧修订（迟来的旧版本）不能回滚当前修订，也不能重置航段提前量
//    或旅客确认。

import { formatLocalMinute, parseInstant } from './time.mjs'

export const KIND_DEADLINE = 'deadline'
export const KIND_PERSONAL = 'personal'

export const EVIDENCE_VIBRATED = 'vibrated'
export const EVIDENCE_SCHEDULED = 'scheduled'
export const EVIDENCE_UNCONFIRMED = 'unconfirmed'

/** 逻辑提醒身份：跨时区、跨端的同一条提醒共享此键。 */
export function scheduleKey(notice, revision, leadMinutes, adjustSeq = 0) {
  return `${notice}#r${revision}#lead${leadMinutes}#adj${adjustSeq}`
}

/** 由通知修订与（可选）旅客提前量调整计算截止提醒计划。 */
export function buildDeadlinePlan(noticeRec, adjustment = null) {
  const boardingAt = parseInstant(noticeRec.boarding)
  const leadMinutes = adjustment?.leadMinutes ?? noticeRec.leadMinutes
  const adjustSeq = adjustment?.seq ?? 0
  const fireAt = boardingAt - leadMinutes * 60_000
  return {
    key: scheduleKey(noticeRec.notice, noticeRec.revision, leadMinutes, adjustSeq),
    kind: KIND_DEADLINE,
    notice: noticeRec.notice,
    revision: noticeRec.revision,
    gate: noticeRec.gate,
    boardingAt,
    boardingRaw: noticeRec.boarding,
    leadMinutes,
    adjustSeq,
    passengerAdjusted: Boolean(adjustment),
    confirmed: Boolean(adjustment?.confirmed),
    fireAt,
  }
}

/** 旅客自用闹钟（如服药提醒）。绝对锚点由手机登记，旧机只存本地标签。 */
export function buildPersonalPlan({ id, local, zone, at, label = id, replaceable = false }) {
  const fireAt = at != null ? parseInstant(at) : null
  return {
    key: `personal:${id}`,
    kind: KIND_PERSONAL,
    notice: null,
    id,
    label,
    local,
    zone,
    replaceable,
    fireAt,
  }
}

/** 稳定指纹：用于设备回报去重（分片重传、重复来件）。 */
export function stableFingerprint(value) {
  if (value == null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableFingerprint).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableFingerprint(value[k])}`).join(',')}}`
}

/** 把任意设备回报归一化为台账内部结构（保留原始字段）。 */
export function normalizeDeviceReport(raw, { transport = 'uart', receivedAt = null } = {}) {
  const r = { ...raw }
  const isV2 = r.v === 2
  const payload = isV2 && r.payload && typeof r.payload === 'object' ? r.payload : r
  return {
    watch: payload.watch ?? r.to ?? null,
    boot: payload.boot ?? null,
    slot: payload.slot ?? null,
    op: payload.op ?? null,
    tick: payload.tick ?? null,
    local: payload.local ?? null,
    revision: payload.revision ?? null,
    reminder: payload.reminder ?? payload.notice ?? null,
    at: payload.at ?? null,
    fired: payload.fired ?? (payload.op === 'fired' ? true : undefined),
    transport: isV2 ? 'v2' : transport,
    envelopeId: r.mid ?? r.id ?? null,
    receivedAt,
    raw,
  }
}

/**
 * 槽位分配策略。
 *
 * @param {Array} slots 设备当前槽位数组，元素为 null 或
 *   { index, key, kind, notice, revision, replaceable, protected }
 * @param {object} request { key, kind, notice?, revision?, replaceable:true, preferredSlot? }
 * @returns {{ok:true, slot:number, action:'reuse'|'free'|'evict', evicted?:object} | {ok:false, reason:string, blockedBy:number[]}}
 */
export function allocateSlot(slots, request) {
  const indexOf = s => (s.index ?? s.slot)
  const occupied = slots.filter(Boolean)

  // 1) 同一逻辑提醒（或同一航段的截止提醒修订更新）复用原槽，幂等覆盖。
  const sameKey = occupied.find(s => s.key === request.key)
  if (sameKey) return { ok: true, slot: indexOf(sameKey), action: 'reuse' }

  const sameNoticeDeadline = occupied.find(
    s =>
      request.kind === KIND_DEADLINE &&
      s.kind === KIND_DEADLINE &&
      s.notice === request.notice &&
      (request.revision == null || s.revision == null || s.revision < request.revision),
  )
  if (sameNoticeDeadline) {
    return { ok: true, slot: indexOf(sameNoticeDeadline), action: 'reuse', supersededSlot: sameNoticeDeadline }
  }

  // 2) 指定槽位空闲或任意空槽。
  if (request.preferredSlot != null && !slots[request.preferredSlot]) {
    return { ok: true, slot: request.preferredSlot, action: 'free' }
  }
  const free = slots.findIndex(s => !s)
  if (free !== -1) return { ok: true, slot: free, action: 'free' }

  // 3) 槽满：只能驱逐“可替换”的占用；旅客设置且不可替换的自用闹钟受保护。
  const victim = occupied.find(s => s.replaceable !== false && s.protected !== true)
  if (victim) return { ok: true, slot: indexOf(victim), action: 'evict', evicted: victim }

  // 4) 没有可动槽位 —— 旧机无法为新提醒腾出位置。
  return {
    ok: false,
    reason: 'no-replaceable-slot',
    blockedBy: occupied.map(indexOf),
  }
}

/** 计算某计划在指定旧机时区下的本地标签（含歧义描述所需信息）。 */
export function projectLegacyLocal(plan, zone) {
  if (plan.fireAt == null) return plan.local ?? null
  return formatLocalMinute(plan.fireAt, zone)
}
