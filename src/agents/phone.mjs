// 手机代理：持有权威台账与手机兜底调度。
// 兜底提醒只随“当前旅程计划”演进（新修订取代旧计划），
// 任何同步/写命令都不会撤销兜底；设备回报全部进入 PhoneLedger 三分类。

import { allocateSlot, projectLegacyLocal } from '../domain.mjs'
import { formatUtcRfc3339 } from '../time.mjs'

export class PhoneAgent {
  constructor({ ledger, world }) {
    this.id = 'PHONE'
    this.ledger = ledger
    this.world = world
    /** key -> { key, fireAt, status: 'scheduled'|'fired'|'superseded', firedAt? } */
    this.fallback = new Map()
  }

  now() {
    return this.world.clock.now
  }

  /** 收到合成投递（转机服务/信息fabric）。 */
  receive(message) {
    if (message?.kind === 'notice' || message?.kind === 'notice-delivery') {
      const rec = message.rec ?? message
      const result = this.ledger.applyNotice(rec, {
        at: message.at ?? this.now(),
        source: message.source ?? (message.to === 'PHONE' ? 'transfer-delivery' : 'fabric'),
      })
      this.syncFallback()
      return result
    }
    if (message?.kind === 'confirmation') {
      this.ledger.passengerConfirm(message)
    }
    return { applied: false, reason: 'unknown-message' }
  }

  /**
   * 用当前计划对账手机兜底。注意：这里只依据“当前生效计划”增删，
   * 同步程序发过 SET/offer/armed 都不会调用删除路径。
   */
  syncFallback() {
    const plans = this.ledger.currentPlans()
    const currentKeys = new Set(plans.map(p => p.key))
    for (const plan of plans) {
      const existing = this.fallback.get(plan.key)
      if (!existing) {
        this.fallback.set(plan.key, {
          key: plan.key,
          fireAt: plan.fireAt,
          status: plan.fireAt == null ? 'anchored-externally' : 'scheduled',
          createdAt: this.now(),
        })
      } else if (plan.fireAt != null && existing.fireAt !== plan.fireAt) {
        existing.fireAt = plan.fireAt
        existing.status = 'scheduled'
        existing.updatedAt = this.now()
      }
    }
    for (const [key, item] of this.fallback) {
      if (!currentKeys.has(key) && item.status === 'scheduled') {
        // 仅当权威通知修订被更新取代时，旧计划兜底才标记 superseded（保留历史）。
        item.status = 'superseded'
        item.supersededAt = this.now()
      }
    }
    return [...this.fallback.values()]
  }

  /** 分钟泵：手机兜底到点震动（与腕表无关，始终独立工作）。 */
  onMinute(epoch) {
    this.syncFallback()
    const fired = []
    for (const item of this.fallback.values()) {
      if (item.status === 'scheduled' && item.fireAt != null && item.fireAt <= epoch) {
        item.status = 'fired'
        item.firedAt = epoch
        this.ledger.recordPhoneFiring(item.key, epoch)
        fired.push(item.key)
      }
    }
    return fired
  }

  /** 裸旧机帧入口。 */
  ingestLegacyFrame(json, meta = {}) {
    return this.ledger.ingestDeviceReport(json, { transport: 'uart', at: this.now(), ...meta })
  }

  /** v2 信封业务消息入口（传输 ack 由 V2Router 处理）。 */
  ingestV2Message(env) {
    const payload = env?.payload ?? env
    return this.ledger.ingestDeviceReport(payload, {
      transport: 'v2',
      envelopeId: env?.mid ?? null,
      at: this.now(),
    })
  }

  /**
   * 为一条当前计划在指定腕表上选择槽位并构造写入意图。
   * 返回 { attempt, allocation, wire }；真正发送由接触脚本完成。
   */
  planWatchWrite(watchId, plan, { preferredSlot = null } = {}) {
    const dev = this.ledger.device(watchId)
    const slotArray = Array.from({ length: dev.capacity }, (_, i) => dev.slots.get(i) ?? null)
    const request =
      dev.mode === 'legacy'
        ? {
            key: plan.key,
            kind: plan.kind,
            notice: plan.notice,
            revision: plan.revision,
            preferredSlot,
            replaceable: true,
          }
        : {
            key: plan.key,
            kind: plan.kind,
            notice: plan.notice,
            revision: plan.revision,
            preferredSlot,
            replaceable: true,
          }
    const allocation = allocateSlot(slotArray, request)
    if (!allocation.ok) return { ok: false, allocation }

    if (dev.mode === 'legacy') {
      const local = projectLegacyLocal(plan, dev.zone) ?? plan.local
      const attempt = this.ledger.beginWrite({
        watch: watchId,
        slot: allocation.slot,
        key: plan.key,
        kind: plan.kind,
        notice: plan.notice,
        revision: plan.revision,
        payload: { local },
        replaceable: true,
      })
      return { ok: true, allocation, attempt, wire: { op: 'SET', slot: allocation.slot, local } }
    }

    const at = formatUtcRfc3339(plan.fireAt)
    const attempt = this.ledger.beginWrite({
      watch: watchId,
      slot: allocation.slot,
      key: plan.key,
      kind: plan.kind,
      notice: plan.notice,
      revision: plan.revision,
      payload: { at },
      replaceable: true,
    })
    return {
      ok: true,
      allocation,
      attempt,
      wire: { cmd: 'SET', slot: allocation.slot, reminder: plan.notice, revision: plan.revision, at },
    }
  }

  /** 重连对账：根据台账槽位与当前计划，返回仍需写入的计划。 */
  reconciliationNeeded(watchId) {
    const dev = this.ledger.device(watchId)
    const needed = []
    for (const plan of this.ledger.currentPlans()) {
      const matching = [...dev.slots.values()].filter(s => {
        if (s.key === plan.key) return true
        if (dev.mode === 'legacy' && plan.fireAt != null && s.local) {
          return projectLegacyLocal(plan, dev.zone) === s.local
        }
        if (dev.mode === 'absolute' && plan.fireAt != null && s.at) {
          return Math.abs(Date.parse(s.at) - plan.fireAt) < 60_000
        }
        return false
      })
      const confirmed = matching.some(s => s.status === 'armed' || s.status === 'fired')
      if (!confirmed) needed.push({ plan, matching })
    }
    return needed
  }
}

/** 客舱信息盒：只在自己的接触/呈现时段内把收到的通知送进机内。 */
export class CabinBox {
  constructor({ id = 'CABIN', world, windows = [] }) {
    this.id = id
    this.kind = 'cabin'
    this.world = world
    this.windows = windows // [{start,end}] epoch 或 RFC 字符串
    this.known = new Map() // key -> message
    this.presented = new Set()
    this.presentations = []
  }

  receive(message) {
    const rec = message.rec ?? message
    const key = `${rec.notice}#r${rec.revision}`
    this.known.set(key, { ...rec, receivedAt: message.at ?? this.now() })
    this.world?.log?.('cabin-receive', `客舱信息盒收到 ${key}：登机口 ${rec.gate}`, { key, gate: rec.gate })
  }

  inWindow(epoch) {
    return this.windows.some(w => epoch >= Date.parse(w.start) && epoch <= Date.parse(w.end))
  }

  onMinute(epoch) {
    if (!this.inWindow(epoch)) return []
    const out = []
    for (const [key, rec] of this.known) {
      if (this.presented.has(key)) continue
      this.presented.add(key)
      const presentation = { at: epoch, key, notice: rec.notice, revision: rec.revision, gate: rec.gate, boarding: rec.boarding }
      this.presentations.push(presentation)
      out.push(presentation)
      this.world?.log?.('cabin-present', `客舱信息盒在接触时段把 ${key} 送进机内：当前登机口 ${rec.gate}`, presentation)
    }
    return out
  }
}

/** 转机服务（柜台/转机信息）：发布通知修订，并按投递计划送达到客舱与手机。 */
export class TransferService {
  constructor({ id = 'TRANSFER', world }) {
    this.id = id
    this.kind = 'transfer'
    this.world = world
    this.published = []
  }

  /**
   * 发布一条修订；deliveries 描述合成信息fabric的投递时刻与目标，
   * 与 data/inputs.json 的 delivery 记录同构。
   */
  publish(rec, deliveries = []) {
    this.published.push({ rec, at: this.world.clock.now })
    this.world?.log?.('transfer-publish', `转机服务发布 ${rec.notice} r${rec.revision}：boarding=${rec.boarding} gate=${rec.gate}`, { rec })
    for (const d of deliveries) {
      this.world.scheduleDelivery({
        at: d.at,
        to: d.to,
        message: {
          kind: 'notice-delivery',
          notice: rec.notice,
          revision: rec.revision,
          at: Date.parse(d.at),
          source: 'transfer-service',
          rec,
        },
      })
    }
    return rec
  }

  /** 迟来的旧版本重放（用于验证旧版本不能重置新状态）。 */
  publishStaleReplay(rec, at, to = 'PHONE') {
    this.world.scheduleDelivery({
      at,
      to,
      message: { kind: 'notice', source: 'late-replay', replay: true, at: Date.parse(at), rec },
    })
    this.world?.log?.('transfer-stale-replay', `转机服务链路重放迟来旧版本 ${rec.notice} r${rec.revision}（@${at}）`)
  }
}
