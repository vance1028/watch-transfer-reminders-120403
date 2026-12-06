// 合成设备代理：
// - LegacyWatch（W1）：2 个本地时间槽，只存 "YYYY-MM-DDTHH:mm"；
//   开机代号 boot + 启动内 16 位分钟计数 tick；重启后槽位保留，
//   震动回报只凭 {slot,op,tick,boot,local}。
// - AbsoluteWatch（W2）：4 个绝对时点槽，保存 at / 航段 / 提醒修订，
//   回执可带 revision、at、fired。
// 两者都由世界时钟按分钟驱动；回报先入队，接触时再经链路送出。

import { MINUTE_MS, formatLocalMinute, localWallToCandidates } from '../time.mjs'

const clampTick = epochMs => Math.max(0, Math.min(65535, Math.floor(epochMs / MINUTE_MS)))

export class LegacyWatch {
  /**
   * @param {object} opts
   * @param {string} opts.id
   * @param {string} opts.zone IANA 时区
   * @param {number} opts.capacity 槽数
   * @param {string} opts.bootId 当前开机代号
   * @param {number} opts.bootEpoch 本次开机的绝对时刻
   * @param {object} opts.world 合成世界（提供 clock.now 与日志）
   * @param {Array} opts.initialSlots 初始槽：[{local, armedAt, fired?}]
   */
  constructor({ id, zone, capacity = 2, bootId = 'w1', bootEpoch, world, initialSlots = [] }) {
    this.kind = 'legacy'
    this.id = id
    this.zone = zone
    this.capacity = capacity
    this.bootId = bootId
    this.bootEpoch = bootEpoch
    this.world = world
    this.slots = Array.from({ length: capacity }, (_, i) => initialSlots[i] ? { fired: false, ...initialSlots[i] } : null)
    this.reportQueue = []
    this.reboots = []
  }

  now() {
    return this.world.clock.now
  }

  tickAt(epoch = this.now()) {
    return clampTick(epoch - this.bootEpoch)
  }

  bootInfo(epoch = this.now()) {
    return { watch: this.id, boot: this.bootId, tick: this.tickAt(epoch), local: formatLocalMinute(epoch, this.zone) }
  }

  /** 重启腕表：换新 boot 代号、tick 清零；槽位内容保留。 */
  reboot(epoch, bootId) {
    const previous = this.bootId
    this.bootId = bootId ?? `w${this.reboots.length + 1}`
    this.bootEpoch = epoch
    this.reboots.push({ from: previous, to: this.bootId, at: epoch })
    this.world?.log?.('watch-reboot', `${this.id} 重启：${previous} → ${this.bootId}（tick 清零，${this.capacity} 个槽位保留）`, {
      watch: this.id,
      boot: this.bootId,
      at: epoch,
    })
    return this.bootInfo(epoch)
  }

  /** 处理一帧旧机协议 JSON；ctx.reply(obj) 把回报写回当前接触链路。 */
  handleWire(json, ctx = {}) {
    const reply = ctx.reply ?? (() => {})
    if (!json || typeof json !== 'object') return

    if (json.op === 'SYNC') {
      // 时钟同步：手机把当前绝对时刻交给腕表；腕表回带 boot/tick/本地墙钟。
      this.lastSyncAt = this.now()
      reply({ ...this.bootInfo(), op: 'sync' })
      return
    }

    if (json.op === 'READ') {
      this.slots.forEach((slot, i) => {
        if (slot) {
          reply({
            watch: this.id,
            boot: this.bootId,
            slot: i,
            op: 'read',
            tick: this.tickAt(),
            local: slot.local,
          })
        }
      })
      return
    }

    if (json.op === 'SET') {
      const slotIndex = Number(json.slot)
      if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= this.capacity) {
        reply({ watch: this.id, boot: this.bootId, slot: json.slot, op: 'error', error: 'bad-slot' })
        return
      }
      // 校验本地标签格式且在该时区存在（重复小时允许两个候选，但设备只存标签）。
      localWallToCandidates(json.local, this.zone)
      this.slots[slotIndex] = {
        local: json.local,
        armedAt: this.now(),
        fired: false,
        setAt: this.now(),
      }
      this.world?.log?.('watch-set', `${this.id} 槽${slotIndex} 写入本地提醒 ${json.local}（boot=${this.bootId}）`, {
        watch: this.id,
        slot: slotIndex,
        local: json.local,
      })
      // armed = 设备真正保存（区别于 contact 可用 / offer 已发）。
      reply({
        watch: this.id,
        boot: this.bootId,
        slot: slotIndex,
        op: 'armed',
        tick: this.tickAt(),
        local: json.local,
      })
      return
    }
  }

  /** 合成时钟每推进一分钟调用：按本地墙钟相等触发一次性槽位。 */
  onMinute(epoch) {
    const fired = []
    const wall = formatLocalMinute(epoch, this.zone)
    this.slots.forEach((slot, i) => {
      if (!slot || slot.fired) return
      // SET 当分钟即武装；只在武装之后第一次到达该墙钟时震动一次。
      if (slot.local === wall && epoch >= slot.armedAt - MINUTE_MS) {
        slot.fired = true
        slot.firedAt = epoch
        const report = {
          watch: this.id,
          boot: this.bootId,
          slot: i,
          op: 'fired',
          tick: this.tickAt(epoch),
          local: slot.local,
        }
        this.reportQueue.push(report)
        fired.push(report)
        this.world?.log?.('watch-fired', `${this.id} 槽${i} 物理震动：boot=${this.bootId} tick=${report.tick} local=${slot.local}`, {
          watch: this.id,
          report,
          at: epoch,
        })
      }
    })
    return fired
  }

  /** 接触时把积压回报全部送出（可被分片链路承载）。 */
  flushQueue(reply) {
    const queued = this.reportQueue.splice(0, this.reportQueue.length)
    for (const report of queued) reply(report)
    return queued
  }

  drainQueue() {
    return this.reportQueue.splice(0, this.reportQueue.length)
  }
}

export class AbsoluteWatch {
  constructor({ id, zone = 'Asia/Dubai', capacity = 4, bootId = 'n1', bootEpoch, world, initialSlots = [] }) {
    this.kind = 'absolute'
    this.id = id
    this.zone = zone
    this.capacity = capacity
    this.bootId = bootId
    this.bootEpoch = bootEpoch
    this.world = world
    this.slots = Array.from({ length: capacity }, (_, i) => initialSlots[i] ? { fired: false, ...initialSlots[i] } : null)
    this.reportQueue = []
  }

  now() {
    return this.world.clock.now
  }

  tickAt(epoch = this.now()) {
    return clampTick(epoch - this.bootEpoch)
  }

  /** 处理 v2 command 信封的 payload；返回 receipt payload（由路由层包装回信封）。 */
  handleV2Command(payload) {
    if (payload.cmd === 'clock-sync') {
      this.lastSyncAt = this.now()
      return { watch: this.id, boot: this.bootId, op: 'sync', tick: this.tickAt(), local: formatLocalMinute(this.now(), this.zone) }
    }
    if (payload.cmd === 'READ') {
      return {
        watch: this.id,
        boot: this.bootId,
        op: 'read',
        slots: this.slots.map((s, i) => (s ? { slot: i, at: s.at, reminder: s.reminder, revision: s.revision } : null)),
      }
    }
    if (payload.cmd === 'SET') {
      const slotIndex = Number(payload.slot)
      if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= this.capacity) {
        return { watch: this.id, boot: this.bootId, slot: payload.slot, op: 'error', error: 'bad-slot' }
      }
      const atMs = Date.parse(payload.at)
      this.slots[slotIndex] = {
        at: atMs,
        atText: payload.at,
        reminder: payload.reminder ?? null,
        revision: payload.revision ?? null,
        fired: false,
        armedAt: this.now(),
      }
      this.world?.log?.('watch-set', `${this.id} 槽${slotIndex} 写入绝对提醒 ${payload.reminder} r${payload.revision} @ ${payload.at}`, {
        watch: this.id,
        slot: slotIndex,
        payload,
      })
      // 新式机型的 armed 回执保留绝对时点、航段与修订。
      return {
        watch: this.id,
        boot: this.bootId,
        slot: slotIndex,
        op: 'armed',
        revision: payload.revision ?? null,
        reminder: payload.reminder ?? null,
        at: payload.at,
      }
    }
    return { watch: this.id, boot: this.bootId, op: 'error', error: `unknown-cmd ${payload.cmd}` }
  }

  onMinute(epoch) {
    const fired = []
    this.slots.forEach((slot, i) => {
      if (!slot || slot.fired) return
      if (slot.at <= epoch) {
        slot.fired = true
        slot.firedAt = epoch
        const report = {
          watch: this.id,
          boot: this.bootId,
          slot: i,
          op: 'fired',
          revision: slot.revision,
          reminder: slot.reminder,
          at: slot.atText ?? new Date(slot.at).toISOString(),
          fired: true,
        }
        this.reportQueue.push(report)
        fired.push(report)
        this.world?.log?.('watch-fired', `${this.id} 槽${i} 物理震动：${slot.reminder} r${slot.revision} @ ${report.at}`, {
          watch: this.id,
          report,
          at: epoch,
        })
      }
    })
    return fired
  }

  flushQueue(emit) {
    const queued = this.reportQueue.splice(0, this.reportQueue.length)
    for (const report of queued) emit(report)
    return queued
  }

  drainQueue() {
    return this.reportQueue.splice(0, this.reportQueue.length)
  }
}
