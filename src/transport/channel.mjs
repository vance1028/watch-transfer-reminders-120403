// 字节链路抽象 + 长度帧通道 + 新式 v2 带确认来件。
//
// 同一个长度分帧（UART 形态）上可以跑两种内容：
//   - 旧机裸 JSON（SET/READ/armed/fired），天然可被桥接分片；
//   - 新机 v2 信封 {v:2, mid, type:'command'|'ack'|'receipt'|'report', ...}，
//     命令有 mid，接收方必须回 ack；业务回执（armed/fired）在 receipt/report
//     的 payload 里，与传输层 ack 分开。
//
// 链路有两种实现：MemoryLink（确定性测试/仿真）与 SocketLink（真实 loopback TCP）。

import net from 'node:net'
import { createUartFramer, encodeUartFrame } from './uart.mjs'

export class MemoryLink {
  constructor() {
    this.peer = null
    this.onData = null
    this.onClose = null
    this.closed = false
  }
  static pair() {
    const a = new MemoryLink()
    const b = new MemoryLink()
    a.peer = b
    b.peer = a
    return [a, b]
  }
  send(chunk) {
    if (this.closed) throw new Error('链路已关闭')
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    const peer = this.peer
    if (peer && !peer.closed && typeof peer.onData === 'function') {
      // 同步投递：帧重组与协议处理在同一调用栈内完成，便于确定性脚本。
      peer.onData(data)
    }
  }
  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.onClose?.()
    } finally {
      const peer = this.peer
      if (peer && !peer.closed) {
        peer.closed = true
        peer.onClose?.()
      }
    }
  }
}

export class SocketLink {
  constructor(socket) {
    this.socket = socket
    this.onData = null
    this.onClose = null
    socket.on('data', chunk => this.onData?.(chunk))
    socket.on('close', () => this.onClose?.())
    socket.on('error', () => {
      // 对端重置等错误统一表现为关闭，由上层处理。
      this.onClose?.()
    })
  }
  send(chunk) {
    if (!this.socket.destroyed) this.socket.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  close() {
    this.socket.destroy()
  }
}

/** 在 127.0.0.1 上监听一个真实 TCP 端点（模拟腕表的蓝牙串口服务）。 */
export function listenTcp(handleLink) {
  return new Promise((resolve, reject) => {
    const sockets = new Set()
    const server = net.createServer(socket => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      const link = new SocketLink(socket)
      handleLink(link)
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        close: () =>
          new Promise(resolveClose => {
            for (const s of sockets) s.destroy()
            server.close(() => resolveClose())
          }),
      })
    })
  })
}

/** 拨号连接一个 TCP 端点（模拟手机在接触窗口内连向腕表）。 */
export function connectTcp(port, { timeoutMs = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1')
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`TCP 连接超时 port=${port}`))
    }, timeoutMs)
    socket.once('connect', () => {
      clearTimeout(timer)
      resolve(new SocketLink(socket))
    })
    socket.once('error', err => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

/** 帧通道：把字节流重组为 JSON 帧，并提供 sendJson/sendBytes。 */
export class FrameChannel {
  constructor(link, { onFrame = null, onClose = null } = {}) {
    this.link = link
    this._onFrame = onFrame
    this.onCloseHandler = onClose
    this.framer = createUartFramer({
      onFrame: decoded => {
        this._onFrame?.(decoded.json, decoded)
      },
    })
    link.onData = chunk => this.framer.push(chunk)
    link.onClose = () => this.onCloseHandler?.()
    this.closed = false
  }
  sendJson(value) {
    this.link.send(encodeUartFrame(value))
  }
  sendBytes(buffer) {
    this.link.send(buffer)
  }
  close() {
    this.closed = true
    this.link.close()
  }
}

let v2Seq = 0
export function newMid(prefix = 'm') {
  v2Seq += 1
  return `${prefix}${v2Seq}`
}

/**
 * v2 带确认协议端点。
 *
 * @param {FrameChannel} channel
 * @param {object} handlers { onCommand(env), onMessage(env) }
 *   - 收到 command 时自动回传输层 ack；业务处理结果由 onCommand 返回
 *     或调用 router.replyReceipt(env, payload)。
 *   - 收到 receipt/report 时交给 onMessage（手机据此入台账）。
 */
export class V2Router {
  constructor(channel, { onCommand = null, onMessage = null, from = 'peer' } = {}) {
    this.channel = channel
    this.onCommand = onCommand
    this.onMessage = onMessage
    this.from = from
    this.pendingAcks = new Map() // mid -> { resolve, reject, timer? }
    channel._onFrame = (json, decoded) => this._handle(json, decoded)
  }

  _handle(env) {
    if (!env || env.v !== 2) {
      // 理论上 v2 通道不应收到裸帧；交给可选的 legacy 回调。
      this.onMessage?.({ v: 1, payload: env })
      return
    }
    if (env.type === 'ack') {
      const pending = this.pendingAcks.get(env.ref)
      if (pending) {
        this.pendingAcks.delete(env.ref)
        pending.resolve(env)
      }
      return
    }
    if (env.type === 'command') {
      this.sendAck(env.mid, 'ok')
      Promise.resolve(this.onCommand?.(env)).catch(() => {
        /* 命令处理异常由回执状态体现 */
      })
      return
    }
    if (env.type === 'receipt' || env.type === 'report') {
      this.onMessage?.(env)
    }
  }

  sendEnvelope(type, payload, { mid = newMid(type), to = null } = {}) {
    const env = { v: 2, mid, type, from: this.from, to, payload }
    this.channel.sendJson(env)
    return env
  }

  sendCommand(payload, { to = null, awaitAck = false } = {}) {
    const mid = newMid('cmd')
    if (!awaitAck) {
      this.sendEnvelope('command', payload, { mid, to })
      return mid
    }
    // 先登记 pending 再发送：内存链路可能同步把 ack 投递回来。
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingAcks.has(mid)) {
          this.pendingAcks.delete(mid)
          reject(new Error(`v2 命令 ${mid} 等待 ack 超时`))
        }
      }, 3000)
      this.pendingAcks.set(mid, {
        resolve: ack => {
          clearTimeout(timer)
          resolve(ack)
        },
        reject: err => {
          clearTimeout(timer)
          reject(err)
        },
      })
      this.sendEnvelope('command', payload, { mid, to })
    })
  }

  sendReceipt(refMid, payload, { to = null } = {}) {
    return this.sendEnvelope('receipt', { ...payload, ref: refMid }, { mid: newMid('rcp'), to })
  }

  sendReport(payload, { to = null } = {}) {
    return this.sendEnvelope('report', payload, { mid: newMid('rep'), to })
  }

  sendAck(ref, status = 'ok', extra = {}) {
    this.channel.sendJson({ v: 2, mid: newMid('ack'), type: 'ack', ref, status, ...extra })
  }

  close() {
    for (const [, p] of this.pendingAcks) p.reject?.(new Error('v2 通道已关闭'))
    this.pendingAcks.clear()
    this.channel.close()
  }
}

/** 轮询等待条件成立（TCP 异步接触用），超时抛错。 */
export async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 10, label = 'condition' } = {}) {
  const start = Date.now()
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() - start > timeoutMs) throw new Error(`等待超时: ${label}`)
    await new Promise(r => setTimeout(r, intervalMs))
  }
}

export const delay = ms => new Promise(r => setTimeout(r, ms))
