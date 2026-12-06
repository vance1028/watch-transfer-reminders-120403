#!/usr/bin/env node
// 资料分析：读取一份 data/inputs.json 同格式台架资料，走完整台账推理
// （UART 分片重组、三分类、DST 歧义裁决、覆盖分诊、旅客查询）。
//
// 用法：node scripts/analyze.mjs [inputs.json] [--at RFC3339] [--json]

import { readFile } from 'node:fs/promises'
import { PhoneLedger } from '../src/ledger.mjs'
import { buildPassengerQuery, renderQueryText } from '../src/sim/query.mjs'
import { decodeHexFragments } from '../src/transport/uart.mjs'
import { parseInstant } from '../src/time.mjs'

const args = process.argv.slice(2)
const json = args.includes('--json')
const atIndex = args.indexOf('--at')
const at = atIndex !== -1 ? args[atIndex + 1] : '2026-10-25T00:33:00Z'
const path = args.find(a => !a.startsWith('--') && !/^\d{4}-\d{2}-\d{2}T/.test(a) && a !== at) ?? new URL('../data/inputs.json', import.meta.url).pathname

const inputs = JSON.parse(await readFile(path, 'utf8'))

// 1) 重组 uart 分片捕获
const uartFrames = []
for (const hexList of [inputs.uart ?? []]) {
  if (hexList.length) {
    const decoded = decodeHexFragments(hexList)
    uartFrames.push({ json: decoded.json, length: decoded.payload.length })
  }
}

// 2) 建台账：按投递时间顺序应用修订，再灌入预留槽与回报
const ledger = new PhoneLedger({ now: () => parseInstant(at) })
for (const d of inputs.devices ?? []) ledger.device(d.id, d)
const noticeAt = rec => {
  if (Number(rec.revision) === 4) {
    const phoneDelivery = (inputs.delivery ?? []).find(d => d.notice === rec.notice && Number(d.revision) === 4 && d.to === 'phone')
    return phoneDelivery ? parseInstant(phoneDelivery.at) : parseInstant(at)
  }
  return parseInstant('2026-10-24T23:50:00Z')
}
for (const n of inputs.notices ?? []) ledger.applyNotice(n, { at: noticeAt(n), source: 'fixture' })

// 注册 med-1：台架资料只给旧机本地标签（重复小时有歧义），
// 不擅自锚定绝对时刻；带证据的锚定在可运行场景中由旅客设置完成。
for (const r of inputs.reserved ?? []) {
  if (r.id === 'med-1') {
    ledger.registerPersonal({
      key: `personal:${r.id}`, kind: 'personal', id: r.id, label: r.source ?? r.id,
      local: r.local, zone: ledger.devices.get(r.watch)?.zone ?? 'UTC', replaceable: false,
      fireAt: null,
    })
  }
}

for (const r of inputs.reserved ?? []) {
  const dev = ledger.device(r.watch)
  const noticeRec = (inputs.notices ?? []).find(n => n.notice === r.id && Number(n.revision) === Number(r.revision))
  const key = noticeRec ? `${r.id}#r${r.revision}#lead${noticeRec.leadMinutes}#adj0` : `personal:${r.id}`
  dev.slots.set(r.slot, {
    slot: r.slot, key, notice: noticeRec ? r.id : null, revision: r.revision ?? null,
    kind: noticeRec ? 'deadline' : 'personal', local: r.local ?? null, at: r.at ?? null,
    replaceable: r.replaceable ?? true, protected: r.replaceable === false,
    status: 'reserved', boot: r.boot ?? null, updatedAt: parseInstant(at), source: 'reserved-fixture',
  })
  if (r.boot) dev.boot = r.boot
}

for (const reply of inputs.replies ?? []) {
  ledger.ingestDeviceReport(reply, { transport: reply.__transport ?? 'fixture', receivedAt: parseInstant(at) })
}
// uart 捕获与 replies[1] 同帧；再喂一次应被指纹去重
const uartIngest = uartFrames.map(f => ledger.ingestDeviceReport(f.json, { transport: 'uart', receivedAt: parseInstant(at) }))

const query = buildPassengerQuery(ledger, { at: parseInstant(at) })

if (json) {
  process.stdout.write(JSON.stringify({ path, uartFrames, query, duplicateUartIngest: uartIngest.map(x => x.duplicate), ledger: ledger.snapshot() }, null, 2) + '\n')
} else {
  console.log(`\n资料分析：${path}`)
  console.log(`UART 分片重组：${uartFrames.length} 帧，载荷长度=${uartFrames[0]?.length}，JSON=${JSON.stringify(uartFrames[0]?.json)}`)
  console.log(`UART 重复喂入去重：${uartIngest.map(x => x.duplicate).join(',')}`)
  console.log('')
  console.log(renderQueryText(query))
}
