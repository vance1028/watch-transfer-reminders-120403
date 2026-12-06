// 手机侧权威台账：
// - 通知修订 / 生效区间 / 旅客提前量与确认（旧版本不可回滚）
// - 设备槽位状态与写入日志（offer -> sent -> armed -> fired 的完整链路）
// - 设备回报三分类：真正震动 / 设备报告已安排 / 尚未确认写入
// - 逻辑提醒到达去重：跨时区换算、多端投影、分片重传都只算一次“已到达”

import {
  EVIDENCE_SCHEDULED,
  EVIDENCE_VIBRATED,
  buildDeadlinePlan,
  buildPersonalPlan,
  normalizeDeviceReport,
  stableFingerprint,
} from './domain.mjs'
import { formatLocalMinute, formatUtcRfc3339, resolveLegacyFire } from './time.mjs'

let attemptSeq = 0

export class PhoneLedger {
  constructor({ now = null } = {}) {
    this.clockNow = now // 由世界注入的合成时钟读取函数（可选）
    // notice -> Map<revision, rec>
    this.notices = new Map()
    this.currentRevision = new Map() // notice -> revision
    this.currentReceivedAt = new Map() // notice -> epoch
    this.adjustments = new Map() // notice -> { leadMinutes, seq, confirmed, at }
    this.passengerAcks = [] // 旅客确认消息（永不被设备/服务消息覆盖）
    this.staleRejections = []
    this.audit = []

    // scheduleKey -> plan（含历史修订，用于回报归因）
    this.schedules = new Map()
    // personalKey -> plan
    this.personalPlans = new Map()

    // watchId -> DeviceLedgerState
    this.devices = new Map()

    this.reports = [] // 归一化回报（按指纹去重）
    this.reportFingerprints = new Set()
    this.vibrations = [] // 真正震动证据（设备端）
    this.phoneVibrations = [] // 手机兜底自身的震动
    this.scheduledEvidence = [] // 设备报告 armed/read 的安排证据
    this.arrivals = new Map() // scheduleKey -> 逻辑到达记录（去重）
    this.writeAttempts = [] // 写入尝试日志
    this.bootEvidence = new Map() // watch -> boot -> { epoch, tick, at }

    this.transcript = []
  }

  now() {
    return typeof this.clockNow === 'function' ? this.clockNow() : this.clockNow ?? Date.now()
  }

  log(kind, message, data = {}) {
    const entry = { at: this.now(), kind, message, ...data }
    this.audit.push(entry)
    this.transcript.push(entry)
    return entry
  }

  device(watchId, profile = {}) {
    if (!this.devices.has(watchId)) {
      this.devices.set(watchId, {
        id: watchId,
        mode: profile.mode ?? 'legacy',
        zone: profile.zone ?? 'UTC',
        capacity: profile.slots ?? profile.capacity ?? 0,
        boot: profile.boot ?? null,
        slots: new Map(), // slot -> slotState
      })
    }
    return this.devices.get(watchId)
  }

  /** 载入 data/inputs.json 里的台账初始资料（设备、预留槽、历史回报）。 */
  loadFixtureSeed(inputs, { at = null } = {}) {
    for (const d of inputs.devices ?? []) this.device(d.id, d)
    for (const n of inputs.notices ?? []) {
      this.applyNotice(n, { at: at ?? Date.parse(n.boarding) - 60 * 60_000, source: 'fixture' })
    }
    for (const r of inputs.reserved ?? []) {
      const dev = this.device(r.watch)
      const noticeRec = (inputs.notices ?? []).find(n => n.notice === r.id && Number(n.revision) === Number(r.revision))
      let key
      let kind = 'personal'
      if (noticeRec) {
        key = buildDeadlinePlan(noticeRec).key
        kind = 'deadline'
      } else {
        key = `personal:${r.id}`
        this.registerPersonal(
          buildPersonalPlan({
            id: r.id,
            local: r.local ?? null,
            zone: dev.zone,
            label: r.source ?? r.id,
            replaceable: r.replaceable ?? false,
          }),
        )
      }
      dev.slots.set(r.slot, {
        slot: r.slot,
        key,
        notice: noticeRec ? r.id : null,
        revision: r.revision ?? null,
        kind,
        local: r.local ?? null,
        at: r.at ?? null,
        replaceable: r.replaceable ?? (kind === 'deadline'),
        protected: r.replaceable === false,
        status: 'reserved',
        boot: r.boot ?? null,
        updatedAt: at,
        source: 'reserved-fixture',
      })
      if (r.boot) dev.boot = r.boot
    }
    for (const reply of inputs.replies ?? []) {
      this.ingestDeviceReport(reply, { transport: reply.__transport ?? 'fixture', receivedAt: at })
    }
  }

  // ---------- 通知修订与旅客状态 ----------

  /**
   * 应用一条通知修订。旧修订一律拒绝，不改动当前计划、提前量与确认。
   * 返回 { applied, reason, superseded? }。
   */
  applyNotice(rec, { at = this.now(), source = 'service' } = {}) {
    const notice = rec.notice
    if (!this.notices.has(notice)) this.notices.set(notice, new Map())
    const byRev = this.notices.get(notice)
    const incomingRev = Number(rec.revision)
    const currentRev = this.currentRevision.get(notice)

    if (currentRev != null && incomingRev < currentRev) {
      const rejection = {
        notice,
        incomingRevision: incomingRev,
        currentRevision: currentRev,
        at,
        source,
        gate: rec.gate ?? null,
        boarding: rec.boarding ?? null,
        reason: 'stale-revision-rejected',
      }
      this.staleRejections.push(rejection)
      this.log('notice-stale-rejected', `拒绝迟来旧版本 ${notice} r${incomingRev}（当前 r${currentRev}）`, rejection)
      return { applied: false, reason: 'stale', rejection }
    }

    if (currentRev === incomingRev) {
      const existing = byRev.get(incomingRev)
      const same =
        existing &&
        existing.gate === rec.gate &&
        existing.boarding === rec.boarding &&
        Number(existing.leadMinutes) === Number(rec.leadMinutes)
      if (same) return { applied: false, reason: 'duplicate' }
      this.log('notice-same-revision-conflict', `${notice} r${incomingRev} 内容冲突，保留首条权威记录`, {
        incoming: rec,
      })
      return { applied: false, reason: 'conflict' }
    }

    const record = { ...rec, revision: incomingRev, effectiveStart: at, effectiveEnd: null, source }
    byRev.set(incomingRev, record)
    if (currentRev != null) {
      const old = byRev.get(currentRev)
      if (old) old.effectiveEnd = at
    }
    this.currentRevision.set(notice, incomingRev)
    this.currentReceivedAt.set(notice, at)

    const adjustment = this.adjustments.get(notice) ?? null
    const plan = buildDeadlinePlan(record, adjustment)
    this.schedules.set(plan.key, plan)
    this.log(
      'notice-applied',
      `${notice} 生效 r${incomingRev}：登机 ${record.boarding}，登机口 ${record.gate}，提前 ${record.leadMinutes} 分钟`,
      { planKey: plan.key, fireAt: plan.fireAt, gate: record.gate },
    )
    return { applied: true, reason: currentRev == null ? 'first' : 'superseded', superseded: currentRev, plan }
  }

  /** 旅客调整某航段的提前量（后续时段可由旅客调整）。 */
  adjustLead(notice, leadMinutes, { at = this.now(), confirmed = true } = {}) {
    const currentRev = this.currentRevision.get(notice)
    if (currentRev == null) throw new Error(`未知航段 ${notice}，无法调整提前量`)
    const prev = this.adjustments.get(notice)
    const seq = (prev?.seq ?? 0) + 1
    const adjustment = { leadMinutes: Number(leadMinutes), seq, confirmed, at }
    this.adjustments.set(notice, adjustment)
    const rec = this.notices.get(notice).get(currentRev)
    const plan = buildDeadlinePlan(rec, adjustment)
    this.schedules.set(plan.key, plan)
    this.passengerAcks.push({ type: 'lead-adjust', notice, revision: currentRev, ...adjustment })
    this.log('passenger-adjust-lead', `旅客将 ${notice} 提前量调整为 ${leadMinutes} 分钟（第 ${seq} 版）`, {
      planKey: plan.key,
      fireAt: plan.fireAt,
    })
    return plan
  }

  /** 旅客对某条提醒/通知的确认消息；旧版本到达不得清除它。 */
  passengerConfirm({ notice, revision = null, at = this.now(), text = null } = {}) {
    const ack = {
      type: 'confirmation',
      notice,
      revision: revision ?? this.currentRevision.get(notice),
      at,
      text,
      seq: this.passengerAcks.length + 1,
    }
    this.passengerAcks.push(ack)
    this.log('passenger-confirm', `旅客确认 ${notice} r${ack.revision}${text ? `：${text}` : ''}`, ack)
    return ack
  }

  /** 当前生效的全部提醒计划（截止提醒 + 自用闹钟）。 */
  currentPlans() {
    const plans = []
    for (const [notice, rev] of this.currentRevision) {
      const rec = this.notices.get(notice).get(rev)
      plans.push(buildDeadlinePlan(rec, this.adjustments.get(notice) ?? null))
    }
    for (const p of this.personalPlans.values()) plans.push(p)
    return plans.sort((a, b) => (a.fireAt ?? Infinity) - (b.fireAt ?? Infinity))
  }

  registerPersonal(plan) {
    this.personalPlans.set(plan.key, plan)
    this.schedules.set(plan.key, plan)
    return plan
  }

  // ---------- 写入日志 ----------

  beginWrite({ watch, slot, key, kind = 'deadline', notice = null, revision = null, payload, replaceable = true }) {
    attemptSeq += 1
    const attempt = {
      id: `W${String(attemptSeq).padStart(3, '0')}`,
      watch,
      slot,
      key,
      kind,
      notice,
      revision,
      payload, // 线路载荷（legacy: {local}；v2: {at,...}）
      status: 'offered', // offered -> sent -> armed -> fired | failed
      createdAt: this.now(),
      updatedAt: this.now(),
      attempts: [{ at: this.now(), status: 'offered', note: '生成写入命令' }],
      confirmedBy: null, // 'armed-report' | 'firing-evidence'
      recoveredByAttempt: null,
    }
    this.writeAttempts.push(attempt)
    const dev = this.device(watch)
    dev.slots.set(slot, {
      ...(dev.slots.get(slot) ?? { slot }),
      slot,
      key,
      kind,
      notice,
      revision,
      local: payload?.local ?? dev.slots.get(slot)?.local ?? null,
      at: payload?.at ?? null,
      replaceable,
      status: 'write-pending',
      updatedAt: this.now(),
      attemptId: attempt.id,
    })
    return attempt
  }

  markAttempt(attemptId, status, note = '') {
    const a = this.writeAttempts.find(x => x.id === attemptId)
    if (!a) return
    a.status = status
    a.updatedAt = this.now()
    a.attempts.push({ at: this.now(), status, note })
  }

  recordBootSync(watch, boot, tick, at = this.now()) {
    if (!boot) return
    if (!this.bootEvidence.has(watch)) this.bootEvidence.set(watch, new Map())
    const map = this.bootEvidence.get(watch)
    // 同步回执携带当前 tick：bootEpoch ≈ 回执时刻 - tick 分钟。
    const epoch = Number.isInteger(tick) ? at - tick * 60_000 : null
    const prev = map.get(boot)
    map.set(boot, { epoch: prev?.epoch ?? epoch, lastTick: tick, lastAt: at })
    const dev = this.devices.get(watch)
    if (dev) dev.boot = boot
  }

  // ---------- 设备回报摄入与三分类 ----------

  ingestDeviceReport(raw, meta = {}) {
    const report = normalizeDeviceReport(raw, meta)
    const fp = stableFingerprint(report.raw)
    if (this.reportFingerprints.has(fp)) {
      return { duplicate: true, report }
    }
    this.reportFingerprints.add(fp)
    this.reports.push(report)

    if (report.op === 'sync') {
      this.recordBootSync(report.watch, report.boot, report.tick, meta.at ?? this.now())
      return { duplicate: false, report, kind: 'sync' }
    }

    if (report.op === 'fired' || report.fired === true) {
      const firing = this._recordFiring(report, meta)
      return { duplicate: false, report, kind: EVIDENCE_VIBRATED, firing }
    }

    if (report.op === 'armed') {
      const evidence = this._recordScheduled(report, 'armed')
      return { duplicate: false, report, kind: EVIDENCE_SCHEDULED, evidence }
    }

    if (report.op === 'read' || report.op === 'slot') {
      this._recordScheduled(report, 'read')
      return { duplicate: false, report, kind: 'read' }
    }

    this.log('report-unknown-op', `未识别的设备回报 op=${report.op}`, { report })
    return { duplicate: false, report, kind: 'unknown' }
  }

  _correlateKey(report) {
    // 1) 回报显式携带 revision + reminder/notice/at（新机绝对协议）
    if (report.revision != null && report.reminder) {
      const hit = [...this.schedules.values()].find(
        p => p.notice === report.reminder && p.revision === Number(report.revision),
      )
      if (hit) return { key: hit.key, plan: hit, how: 'explicit-revision' }
    }
    if (report.at && report.revision != null) {
      const at = Date.parse(report.at)
      const hit = [...this.schedules.values()].find(
        p => p.revision === Number(report.revision) && p.fireAt != null && Math.abs(p.fireAt - at) < 60_000,
      )
      if (hit) return { key: hit.key, plan: hit, how: 'absolute-at' }
    }
    // 2) 台账槽位当前占用（本次写入已登记意图/armed）
    const dev = this.devices.get(report.watch)
    const slotState = dev?.slots.get(report.slot)
    if (slotState?.key) {
      if (!report.local || slotState.local === report.local || slotState.local == null) {
        const plan = this.schedules.get(slotState.key) ?? this.personalPlans.get(slotState.key)
        return { key: slotState.key, plan: plan ?? null, how: 'slot-ledger' }
      }
    }
    // 3) 用设备时区把各计划投影成本地标签再匹配（旧机 fired 不带 revision）
    if (report.local && dev) {
      const matches = []
      for (const plan of this.schedules.values()) {
        if (plan.fireAt == null) continue
        if (formatLocalMinute(plan.fireAt, dev.zone) === report.local) matches.push(plan)
      }
      if (matches.length === 1) return { key: matches[0].key, plan: matches[0], how: 'local-projection' }
      if (matches.length > 1) {
        // 同一本地标签可能同时命中重复小时两侧的计划；优先当前修订。
        const current = this.currentRevision.get(matches[0].notice)
        const cur = matches.find(m => m.revision === current)
        if (cur) return { key: cur.key, plan: cur, how: 'local-projection-current' }
      }
    }
    return { key: null, plan: null, how: 'unattributed' }
  }

  _recordFiring(report) {
    const dev = this.devices.get(report.watch)
    const correlation = this._correlateKey(report)

    let resolution
    if (report.at) {
      resolution = {
        ambiguous: false,
        resolved: Date.parse(report.at),
        confidence: 'absolute-protocol',
        candidates: [{ at: Date.parse(report.at), rfc: report.at, occurrence: 'unique' }],
        reasons: ['新机回执携带绝对时点 at'],
      }
    } else if (report.local && dev) {
      const bootMap = this.bootEvidence.get(report.watch) ?? new Map()
      resolution = resolveLegacyFire({
        local: report.local,
        zone: dev.zone,
        boot: report.boot,
        tick: report.tick,
        bootEpochByBoot: Object.fromEntries([...bootMap.entries()].map(([b, v]) => [b, v.epoch])),
      })
    } else {
      resolution = { ambiguous: true, resolved: null, candidates: [], confidence: 'none', reasons: ['缺少本地标签或时区'] }
    }

    const firing = {
      id: `F${this.vibrations.length + 1}`.padStart(4, '0'),
      watch: report.watch,
      slot: report.slot,
      boot: report.boot,
      tick: report.tick,
      local: report.local,
      // 未获证据裁决时保持 null：候选时刻只存在于 resolution 中，
      // 后台不得把重复小时的第一个候选自行当作确定时点。
      at: resolution.resolved ?? null,
      resolution,
      key: correlation.key,
      attribution: correlation.how,
      notice: correlation.plan?.notice ?? report.reminder ?? null,
      revision: correlation.plan?.revision ?? report.revision ?? null,
      kind: correlation.plan?.kind ?? 'deadline',
      transport: report.transport,
      receivedAt: this.now(),
      fingerprint: stableFingerprint(report.raw),
    }
    this.vibrations.push(firing)

    // 槽位标记已震动；若震动归因的键与台账槽位旧键不同，说明槽内容曾被
    // 一次缺少 armed 回执的写入改写（由震动证据恢复实际内容）。
    if (dev && report.slot != null) {
      const existing = dev.slots.get(report.slot) ?? { slot: report.slot }
      dev.slots.set(report.slot, {
        ...existing,
        status: 'fired',
        firedAt: firing.at ?? existing.firedAt ?? null,
        boot: report.boot ?? existing.boot ?? null,
        key: correlation.key ?? existing.key,
        notice: correlation.plan?.notice ?? existing.notice ?? null,
        revision: correlation.plan?.revision ?? existing.revision ?? null,
        local: report.local ?? existing.local ?? null,
        at: report.at ?? existing.at ?? null,
        contentInferredFromFiring: Boolean(correlation.key && existing.key && existing.key !== correlation.key),
      })
    }

    // 关联写入尝试：
    // - 若同槽同键最近一次尝试还没有任何确认（armed 回执丢失、只等来震动），
    //   则本次震动证明该次写入确实落地（半写恢复）。
    // - 若最近一次尝试已被 armed 确认（例如重连后重发成功），更早的失败/半写
    //   尝试保持“未确认”，由 recoveryMap 记录它被哪次后续尝试/震动救回。
    if (correlation.key) {
      const matching = this.writeAttempts.filter(
        a => a.watch === report.watch && a.slot === report.slot && a.key === correlation.key,
      )
      const latest = matching[matching.length - 1]
      if (latest && !latest.confirmedBy) {
        latest.confirmedBy = 'firing-evidence'
        latest.status = 'fired'
        latest.updatedAt = this.now()
        latest.attempts.push({ at: this.now(), status: 'fired-confirmed', note: '设备震动回报证明写入已落地（可能此前 armed 回执丢失）' })
      }
    }

    this._markArrived(correlation.key, {
      end: report.watch,
      at: firing.at,
      firingId: firing.id,
      ambiguous: resolution.ambiguous,
    })
    this.log(
      'device-fired',
      `${report.watch} 槽${report.slot} 实际震动（boot=${report.boot} tick=${report.tick} ${report.local ?? report.at ?? ''}）→ ${correlation.key ?? '未归因'}`,
      { firing },
    )
    return firing
  }

  _recordScheduled(report, op) {
    const dev = this.device(report.watch)
    const correlation = this._correlateKey(report)
    const slotState = {
      slot: report.slot,
      key: correlation.key ?? dev.slots.get(report.slot)?.key ?? null,
      notice: correlation.plan?.notice ?? report.reminder ?? dev.slots.get(report.slot)?.notice ?? null,
      revision: correlation.plan?.revision ?? report.revision ?? dev.slots.get(report.slot)?.revision ?? null,
      kind: correlation.plan?.kind ?? dev.slots.get(report.slot)?.kind ?? 'deadline',
      local: report.local ?? dev.slots.get(report.slot)?.local ?? null,
      at: report.at ?? dev.slots.get(report.slot)?.at ?? null,
      status: op === 'armed' ? 'armed' : 'read',
      boot: report.boot ?? dev.boot ?? null,
      tick: report.tick ?? null,
      updatedAt: this.now(),
    }
    dev.slots.set(report.slot, slotState)
    if (report.boot) dev.boot = report.boot

    const evidence = {
      id: `S${this.scheduledEvidence.length + 1}`.padStart(4, '0'),
      watch: report.watch,
      slot: report.slot,
      op,
      boot: report.boot,
      tick: report.tick,
      local: report.local,
      at: report.at,
      revision: report.revision,
      key: slotState.key,
      attribution: correlation.how,
      transport: report.transport,
      receivedAt: this.now(),
      fingerprint: stableFingerprint(report.raw),
    }
    this.scheduledEvidence.push(evidence)

    // 关联写入日志：armed 是设备真正保存的证据
    const attempt = [...this.writeAttempts]
      .filter(a => a.watch === report.watch && a.slot === report.slot)
      .reverse()
      .find(a => a.status !== 'armed' && a.status !== 'fired')
    if (attempt && (slotState.key == null || attempt.key === slotState.key)) {
      attempt.confirmedBy = 'armed-report'
      attempt.status = 'armed'
      attempt.updatedAt = this.now()
      attempt.attempts.push({ at: this.now(), status: 'armed', note: '设备回报已保存槽位' })
      if (slotState.key == null) slotState.key = attempt.key
    }

    this.log(
      'device-armed',
      `${report.watch} 槽${report.slot} 报告已安排（op=${op}${report.revision ? ` r${report.revision}` : ''}${report.local ? ` local=${report.local}` : ''}）→ ${slotState.key ?? '未归因'}`,
      { evidence },
    )
    return evidence
  }

  /** 手机兜底震动（由手机自己的调度器在合成时间到达时产生）。 */
  recordPhoneFiring(key, at = this.now()) {
    const plan = this.schedules.get(key)
    const rec = { id: `P${this.phoneVibrations.length + 1}`.padStart(4, '0'), key, at, plan: plan ? { notice: plan.notice, revision: plan.revision, kind: plan.kind } : null }
    this.phoneVibrations.push(rec)
    this._markArrived(key, { end: 'phone', at, firingId: rec.id })
    this.log('phone-fallback-fired', `手机兜底提醒震动：${key}`, rec)
    return rec
  }

  /**
   * 逻辑到达去重：同一 scheduleKey 无论多少端、多少种时区投影、
   * 多少条重复回报，arrivals 中只出现一次；各端震动全部保留。
   */
  _markArrived(key, { end, at, firingId, ambiguous = false }) {
    if (!key) return null
    let arrival = this.arrivals.get(key)
    if (!arrival) {
      arrival = { key, firstAt: at, firstEnd: end, ambiguous, ends: [] }
      this.arrivals.set(key, arrival)
    }
    arrival.ends.push({ end, at, firingId, ambiguous })
    if (ambiguous) arrival.ambiguous = true
    return arrival
  }

  /** 三分类视图：真正震动 / 设备报告已安排 / 尚未确认写入。 */
  evidenceBuckets() {
    const confirmedAttemptKeys = new Set(
      this.writeAttempts.filter(a => a.confirmedBy).map(a => `${a.watch}:${a.slot}:${a.key}`),
    )
    const unconfirmed = this.writeAttempts.filter(a => !a.confirmedBy)
    return {
      vibrated: this.vibrations,
      scheduled: this.scheduledEvidence,
      unconfirmedWrites: unconfirmed,
      // 便于判定：哪些未确认写入后来被同槽同键的其它尝试/震动救回
      recoveryMap: this._buildRecoveryMap(confirmedAttemptKeys),
    }
  }

  _buildRecoveryMap() {
    const map = new Map()
    for (const a of this.writeAttempts) {
      const later = this.writeAttempts.find(
        b => b !== a && b.watch === a.watch && b.slot === a.slot && b.key === a.key && b.id > a.id && b.confirmedBy,
      )
      const firing = this.vibrations.find(
        f => f.watch === a.watch && f.slot === a.slot && f.key === a.key,
      )
      if (later || firing) {
        map.set(a.id, { recoveredByAttempt: later?.id ?? null, recoveredByFiring: firing?.id ?? null })
      }
    }
    return map
  }

  /**
   * 在某时刻对当前计划做“断连覆盖”分诊：
   * - phone：手机兜底必然立即处理
   * - watch-may-alert：至少一个腕表有已确认的匹配槽且时点未过
   * - watch-unconfirmed：写入已发但未确认
   * - missed：时点已过且任何端都没有震动证据（根本赶不上）
   */
  coverageAt(at = this.now()) {
    const out = []
    for (const plan of this.currentPlans()) {
      const phoneFired = this.phoneVibrations.some(p => p.key === plan.key)
      const phoneScheduled = true // 手机兜底始终持有当前计划（不被同步撤销）
      const watchCoverage = []
      for (const dev of this.devices.values()) {
        const slotHits = [...dev.slots.values()].filter(s => {
          if (s.key === plan.key) return true
          // 旧机回报不带 revision 时，用本地投影兜底匹配
          if (plan.fireAt != null && s.local) {
            return formatLocalMinute(plan.fireAt, dev.zone) === s.local
          }
          return false
        })
        for (const s of slotHits) {
          const firing = this.vibrations.find(f => f.watch === dev.id && f.slot === s.slot && (f.key === plan.key || !f.key))
          const armed = s.status === 'armed' || s.status === 'fired' || s.status === 'read'
          const projectedAt = plan.fireAt
          const ambiguousLocal =
            dev.mode === 'legacy' && s.local
              ? resolveLegacyFire({ local: s.local, zone: dev.zone }).ambiguous
              : false
          watchCoverage.push({
            watch: dev.id,
            mode: dev.mode,
            slot: s.slot,
            status: s.status,
            armed,
            fired: Boolean(firing) || s.status === 'fired',
            fireAt: projectedAt,
            ambiguousLocal,
            inFuture: projectedAt != null && projectedAt > at,
          })
        }
      }
      const anyFired =
        phoneFired || watchCoverage.some(w => w.fired) || this.arrivals.has(plan.key)
      let verdict
      if (plan.fireAt != null && plan.fireAt <= at) {
        // 时点已过：有任何端的震动证据就是已送达；否则是根本赶不上。
        verdict = anyFired ? 'delivered' : 'missed'
      } else if (phoneScheduled) {
        // 未来提醒：手机兜底始终立即承担；腕表有已确认槽才可能同时提示。
        verdict = watchCoverage.some(w => w.armed && w.inFuture) ? 'phone+watch' : 'phone-only'
      } else {
        verdict = 'unknown'
      }
      out.push({
        key: plan.key,
        kind: plan.kind,
        notice: plan.notice,
        revision: plan.revision,
        label: plan.label ?? (plan.notice ? `${plan.notice} r${plan.revision} 截止提醒` : plan.id),
        fireAt: plan.fireAt,
        fireAtRfc: plan.fireAt != null ? formatUtcRfc3339(plan.fireAt) : null,
        phone: { fallback: phoneScheduled, fired: phoneFired },
        watches: watchCoverage,
        verdict,
      })
    }
    return out
  }

  snapshot() {
    return {
      notices: [...this.notices.entries()].map(([notice, byRev]) => ({
        notice,
        currentRevision: this.currentRevision.get(notice),
        revisions: [...byRev.values()].map(r => ({
          revision: r.revision,
          boarding: r.boarding,
          gate: r.gate,
          leadMinutes: r.leadMinutes,
          effectiveStart: r.effectiveStart ? formatUtcRfc3339(r.effectiveStart) : null,
          effectiveEnd: r.effectiveEnd ? formatUtcRfc3339(r.effectiveEnd) : null,
          source: r.source,
        })),
      })),
      adjustments: [...this.adjustments.entries()].map(([notice, a]) => ({ notice, ...a })),
      passengerAcks: this.passengerAcks,
      staleRejections: this.staleRejections,
      devices: [...this.devices.values()].map(d => ({
        id: d.id,
        mode: d.mode,
        zone: d.zone,
        capacity: d.capacity,
        boot: d.boot,
        slots: [...d.slots.values()],
        bootEvidence: [...(this.bootEvidence.get(d.id) ?? new Map()).entries()].map(([b, v]) => ({
          boot: b,
          epoch: v.epoch,
          epochRfc: v.epoch ? formatUtcRfc3339(v.epoch) : null,
          lastTick: v.lastTick,
        })),
      })),
      reports: this.reports.map(r => ({ ...r, raw: undefined })),
      vibrations: this.vibrations,
      phoneVibrations: this.phoneVibrations,
      scheduledEvidence: this.scheduledEvidence,
      arrivals: [...this.arrivals.entries()].map(([key, a]) => ({
        key,
        ...a,
        firstAtRfc: a.firstAt ? formatUtcRfc3339(a.firstAt) : null,
      })),
      writeAttempts: this.writeAttempts,
    }
  }
}
