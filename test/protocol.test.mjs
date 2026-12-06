import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  createUartFramer,
  decodeHexFragments,
  encodeUartFrame,
  fragmentBuffer,
} from '../src/transport/uart.mjs'
import { FrameChannel, MemoryLink, V2Router } from '../src/transport/channel.mjs'

const inputs = JSON.parse(await readFile(new URL('../data/inputs.json', import.meta.url), 'utf8'))

test('UART 帧：2 字节大端长度（不含头）+ JSON 往返', () => {
  const frame = encodeUartFrame({ op: 'SET', slot: 1, local: '2026-10-25T02:26' })
  assert.equal(frame.readUInt16BE(0), frame.length - 2)
  const framer = createUartFramer()
  framer.push(frame)
  const [decoded] = framer.drain()
  assert.deepEqual(decoded.json, { op: 'SET', slot: 1, local: '2026-10-25T02:26' })
})

test('UART 流式重组：逐字节、任意分片、粘包都能还原', () => {
  const payload = { watch: 'W1', boot: 'w8', slot: 1, op: 'fired', tick: 7, local: '2026-10-25T02:26' }
  const frame = encodeUartFrame(payload)

  // 逐字节喂入
  const f1 = createUartFramer()
  for (const byte of frame) f1.push(Buffer.from([byte]))
  assert.deepEqual(f1.drain().map(x => x.json), [payload])

  // 切成任意片段（含 1 字节与超长片段）
  const f2 = createUartFramer()
  for (const chunk of fragmentBuffer(frame, [1, 3, 100, 2])) f2.push(chunk)
  assert.deepEqual(f2.drain().map(x => x.json), [payload])

  // 两帧粘在一个 chunk
  const f3 = createUartFramer()
  f3.push(Buffer.concat([frame, encodeUartFrame({ op: 'READ' })]))
  assert.deepEqual(f3.drain().map(x => x.json), [payload, { op: 'READ' }])
})

test('资料 data/inputs.json 的 uart 两段 hex 是可重组的真实分片捕获', () => {
  const decoded = decodeHexFragments(inputs.uart)
  assert.equal(decoded.payload.length, 0x0054)
  assert.deepEqual(decoded.json, inputs.replies[1])
  // 第一段恰好包含长度头与 JSON 前 5 字节（切点在第 7 字节）
  const first = Buffer.from(inputs.uart[0], 'hex')
  assert.equal(first.length, 7)
  assert.equal(first.readUInt16BE(0), 84)
  assert.equal(first.subarray(2).toString('utf8'), '{"wat')
})

test('半截帧不产生完整消息，后续片段补齐后还原', () => {
  const frame = encodeUartFrame({ op: 'armed', slot: 2 })
  const framer = createUartFramer()
  framer.push(frame.subarray(0, 5)) // 只有长度头 + 3 字节载荷
  assert.equal(framer.drain().length, 0)
  assert.ok(framer.pendingBytes > 0)
  framer.push(frame.subarray(5))
  const [decoded] = framer.drain()
  assert.deepEqual(decoded.json, { op: 'armed', slot: 2 })
})

test('v2 带确认协议：命令自动回 ack，业务回执经 receipt 到达，pending 按 mid 匹配', async () => {
  const [linkPhone, linkWatch] = MemoryLink.pair()
  const phoneCh = new FrameChannel(linkPhone)
  const received = []
  const phoneRouter = new V2Router(phoneCh, {
    from: 'PHONE',
    onMessage: env => received.push(env),
  })
  const watchCh = new FrameChannel(linkWatch)
  let commandMid = null
  const watchRouter = new V2Router(watchCh, {
    from: 'W2',
    onCommand: env => {
      assert.equal(env.v, 2)
      assert.equal(env.type, 'command')
      commandMid = env.mid
      watchRouter.sendReceipt(env.mid, { op: 'armed', slot: 2, revision: 4, at: '2026-10-25T00:26:00Z' })
    },
  })

  const ack = await phoneRouter.sendCommand({ cmd: 'SET', slot: 2 }, { awaitAck: true })
  assert.equal(ack.type, 'ack')
  assert.equal(ack.ref, commandMid)
  assert.ok(commandMid)
  // 同步内存链路下 receipt 已在 await 期间入队
  assert.equal(received.length, 1)
  assert.equal(received[0].type, 'receipt')
  assert.equal(received[0].payload.op, 'armed')
  assert.equal(received[0].payload.revision, 4)

  // report 单向来件
  watchRouter.sendReport({ op: 'fired', fired: true, slot: 2 })
  assert.equal(received.length, 2)
  assert.equal(received[1].payload.fired, true)

  phoneRouter.close()
  watchRouter.close()
})

test('MemoryLink 关闭会通知对端', () => {
  const [a, b] = MemoryLink.pair()
  let closed = 0
  a.onClose = () => closed += 1
  b.onClose = () => closed += 1
  a.close()
  assert.equal(b.closed, true)
  assert.ok(closed >= 1)
})
