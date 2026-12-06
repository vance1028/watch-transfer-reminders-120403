// 旅客查询投影：把台账 + 合成世界状态整理成“哪个端提醒了什么、
// 实际上应该去哪个登机口”的答案，并提供终端文本渲染。

import {
  describeLocalWall,
  formatLocalMinute,
  formatUtcRfc3339,
  formatZonedRfc3339,
  parseInstant,
} from '../time.mjs'

const ZONE_PARIS = 'Europe/Paris'
const ZONE_DUBAI = 'Asia/Dubai'

function endState(ledger, key, watchId) {
  const firing = ledger.vibrations.find(f => f.key === key && f.watch === watchId)
  const scheduled = ledger.scheduledEvidence.find(e => e.key === key && e.watch === watchId)
  const dev = ledger.devices.get(watchId)
  const slot = dev ? [...dev.slots.values()].find(s => s.key === key) : null
  const knownStatus = ['armed', 'fired', 'read', 'reserved'].includes(slot?.status)
  return {
    watch: watchId,
    mode: dev?.mode ?? null,
    fired: Boolean(firing),
    firing: firing ?? null,
    scheduled: Boolean(scheduled || knownStatus),
    slotStatus: slot?.status ?? null,
    slot: slot ? slot.slot : null,
    evidence: scheduled ?? null,
  }
}

const SLOT_STATUS_TEXT = {
  reserved: '台架预留记录',
  'write-pending': '写入待确认',
  read: 'READ 回报当前占用',
  armed: '设备已保存（armed）',
  fired: '已震动（fired）',
}

/**
 * 构建旅客查询。
 * @param {PhoneLedger} ledger
 * @param {object} opts { at?: epoch|iso, fallback?: Map }
 */
export function buildPassengerQuery(ledger, { at = null, fallback = null, inputs = null } = {}) {
  const now = at == null ? ledger.now() : typeof at === 'number' ? at : parseInstant(at)

  const noticeViews = [...ledger.notices.entries()].map(([notice, byRev]) => {
    const currentRev = ledger.currentRevision.get(notice)
    const rec = byRev.get(currentRev)
    const boardingAt = rec ? parseInstant(rec.boarding) : null
    const wall = rec ? describeLocalWall(formatLocalMinute(boardingAt, ZONE_PARIS), ZONE_PARIS) : null
    const previous = currentRev != null ? [...byRev.values()].filter(r => r.revision < currentRev).sort((a, b) => b.revision - a.revision)[0] : null
    return {
      notice,
      currentRevision: currentRev,
      current: rec
        ? {
            revision: rec.revision,
            gate: rec.gate,
            boardingRaw: rec.boarding,
            boardingAt,
            boardingUtc: formatUtcRfc3339(boardingAt),
            boardingParisRfc: formatZonedRfc3339(boardingAt, ZONE_PARIS),
            boardingDubaiRfc: formatZonedRfc3339(boardingAt, ZONE_DUBAI),
            leadMinutes: rec.leadMinutes,
            wallAmbiguity: wall,
            receivedAt: ledger.currentReceivedAt.get(notice) ? formatUtcRfc3339(ledger.currentReceivedAt.get(notice)) : null,
          }
        : null,
      previous: previous
        ? {
            revision: previous.revision,
            gate: previous.gate,
            boardingRaw: previous.boarding,
            boardingAt: parseInstant(previous.boarding),
            boardingUtc: formatUtcRfc3339(parseInstant(previous.boarding)),
            boardingParisRfc: formatZonedRfc3339(parseInstant(previous.boarding), ZONE_PARIS),
            leadMinutes: previous.leadMinutes,
          }
        : null,
    }
  })

  const gateDecision = noticeViews.find(n => n.notice === 'G82') ?? noticeViews[0] ?? null
  const decision = gateDecision
    ? {
        notice: gateDecision.notice,
        gate: gateDecision.current.gate,
        revision: gateDecision.current.revision,
        boardingUtc: gateDecision.current.boardingUtc,
        boardingParis: gateDecision.current.boardingParisRfc,
        supersedes: gateDecision.previous
          ? { revision: gateDecision.previous.revision, gate: gateDecision.previous.gate, boardingUtc: gateDecision.previous.boardingUtc, boardingParis: gateDecision.previous.boardingParisRfc }
          : null,
        explanation: buildGateExplanation(gateDecision),
      }
    : null

  // 提醒行：所有登记过的计划（含被取代的旧修订），按时间排序。
  const allKeys = new Set([...ledger.schedules.keys()])
  for (const p of ledger.currentPlans()) allKeys.add(p.key)
  const rows = [...allKeys].map(key => {
    const plan = ledger.schedules.get(key)
    const arrival = ledger.arrivals.get(key) ?? null
    const phoneFiring = ledger.phoneVibrations.find(p => p.key === key) ?? null
    const fb = fallback?.get(key) ?? null
    const watchIds = [...ledger.devices.keys()]
    const ends = {
      phone: {
        state: phoneFiring ? 'fired' : fb?.status === 'fired' ? 'fired' : fb?.status === 'superseded' ? 'superseded' : 'scheduled',
        firedAt: phoneFiring?.at ?? fb?.firedAt ?? null,
      },
    }
    for (const w of watchIds) ends[w] = endState(ledger, key, w)
    return {
      key,
      kind: plan?.kind ?? 'deadline',
      notice: plan?.notice ?? null,
      revision: plan?.revision ?? null,
      localLabel: plan?.local ?? null,
      superseded:
        plan?.kind === 'deadline' &&
        plan.notice &&
        ledger.currentRevision.get(plan.notice) != null &&
        ledger.currentRevision.get(plan.notice) > plan.revision,
      currentRevision: plan?.notice ? ledger.currentRevision.get(plan.notice) : null,
      label: plan?.label ?? (plan?.notice ? `${plan.notice} r${plan.revision} 截止提醒（T-${plan.leadMinutes}min）` : key),
      fireAt: plan?.fireAt ?? null,
      fireAtRfc: plan?.fireAt != null ? formatUtcRfc3339(plan.fireAt) : null,
      localProjections: watchIds
        .map(w => {
          const dev = ledger.devices.get(w)
          if (dev.mode !== 'legacy' || plan?.fireAt == null) return null
          const local = formatLocalMinute(plan.fireAt, dev.zone)
          return { watch: w, zone: dev.zone, local, ambiguity: describeLocalWall(local, dev.zone) }
        })
        .filter(Boolean),
      logicalArrived: Boolean(arrival),
      arrivalEnds: arrival?.ends ?? [],
      ends,
    }
  }).sort((a, b) => (a.fireAt ?? Infinity) - (b.fireAt ?? Infinity))

  const buckets = ledger.evidenceBuckets()
  const coverage = ledger.coverageAt(at)

  return {
    at: formatUtcRfc3339(now),
    atEpoch: now,
    clockLocal: {
      paris: formatZonedRfc3339(now, ZONE_PARIS),
      dubai: formatZonedRfc3339(now, ZONE_DUBAI),
    },
    gateDecision: decision,
    notices: noticeViews,
    reminderRows: rows,
    evidence: {
      vibrated: buckets.vibrated,
      scheduled: buckets.scheduled,
      unconfirmedWrites: buckets.unconfirmedWrites.map(a => ({
        id: a.id,
        watch: a.watch,
        slot: a.slot,
        key: a.key,
        status: a.status,
        lastNote: a.attempts.at(-1)?.note ?? '',
        recovery: buckets.recoveryMap.get(a.id) ?? null,
      })),
    },
    phoneFallback: [...(fallback?.values() ?? [])].map(f => ({ ...f, fireAtRfc: f.fireAt ? formatUtcRfc3339(f.fireAt) : null })),
    passengerAcks: ledger.passengerAcks,
    staleRejections: ledger.staleRejections,
    coverage,
  }
}

function buildGateExplanation(view) {
  const cur = view.current
  const prev = view.previous
  if (!prev) return `当前有效通知为 ${view.notice} r${cur.revision}，登机口 ${cur.gate}。`
  const earlierMin = Math.round((prev.boardingAt - cur.boardingAt) / 60_000)
  return [
    `转机柜台把 ${view.notice} 从 r${prev.revision}（${prev.gate}，${prev.boardingParisRfc} / UTC ${prev.boardingUtc}）`,
    `提前到 r${cur.revision}（${cur.gate}，${cur.boardingParisRfc} / UTC ${cur.boardingUtc}）。`,
    `按绝对时刻计算新班次早了 ${earlierMin} 分钟；但巴黎正逢夏令时回拨重复的一小时，`,
    `墙上的 02:37（+01，第二次）与 02:46（+02，第一次）不能直接比大小——必须以 RFC3339 偏移后的绝对时刻为准。`,
    `因此旅客实际应去 ${cur.gate}。`,
  ].join('')
}

const line = (text = '') => text

/** 震动证据的可显示时刻：旧机给本地墙钟标签，新机/裁决给绝对 epoch。 */
function evidenceInstantText(f) {
  if (f.local) return f.local
  if (typeof f.at === 'number') return formatUtcRfc3339(f.at)
  return f.at ?? '?'
}

function recoveryText(a) {
  if (!a.recovery) return '仍未确认'
  const parts = []
  if (a.recovery.recoveredByAttempt) parts.push(`后续写入尝试 ${a.recovery.recoveredByAttempt}`)
  if (a.recovery.recoveredByFiring) parts.push(`震动回报 ${a.recovery.recoveredByFiring}`)
  return parts.length ? `已被${parts.join('、')} 救回` : '仍未确认'
}

/** 渲染终端可读的旅客查询报告。 */
export function renderQueryText(q, { cabin = null, coverageSnapshots = [] } = {}) {
  const out = []
  out.push('════════════════════════════════════════════════════════')
  out.push(` 旅客旅程查询  合成时刻 ${q.at}（巴黎 ${q.clockLocal.paris}｜迪拜 ${q.clockLocal.dubai}）`)
  out.push('════════════════════════════════════════════════════════')

  if (q.gateDecision) {
    const g = q.gateDecision
    out.push('')
    out.push(`【实际登机口】${g.notice} 最新有效修订 r${g.revision} → 登机口 ${g.gate}`)
    out.push(`  登机绝对时刻：${g.boardingUtc}（巴黎本地 ${g.boardingParis}）`)
    if (g.supersedes) {
      out.push(`  被取代：r${g.supersedes.revision} 登机口 ${g.supersedes.gate} / ${g.supersedes.boardingUtc}（巴黎 ${g.supersedes.boardingParis}）`)
    }
    out.push(`  说明：${g.explanation}`)
  }

  if (coverageSnapshots.length) {
    out.push('')
    out.push('【接触/断连分诊时间线】')
    for (const snap of coverageSnapshots) {
      out.push(`  ◆ ${snap.atRfc ?? formatUtcRfc3339(snap.at)}  ${snap.label}`)
      for (const c of snap.coverage) {
        out.push(`      ${c.label}：${c.verdict}；手机=${c.phone.fallback ? '兜底在持' : '无'}${c.phone.fired ? '(已震)' : ''}；腕表=${c.watches.map(w => `${w.watch}槽${w.slot}[${w.status}${w.fired ? ',已震动' : w.armed ? ',已安排' : ''}${w.ambiguousLocal ? ',本地重复歧义' : ''}]`).join(' ') || '无匹配槽'}`)
      }
    }
  }

  out.push('')
  out.push('【各端提醒了什么】（同一逻辑提醒跨端只计一次“已到达”，各端震动分别列出）')
  for (const row of q.reminderRows) {
    const when = row.fireAtRfc ?? (row.localProjections[0]?.local) ?? row.localLabel ?? '无绝对锚点（旧机本地标签待证据裁决）'
    const stale = row.superseded ? `（旧修订 r${row.revision}，已被 r${row.currentRevision} 取代）` : ''
    out.push(`● ${row.label}${stale}`)
    out.push(`  身份键 ${row.key}｜计划时刻 ${when}${row.logicalArrived ? '｜逻辑提醒：已到达（去重后 1 次）' : '｜逻辑提醒：尚未到点/未确认到达'}`)
    const e = row.ends
    out.push(`  - 手机兜底：${phoneStateText(e.phone)}`)
    for (const w of ['W1', 'W2']) {
      const we = e[w]
      if (!we) continue
      if (we.fired && we.firing) {
        const r = we.firing.resolution
        const inst = r.resolved ? formatUtcRfc3339(r.resolved) : '时间歧义未裁决'
        out.push(`  - ${w}（${we.mode}）：✅ 真正震动 槽${we.slot ?? we.firing.slot} boot=${we.firing.boot} tick=${we.firing.tick ?? '—'} ${evidenceInstantText(we.firing)} → 归因 ${we.firing.key}；裁决时刻 ${inst}（${r.confidence}${r.ambiguous ? '；候选 ' + r.candidates.map(c => formatUtcRfc3339(c.at)).join('/') : ''}）`)
      } else if (we.scheduled) {
        const slotNo = we.evidence?.slot ?? we.slot ?? '?'
        const note = we.slotStatus
          ? `槽${slotNo}：${SLOT_STATUS_TEXT[we.slotStatus] ?? we.slotStatus}`
          : '该槽随后已被新修订覆盖，此为历史安排证据'
        out.push(`  - ${w}（${we.mode}）：🗒️ 设备报告已安排 ${note}，尚无震动回报`)
      } else {
        out.push(`  - ${w}（${we.mode}）：— 台账中无匹配槽位证据`)
      }
    }
    if (row.arrivalEnds.length) {
      out.push(`  到达证据链：${row.arrivalEnds.map(a => `${a.end}@${a.at ? formatUtcRfc3339(a.at) : '?'}`).join('；')}`)
    }
  }

  out.push('')
  out.push('【设备回报三分类】')
  out.push(`  1) 真正震动（fired 证据）：${q.evidence.vibrated.length} 条`)
  for (const f of q.evidence.vibrated) {
    out.push(`     - ${f.watch} 槽${f.slot} ${evidenceInstantText(f)} boot=${f.boot} tick=${f.tick ?? '—'} → ${f.key ?? '未归因'}（${f.resolution.confidence}）`)
  }
  out.push(`  2) 设备报告已经安排（armed/read 证据）：${q.evidence.scheduled.length} 条`)
  for (const s of q.evidence.scheduled) {
    out.push(`     - ${s.watch} 槽${s.slot} op=${s.op} ${s.local ?? (s.at ? formatUtcRfc3339(typeof s.at === 'number' ? s.at : Date.parse(s.at)) : '')} r${s.revision ?? '?'} → ${s.key ?? '未归因'}`)
  }
  out.push(`  3) 尚未确认写入（无 armed/fired 佐证的写入尝试）：${q.evidence.unconfirmedWrites.length} 条`)
  for (const a of q.evidence.unconfirmedWrites) {
    out.push(`     - ${a.id} → ${a.watch} 槽${a.slot} ${a.key} 状态=${a.status}（${a.lastNote}）；${recoveryText(a)}`)
  }

  if (cabin && (cabin.presentations ?? []).length) {
    out.push('')
    out.push('【客舱信息盒】')
    for (const p of cabin.presentations ?? []) {
      out.push(`  - ${formatUtcRfc3339(p.at)} 起在接触时段送进机内：${p.notice} r${p.revision} → 登机口 ${p.gate}`)
    }
  }

  out.push('')
  out.push('【断连覆盖分诊（查询时刻）】')
  for (const c of q.coverage) {
    out.push(`  - ${c.label} @ ${c.fireAtRfc ?? '?'}：裁决=${c.verdict}；手机兜底=${c.phone.fallback ? '在' : '无'}${c.phone.fired ? '(已震动)' : ''}；腕表=${c.watches.map(w => `${w.watch}槽${w.slot}[${w.status}${w.fired ? ',已震动' : w.armed ? ',已安排' : ''}${w.ambiguousLocal ? ',本地时间重复歧义' : ''}]`).join(' ') || '无槽位'}`)
  }

  if (q.passengerAcks.length) {
    out.push('')
    out.push('【旅客确认/调整（不被旧版本重置）】')
    for (const a of q.passengerAcks) {
      out.push(`  - ${a.type} ${a.notice ?? ''} r${a.revision ?? ''} ${a.leadMinutes ? `提前量=${a.leadMinutes}min(seq${a.seq ?? ''})` : ''}${a.text ? `：${a.text}` : ''}`)
    }
  }
  if (q.staleRejections.length) {
    out.push('')
    out.push('【被拒绝的迟来旧版本】')
    for (const s of q.staleRejections) {
      out.push(`  - ${s.notice} r${s.incomingRevision}（来源 ${s.source}）到达时当前为 r${s.currentRevision}：${s.reason}`)
    }
  }
  out.push('════════════════════════════════════════════════════════')
  return out.join('\n')
}

function phoneStateText(phone) {
  if (phone.state === 'fired') return `✅ 已在 ${phone.firedAt ? formatUtcRfc3339(phone.firedAt) : '?'} 震动（手机兜底）`
  if (phone.state === 'superseded') return '⏹ 旧计划已被新修订取代（兜底记录保留）'
  return '🟢 兜底计划在持（不因同步命令撤销）'
}
