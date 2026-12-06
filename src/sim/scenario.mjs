// 脚本化端到端合成场景（与 data/inputs.json 的台架记录同构）。
//
// 时间线（UTC，2026-10-25，巴黎回拨日）：
//   00:14–00:18  C1 手机↔W1(旧机 w7)：时钟同步、READ、补送 w7 armed(r3/02:17,tick23)
//   00:15        转机服务把 G82 r4(K2, boarding 00:46Z) 投递到客舱信息盒并在窗口内呈现
//   00:19        旅客重启 W1：w7→w8，槽位保留
//   00:20–00:25  C2 手机↔W2(新机 n6)：v2 带确认链路；00:22 手机收到 r4
//   00:22        覆盖分诊：r4 仅剩 4 分钟，W1 仍是旧 r3 槽 → 手机兜底立即承担
//   00:23        旅客确认 r4；W1 重连①：同步到 w8 证据、READ；r4 SET 只发半帧断链
//   00:24        W1 重连②：对账发现槽1仍旧标签，完整重发 r4→local 02:26，armed
//   00:26        真正推进时间：手机兜底 / W1(w8 tick7) / W2 同时震动 r4 提醒
//   00:28        迟来 r3 旧版本重放 → 修订守卫拒绝
//   00:32        med-1 自用闹钟在 W1 槽0 与手机兜底震动（tick13）
//   00:33        末次接触：经分片 UART 承载 inputs.uart 的 w8 fired 捕获；W2 补送 fired
//   01:35        DST 回拨巡检：逐分钟穿过重复的 02:26/02:32，已 spent 槽不重复震动

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { PhoneLedger } from '../ledger.mjs'
import {
  PhoneAgent,
  CabinBox,
  TransferService,
} from '../agents/phone.mjs'
import { LegacyWatch, AbsoluteWatch } from '../agents/watches.mjs'
import { SimWorld } from './world.mjs'
import { buildPassengerQuery, renderQueryText } from './query.mjs'
import { buildDeadlinePlan, buildPersonalPlan } from '../domain.mjs'
import { encodeUartFrame, fragmentBuffer } from '../transport/uart.mjs'
import {
  FrameChannel,
  V2Router,
  MemoryLink,
  listenTcp,
  connectTcp,
  waitFor,
  delay,
} from '../transport/channel.mjs'
import { formatUtcRfc3339 } from '../time.mjs'

const here = dirname(fileURLToPath(import.meta.url))
export const DEFAULT_INPUTS_PATH = join(here, '..', '..', 'data', 'inputs.json')

export async function loadInputs(path = DEFAULT_INPUTS_PATH) {
  return JSON.parse(await readFile(path, 'utf8'))
}

const T = {
  c1Start: '2026-10-25T00:14:00Z',
  cabinDelivery: '2026-10-25T00:15:00Z',
  reboot: '2026-10-25T00:19:00Z',
  c2Start: '2026-10-25T00:20:00Z',
  phoneRev4: '2026-10-25T00:22:00Z',
  confirm: '2026-10-25T00:23:00Z',
  w1Half: '2026-10-25T00:23:00Z',
  w1Recover: '2026-10-25T00:24:00Z',
  c2End: '2026-10-25T00:25:00Z',
  staleReplay: '2026-10-25T00:28:00Z',
  queryAt: '2026-10-25T00:33:00Z',
  warpEnd: '2026-10-25T01:35:00Z',
}
const E = iso => Date.parse(iso)

// ---------- 接触工厂（内存确定性链路 / 真实 loopback TCP） ----------

async function openLegacyContact({ transport, watch, phone }) {
  if (transport === 'memory') {
    const [linkPhone, linkWatch] = MemoryLink.pair()
    const phoneCh = new FrameChannel(linkPhone, {
      onFrame: json => phone.ingestLegacyFrame(json),
    })
    const watchCh = new FrameChannel(linkWatch, {
      onFrame: json => watch.handleWire(json, { reply: obj => watchCh.sendJson(obj) }),
    })
    return {
      kind: 'legacy',
      phoneSendJson: obj => phoneCh.sendJson(obj),
      phoneSendBytes: buf => phoneCh.sendBytes(buf),
      watchSendJson: obj => watchCh.sendJson(obj),
      watchSendBytes: buf => watchCh.sendBytes(buf),
      async close() {
        phoneCh.close()
        watchCh.close()
      },
    }
  }

  const holder = {}
  const listener = await listenTcp(link => {
    const watchCh = new FrameChannel(link, {
      onFrame: json => watch.handleWire(json, { reply: obj => watchCh.sendJson(obj) }),
    })
    holder.watchChannel = watchCh
  })
  const clientLink = await connectTcp(listener.port)
  const phoneCh = new FrameChannel(clientLink, {
    onFrame: json => phone.ingestLegacyFrame(json),
  })
  await delay(15)
  return {
    kind: 'legacy',
    phoneSendJson: obj => phoneCh.sendJson(obj),
    phoneSendBytes: buf => phoneCh.sendBytes(buf),
    watchSendJson: obj => holder.watchChannel?.sendJson(obj),
    watchSendBytes: buf => holder.watchChannel?.sendBytes(buf),
    async close() {
      phoneCh.close()
      await listener.close()
    },
  }
}

async function openV2Contact({ transport, watch, phone }) {
  if (transport === 'memory') {
    const [linkPhone, linkWatch] = MemoryLink.pair()
    const phoneCh = new FrameChannel(linkPhone)
    const phoneRouter = new V2Router(phoneCh, {
      from: 'PHONE',
      onMessage: env => phone.ingestV2Message(env),
    })
    const watchCh = new FrameChannel(linkWatch)
    const watchRouter = new V2Router(watchCh, {
      from: watch.id,
      onCommand: env => {
        const payload = watch.handleV2Command(env.payload)
        watchRouter.sendReceipt(env.mid, payload)
      },
    })
    return {
      kind: 'v2',
      phoneRouter,
      watchRouter,
      async close() {
        phoneRouter.close()
        watchRouter.close()
      },
    }
  }

  const holder = {}
  const listener = await listenTcp(link => {
    const watchCh = new FrameChannel(link)
    const watchRouter = new V2Router(watchCh, {
      from: watch.id,
      onCommand: env => {
        const payload = watch.handleV2Command(env.payload)
        watchRouter.sendReceipt(env.mid, payload)
      },
    })
    holder.watchRouter = watchRouter
  })
  const clientLink = await connectTcp(listener.port)
  const phoneCh = new FrameChannel(clientLink)
  const phoneRouter = new V2Router(phoneCh, {
    from: 'PHONE',
    onMessage: env => phone.ingestV2Message(env),
  })
  await delay(15)
  return {
    kind: 'v2',
    phoneRouter,
    watchRouter: { sendReport: p => holder.watchRouter?.sendReport(p) },
    async close() {
      phoneRouter.close()
      await listener.close()
    },
  }
}

// ---------- 主场景 ----------

export async function runScenario(options = {}) {
  const transport = options.transport ?? 'tcp'
  const inputs = options.inputs ?? (await loadInputs(options.inputPath))
  const steps = []
  const say = (text, data = {}) => {
    const entry = { at: world.clock.now, rfc: world.clock.rfc(), text, ...data }
    steps.push(entry)
    world.log('scenario-step', text, data)
    return entry
  }

  const world = new SimWorld(T.c1Start)
  const ledger = new PhoneLedger({ now: () => world.clock.now })
  const phone = new PhoneAgent({ ledger, world })
  phone.id = 'PHONE'
  world.add(phone)

  const rev3 = inputs.notices.find(n => Number(n.revision) === 3)
  const rev4 = inputs.notices.find(n => Number(n.revision) === 4)
  const w1Profile = inputs.devices.find(d => d.id === 'W1')
  const w2Profile = inputs.devices.find(d => d.id === 'W2')

  // 设备进程
  const w1 = new LegacyWatch({
    id: 'W1',
    zone: w1Profile.zone,
    capacity: w1Profile.slots,
    bootId: 'w7',
    bootEpoch: E('2026-10-24T23:51:00Z'), // 使 00:14 同步时 tick=23，与台架记录一致
    world,
    initialSlots: [
      { local: inputs.reserved[0].local, armedAt: E('2026-10-24T23:40:00Z') }, // med-1 槽0
      { local: inputs.reserved[1].local, armedAt: E('2026-10-24T23:42:00Z') }, // G82 r3 槽1
    ],
  })
  world.add(w1)

  const w2 = new AbsoluteWatch({
    id: 'W2',
    zone: w2Profile.zone,
    capacity: w2Profile.slots,
    bootId: 'n6',
    bootEpoch: E('2026-10-25T00:00:00Z'),
    world,
    initialSlots: [
      { at: E('2026-10-25T03:00:00Z'), atText: '2026-10-25T03:00:00Z', reminder: 'G77', revision: 1 },
      { at: E('2026-10-25T05:10:00Z'), atText: '2026-10-25T05:10:00Z', reminder: 'PERSONAL-ALARM', revision: 0 },
    ],
  })
  world.add(w2)

  const cabin = new CabinBox({
    id: 'CABIN',
    world,
    windows: [{ start: T.c1Start, end: T.cabinDelivery }], // 00:14–00:15 的接触/呈现时段
  })
  world.add(cabin)
  const transfer = new TransferService({ id: 'TRANSFER', world })
  world.add(transfer)

  // 手机台账初始状态：出发前只知道 r3；med-1 是旅客不可替换的自用闹钟。
  ledger.device('W1', w1Profile)
  ledger.device('W2', w2Profile)
  ledger.applyNotice(rev3, { at: E('2026-10-24T23:50:00Z'), source: 'pre-trip-provisioning' })
  ledger.registerPersonal(
    buildPersonalPlan({
      id: 'med-1',
      local: inputs.reserved[0].local,
      zone: w1Profile.zone,
      at: '2026-10-25T00:32:00Z', // 旅客按首个 02:32（回拨前 +02）设定
      label: 'med-1 旅客自用服药闹钟',
      replaceable: false,
    }),
  )
  ledger.devices.get('W1').slots.set(0, {
    slot: 0, key: 'personal:med-1', kind: 'personal', notice: null, revision: null,
    local: inputs.reserved[0].local, replaceable: false, protected: true, status: 'reserved', boot: null,
    updatedAt: E('2026-10-24T23:50:00Z'), source: 'reserved-fixture',
  })
  ledger.devices.get('W1').slots.set(1, {
    slot: 1, key: buildDeadlinePlan(rev3).key, kind: 'deadline', notice: 'G82', revision: 3,
    local: inputs.reserved[1].local, replaceable: true, protected: false, status: 'reserved', boot: 'w7',
    updatedAt: E('2026-10-24T23:50:00Z'), source: 'reserved-fixture',
  })
  ledger.devices.get('W1').boot = 'w7'
  ledger.devices.get('W2').slots.set(0, {
    slot: 0, key: 'G77#r1#lead20#adj0', kind: 'deadline', notice: 'G77', revision: 1,
    local: null, at: '2026-10-25T03:00:00Z', status: 'armed', boot: 'n6',
  })
  ledger.devices.get('W2').slots.set(1, {
    slot: 1, key: 'personal:other-alarm', kind: 'personal', notice: null, revision: null,
    local: null, at: '2026-10-25T05:10:00Z', status: 'armed', boot: 'n6',
  })
  ledger.devices.get('W2').boot = 'n6'
  phone.syncFallback()

  // 转机服务按台架 delivery 记录投递 r4（客舱 00:15 / 手机 00:22），并安排迟来旧版本。
  transfer.publish(
    rev4,
    inputs.delivery.map(d => ({ at: d.at, to: d.to === 'cabin' ? 'CABIN' : 'PHONE' })),
  )
  transfer.publishStaleReplay(rev3, T.staleReplay, 'PHONE')

  const coverageSnapshots = []
  const wait = (pred, label, ms = transport === 'tcp' ? 4000 : 800) =>
    waitFor(pred, { timeoutMs: ms, intervalMs: 8, label })

  // ---------- C1：手机 ↔ W1（旧机 UART） ----------
  world.jumpTo(T.c1Start)
  say('① 短时接触 C1（00:14–00:18Z 窗口）：手机经分片串口协议连到旧腕表 W1（boot w7，2 本地槽）', {
    contact: inputs.contact[0], transport,
  })
  const c1 = await openLegacyContact({ transport, watch: w1, phone })
  c1.phoneSendJson({ op: 'SYNC', at: world.clock.rfc() })
  await wait(() => ledger.bootEvidence.get('W1')?.get('w7')?.epoch === E('2026-10-24T23:51:00Z'), 'W1 w7 时钟同步证据')
  // 台架 replies[0]：w7 对槽1 r3/02:17 的 armed（tick23）作为历史回报补送。
  c1.watchSendJson(inputs.replies[0])
  await wait(
    () => ledger.scheduledEvidence.some(e => e.watch === 'W1' && e.boot === 'w7' && e.op === 'armed' && e.local === '2026-10-25T02:17'),
    'w7 armed(r3) 回报入账',
  )
  c1.phoneSendJson({ op: 'READ' })
  await wait(
    () => [...(ledger.devices.get('W1')?.slots.values() ?? [])].filter(s => s.status === 'read').length >= 2,
    'W1 READ 两个槽',
  )
  say('C1：时钟同步钉住 w7 开机点（00:14 − tick23 = 23:51Z）；READ 确认槽0=med-1 02:32（旅客设置、不可替换）、槽1=G82 r3 02:17；历史 armed 回报分类为“设备报告已安排”')
  await c1.close()

  // ---------- 00:15 客舱收到 r4 并在接触时段呈现 ----------
  world.pumpMinute(T.cabinDelivery)
  say('② 00:15Z：转机服务的 G82 r4（K2；boarding 2026-10-25T02:46+02:00 = 00:46Z）送达客舱信息盒，盒在接触时段内把新登机口送进机内', {
    cabinPresentations: cabin.presentations,
  })

  // ---------- 00:19 重启 W1 ----------
  world.jumpTo(T.reboot)
  w1.reboot(E(T.reboot), 'w8')
  say('③ 旅客重启 W1：boot w7 → w8，16 位 tick 清零；两个本地槽内容保留，开机后只能凭槽号+短计数报告震动')

  // ---------- C2：手机 ↔ W2（新机 v2 带确认） ----------
  world.jumpTo(T.c2Start)
  const c2 = await openV2Contact({ transport, watch: w2, phone })
  c2.phoneRouter.sendCommand({ cmd: 'clock-sync', at: world.clock.rfc() })
  await wait(() => ledger.bootEvidence.get('W2')?.get('n6') != null, 'W2 时钟同步')
  say('④ 短时接触 C2（00:20–00:25Z 窗口）：手机经 v2 带确认协议连到新机 W2（boot n6，4 绝对槽，已占槽0/1）')

  // ---------- 00:22 手机收到 r4，计划重算 + 断连分诊 ----------
  await world.advanceTo(T.phoneRev4)
  const planR4 = phone.ledger.currentPlans().find(p => p.key === 'G82#r4#lead20#adj0')
  if (!planR4) throw new Error('r4 计划未生成')
  coverageSnapshots.push({
    at: E(T.phoneRev4),
    atRfc: T.phoneRev4,
    label: 'r4 刚到达手机（距提醒 4 分钟）：W1 仍是 r3 旧本地槽、W2 尚未写入',
    coverage: ledger.coverageAt(E(T.phoneRev4)),
  })
  say('⑤ 00:22Z 手机收到 G82 r4：修订守卫通过（r4>r3），截止提醒按 T-20 重算为 00:26Z（巴黎 02:26 重复小时的第一次 / 迪拜 04:26）；手机兜底立即持有', {
    planKey: planR4.key, fireAtRfc: formatUtcRfc3339(planR4.fireAt),
  })

  // 旅客确认（不可被随后迟来的 r3 重置）
  world.jumpTo(T.confirm)
  phone.ledger.passengerConfirm({ notice: 'G82', revision: 4, at: E(T.confirm), text: '已确认登机口改为 K2，按提前 20 分钟提醒' })
  say('⑥ 00:23Z 旅客确认 G82 r4（确认消息独立留存）')

  // ---------- W2 写入 r4 槽2（与台架 replies[2] 完全同构） ----------
  const w2Write = phone.planWatchWrite('W2', planR4)
  if (!w2Write.ok || w2Write.allocation.slot !== 2) {
    throw new Error(`W2 槽位分配不符合预期: ${JSON.stringify(w2Write.allocation)}`)
  }
  ledger.markAttempt(w2Write.attempt.id, 'sent', 'v2 SET 已发送，等待传输 ack 与设备 armed 回执')
  await c2.phoneRouter.sendCommand(w2Write.wire, { awaitAck: true })
  await wait(
    () => ledger.scheduledEvidence.some(e => e.watch === 'W2' && e.slot === 2 && e.revision === 4),
    'W2 槽2 armed r4',
  )
  say('⑦ W2 分配到槽2（槽0/1 已占用）：v2 SET 携带绝对时点 00:26Z/航段/修订；设备回执 armed（与台架 replies[2] 同值）→ 分类“设备报告已安排”，手机兜底仍保留')

  // ---------- W1 重连①：同步 + READ + 半帧写入 ----------
  world.jumpTo(T.w1Half)
  const c1b = await openLegacyContact({ transport, watch: w1, phone })
  c1b.phoneSendJson({ op: 'SYNC', at: world.clock.rfc() })
  await wait(() => ledger.bootEvidence.get('W1')?.get('w8')?.epoch === E(T.reboot), 'W1 w8 重启后同步证据')
  c1b.phoneSendJson({ op: 'READ' })
  await wait(
    () => [...(ledger.devices.get('W1')?.slots.values() ?? [])].some(s => s.slot === 1 && s.local === '2026-10-25T02:17' && s.status === 'read'),
    'W1 槽1 仍是 r3 标签',
  )
  const w1Write1 = phone.planWatchWrite('W1', planR4)
  if (!w1Write1.ok || w1Write1.allocation.slot !== 1) {
    throw new Error(`W1 应为槽1复用，实际 ${JSON.stringify(w1Write1.allocation)}`)
  }
  const halfFrame = encodeUartFrame(w1Write1.wire)
  ledger.markAttempt(w1Write1.attempt.id, 'sent', 'SET 帧开始分片发送')
  c1b.phoneSendBytes(halfFrame.subarray(0, 11)) // 仅长度头 + 部分 JSON
  if (transport === 'tcp') await delay(30)
  ledger.markAttempt(w1Write1.attempt.id, 'unconfirmed-half', '帧中段链路中断，腕表未收到完整 SET（写入只成功了一半）')
  await c1b.close()
  say('⑧ W1 重连接触①：post-reboot 同步得到 boot=w8 tick=4 → 开机点 00:19Z；READ 证实槽1仍是旧标签 02:17(r3)。手机尝试把 r4 的 02:26 写入槽1，UART 帧只发出 11 字节链路即断 → 该次写入停留在“尚未确认写入”')

  // ---------- W1 重连②：对账 + 完整重发 + armed ----------
  world.jumpTo(T.w1Recover)
  const c1c = await openLegacyContact({ transport, watch: w1, phone })
  c1c.phoneSendJson({ op: 'SYNC', at: world.clock.rfc() })
  c1c.phoneSendJson({ op: 'READ' })
  await wait(
    () => phone.reconciliationNeeded('W1').some(n => n.plan.key === planR4.key),
    '对账发现 W1 缺 r4',
  )
  const w1Write2 = phone.planWatchWrite('W1', planR4)
  if (!w1Write2.ok || w1Write2.allocation.slot !== 1) throw new Error('W1 恢复写入应复用槽1')
  ledger.markAttempt(w1Write2.attempt.id, 'sent', '重连后幂等重发完整 SET（槽1覆盖旧 r3 标签）')
  const fullFrame = encodeUartFrame(w1Write2.wire)
  const chunks = fragmentBuffer(fullFrame, [24, 1000])
  for (const chunk of chunks) {
    c1c.phoneSendBytes(chunk)
    if (transport === 'tcp') await delay(12)
  }
  await wait(
    () => ledger.writeAttempts.find(a => a.id === w1Write2.attempt.id)?.status === 'armed',
    'W1 恢复写入 armed',
  )
  coverageSnapshots.push({
    at: E(T.w1Recover),
    atRfc: T.w1Recover,
    label: 'W1 重连②完成：槽1 已保存 r4 本地标签 02:26（w8）；W2 槽2 已保存绝对时点',
    coverage: ledger.coverageAt(E(T.w1Recover)),
  })
  say('⑨ W1 重连接触②：对账确认 r4 缺失后完整重发 SET（命令本身也分两片传输），W1 回 armed tick=5 local=02:26 → 写入确认；槽0 med-1 受保护未动')
  await c1c.close()

  // ---------- 关闭 C2 ----------
  world.jumpTo(T.c2End)
  await c2.close()
  say('⑩ C2 接触按窗口结束（00:25Z）：W2 自主按绝对时点运行，不依赖手机连接')

  // ---------- 真正推进合成时间 00:25 → 00:33 ----------
  const firingsAtStart = world.minuteFirings.length
  await world.advanceTo(T.queryAt)
  const deviceFiringsInWindow = world.minuteFirings
    .slice(firingsAtStart)
    .filter(f => f.report && f.report.op === 'fired')
  say('⑪ 合成时间逐分钟推进到 00:33Z：00:26 手机兜底/W1(w8 tick7,local02:26)/W2(绝对00:26) 同时震动 G82 r4；00:28 迟来 r3 被守卫拒绝；00:32 med-1 在 W1 槽0(tick13,local02:32) 与手机兜底震动', {
    deviceFirings: deviceFiringsInWindow.map(f => ({ agent: f.agent, report: f.report, atRfc: formatUtcRfc3339(f.at) })),
    staleRejections: ledger.staleRejections.length,
  })

  // ---------- 末次 W1 接触：台架 UART 分片捕获送达 + 队列补送 ----------
  const c3 = await openLegacyContact({ transport, watch: w1, phone })
  // 直接承载 data/inputs.json 中 uart 的两段 hex（拼起来正是 replies[1] 的完整长度帧）。
  c3.watchSendBytes(Buffer.from(inputs.uart[0], 'hex'))
  if (transport === 'tcp') await delay(12)
  c3.watchSendBytes(Buffer.from(inputs.uart[1], 'hex'))
  await wait(
    () => ledger.vibrations.some(f => f.watch === 'W1' && f.boot === 'w8' && f.local === '2026-10-25T02:26'),
    'UART 分片捕获的 W1 fired 入账',
  )
  const w1Queued = w1.drainQueue()
  for (const report of w1Queued) c3.watchSendJson(report)
  if (transport === 'tcp') await delay(30)
  await wait(() => ledger.vibrations.some(f => f.watch === 'W1' && f.slot === 0), 'W1 med-1 fired 入账')
  await c3.close()
  say('⑫ 末次接触：桥接把 inputs.uart 的两段分片（2 字节长度头 + 84 字节 JSON，切点在第 7 字节）重组为 w8 槽1 fired 回报并入账；W1 队列补送的同帧被指纹去重，med-1 fired 同时入账')

  // ---------- 末次 W2 接触：补送 fired（v2 report + ack） ----------
  const c4 = await openV2Contact({ transport, watch: w2, phone })
  const w2Queued = w2.drainQueue()
  for (const report of w2Queued) c4.watchRouter.sendReport(report)
  if (transport === 'tcp') await delay(30)
  await wait(
    () => ledger.vibrations.some(f => f.watch === 'W2' && f.slot === 2 && f.key === planR4.key),
    'W2 r4 fired 入账',
  )
  await c4.close()
  say('⑬ W2 末次接触经 v2 report 补送槽2 fired（fired=true，绝对 at=00:26Z）；手机据此把 W2 震动并入同一逻辑提醒到达链（去重，不重复计到达）')

  // ---------- 旅客查询快照 @00:33 ----------
  const query = buildPassengerQuery(ledger, { at: E(T.queryAt), fallback: phone.fallback, inputs })
  coverageSnapshots.push({
    at: E(T.queryAt),
    atRfc: T.queryAt,
    label: '查询时刻 00:33：r4 与 med-1 均已在多端震动；登机口答案 K2，登机 00:46Z 尚未开始',
    coverage: ledger.coverageAt(E(T.queryAt)),
  })

  // ---------- DST 回拨巡检：逐分钟穿过重复小时 ----------
  const warpFiringsBefore = world.minuteFirings.length
  const arrivalsBeforeWarp = ledger.arrivals.size
  await world.advanceTo(T.warpEnd)
  const warpDeviceFirings = world.minuteFirings
    .slice(warpFiringsBefore)
    .filter(f => f.report && f.report.op === 'fired')
  const dstGuard = {
    advancedFrom: T.queryAt,
    advancedTo: T.warpEnd,
    crossedRepeatedHour: true,
    newWatchFiringsDuringWarp: warpDeviceFirings.map(f => ({ agent: f.agent, slot: f.report.slot, local: f.report.local ?? f.report.at })),
    arrivalsBeforeWarp,
    arrivalsAfterWarp: ledger.arrivals.size,
    noDuplicateArrival: ledger.arrivals.size === arrivalsBeforeWarp,
  }
  say('⑭ DST 回拨巡检：时钟逐分钟走过 01:00Z 回拨后的第二个 02:26/02:32；已一次性触发的槽位不再震动，逻辑到达数不变（重复小时不产生重复提醒）')

  const report = {
    ok: true,
    transport,
    inputsPath: options.inputPath ?? DEFAULT_INPUTS_PATH,
    queryAt: T.queryAt,
    steps,
    worldLogs: world.logs.map(e => ({ at: e.at, rfc: e.rfc, kind: e.kind, message: e.message })),
    query,
    coverageSnapshots,
    cabin: { presentations: cabin.presentations, known: [...cabin.known.values()] },
    dstGuard,
    ledger: ledger.snapshot(),
    assertions: buildAssertions({ ledger, query, dstGuard, w1, w2 }),
  }
  return { report, queryText: renderQueryText(query, { cabin, coverageSnapshots }), world, ledger, phone, w1, w2, cabin }
}

function buildAssertions({ ledger, query, dstGuard }) {
  const w1r4Fire = ledger.vibrations.find(f => f.watch === 'W1' && f.key === 'G82#r4#lead20#adj0' && f.boot === 'w8')
  const w2r4Fire = ledger.vibrations.find(f => f.watch === 'W2' && f.key === 'G82#r4#lead20#adj0')
  const medFire = ledger.vibrations.find(f => f.watch === 'W1' && f.key === 'personal:med-1')
  const arrivalR4 = ledger.arrivals.get('G82#r4#lead20#adj0')
  return {
    gateIsK2: query.gateDecision?.gate === 'K2' && query.gateDecision?.revision === 4,
    w1CanonicalFiring: Boolean(w1r4Fire && w1r4Fire.resolution.resolved === E('2026-10-25T00:26:00Z')),
    w1FiringTick7: w1r4Fire?.tick === 7 && w1r4Fire.local === '2026-10-25T02:26',
    w2ArmedAndFired:
      ledger.scheduledEvidence.some(e => e.watch === 'W2' && e.slot === 2 && e.revision === 4) && Boolean(w2r4Fire),
    medAttributedToPersonal: Boolean(medFire && medFire.key === 'personal:med-1' && medFire.tick === 13),
    r4LogicalArrivalOnce: Boolean(arrivalR4) && arrivalR4.ends.length === 3, // phone + W1 + W2
    r4ArrivalEnds: arrivalR4?.ends.map(e => e.end) ?? [],
    staleRev3Rejected: ledger.staleRejections.some(s => s.incomingRevision === 3 && s.currentRevision === 4),
    passengerAckSurvives: ledger.passengerAcks.some(a => a.type === 'confirmation' && a.revision === 4),
    halfWriteVisibleWithRecovery: query.evidence.unconfirmedWrites.some(
      a => a.watch === 'W1' && a.status === 'unconfirmed-half' && a.recovery?.recoveredByAttempt,
    ),
    fallbackNeverRemoved: phoneFallbackHasR4(ledger),
    dstNoDuplicate: dstGuard.noDuplicateArrival && dstGuard.newWatchFiringsDuringWarp.length === 0,
    bucketCounts: {
      vibrated: ledger.vibrations.length,
      scheduled: ledger.scheduledEvidence.length,
      unconfirmed: query.evidence.unconfirmedWrites.length,
    },
  }
}

function phoneFallbackHasR4(ledger) {
  // 兜底状态保存在 PhoneAgent；断言通过 phoneVibrations 与当前计划间接验证，
  // 这里保留 ledger 侧可观测的到达记录。
  return ledger.phoneVibrations.some(p => p.key === 'G82#r4#lead20#adj0')
}

export { renderQueryText }
