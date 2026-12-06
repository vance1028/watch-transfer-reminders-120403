// 合成世界：持有唯一推进的合成时钟、全部本地合成进程（手机/腕表/
// 客舱信息盒/转机服务）、定时投递 fabric 与统一分钟泵。
//
// 时钟推进是“真正”的：advanceTo 逐分钟步进，每个设备的 onMinute
// 都会按自己的槽位语义产生震动；跳变（jumpTo）只用于脚本化接触定位，
// 不触发设备调度。

import { SimClock, parseInstant } from '../time.mjs'

export class SimWorld {
  constructor(start = '2026-10-25T00:10:00Z') {
    this.clock = new SimClock(start)
    this.agents = []
    this.byId = new Map()
    this.fabric = [] // { at, to, message, delivered }
    this.logs = []
    this.minuteFirings = [] // 每次分钟泵产生的设备震动汇总
  }

  add(agent) {
    this.agents.push(agent)
    if (agent.id) this.byId.set(agent.id, agent)
    return agent
  }

  agent(id) {
    return this.byId.get(id)
  }

  log(kind, message, data = {}) {
    const entry = { at: this.clock.now, rfc: this.clock.rfc(), kind, message, ...data }
    this.logs.push(entry)
    return entry
  }

  scheduleDelivery({ at, to, message }) {
    this.fabric.push({ at: parseInstant(at), to, message, delivered: false })
  }

  /** 直接把一条消息投递给目标代理（不经时间队列）。 */
  deliverNow(to, message) {
    const agent = this.byId.get(to)
    if (!agent) throw new Error(`未知合成进程: ${to}`)
    const result = agent.receive?.(message, this)
    this.log('delivery', `即时投递 ${message?.kind ?? 'message'} → ${to}`, { to, message })
    return result
  }

  /** 把时钟定位到某时刻但不跑分钟调度（脚本化接触用）。 */
  jumpTo(value) {
    this.clock.set(value)
    return this.clock.now
  }

  /** 在指定分钟时刻跑一次泵（投递到期消息 + 全部设备分钟调度）。 */
  pumpMinute(epoch) {
    const t = typeof epoch === 'number' ? epoch : parseInstant(epoch)
    if (t > this.clock.now) this.clock.set(t)
    // 1) 信息 fabric 到期投递（先于设备调度，保证新修订在同一分钟生效）
    for (const d of this.fabric) {
      if (!d.delivered && d.at <= this.clock.now) {
        d.delivered = true
        const agent = this.byId.get(d.to)
        this.log('delivery', `合成投递 ${d.message?.kind ?? 'message'} → ${d.to} @ ${this.clock.rfc()}`, {
          to: d.to,
          message: d.message,
        })
        agent?.receive?.(d.message, this)
      }
    }
    // 2) 各进程分钟行为（手机兜底、腕表到点震动、客舱呈现）
    for (const agent of this.agents) {
      const fired = agent.onMinute?.(this.clock.now) ?? []
      if (fired.length) this.minuteFirings.push(...fired.map(f => ({ agent: agent.id, report: f, at: this.clock.now })))
    }
  }

  /** 逐分钟真正推进到目标时刻（含 DST 回拨的重复小时）。 */
  async advanceTo(value) {
    const target = parseInstant(value)
    let guard = 0
    while (this.clock.now < target) {
      this.clock.addMinutes(1)
      this.pumpMinute(this.clock.now)
      guard += 1
      if (guard > 24 * 60 * 30) throw new Error('合成时间推进步数异常')
      // 让真实 TCP 链路的微任务/IO 有机会排空（内存链路为同步投递，不受影响）。
      await Promise.resolve()
    }
    return this.clock.now
  }

  /** 统计截至目前的设备震动报告（按代理）。 */
  firingCount() {
    return this.minuteFirings.length
  }
}
