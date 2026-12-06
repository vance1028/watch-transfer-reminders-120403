// 旧版蓝牙串口（UART 桥）帧协议：
//   [2 字节大端长度 L（不含这 2 个长度头）][L 字节 UTF-8 JSON]
// 桥接层会把任意长度的片段透传，因此接收端必须能在字节流上重组。

export const UART_HEADER_BYTES = 2
export const MAX_FRAME_PAYLOAD = 1024 * 1024 // 防御性上限 1 MiB

export class FrameParseError extends Error {}

/** 编码一帧：返回完整 Buffer（头 + 载荷）。 */
export function encodeUartFrame(value) {
  const payload = Buffer.from(JSON.stringify(value), 'utf8')
  if (payload.length > MAX_FRAME_PAYLOAD) throw new FrameParseError('帧载荷过大')
  const header = Buffer.allocUnsafe(UART_HEADER_BYTES)
  header.writeUInt16BE(payload.length, 0)
  return Buffer.concat([header, payload])
}

/** 只编码 JSON 字符串为帧。 */
export function encodeUartJsonText(jsonText) {
  const payload = Buffer.from(jsonText, 'utf8')
  const header = Buffer.allocUnsafe(UART_HEADER_BYTES)
  header.writeUInt16BE(payload.length, 0)
  return Buffer.concat([header, payload])
}

/**
 * 流式重组器。用法：
 *   const framer = createUartFramer()
 *   framer.push(chunk) // 可能一次来半帧、一帧、或多帧粘包
 *   for (const frame of framer.drain()) { ... }
 * 也可传入 onFrame 回调：createUartFramer({ onFrame })。
 */
export function createUartFramer({ onFrame = null } = {}) {
  let buffer = Buffer.alloc(0)
  const frames = []

  function emit(frame) {
    const jsonText = frame.payload.toString('utf8')
    let json
    try {
      json = JSON.parse(jsonText)
    } catch (err) {
      throw new FrameParseError(`UART 载荷不是合法 JSON: ${err.message}`)
    }
    const decoded = { json, jsonText, payload: frame.payload, frame: frame.frame }
    frames.push(decoded)
    if (onFrame) onFrame(decoded)
  }

  function push(chunk) {
    if (!chunk || (Buffer.isBuffer(chunk) ? chunk.length === 0 : chunk.length === 0)) return
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
    for (;;) {
      if (buffer.length < UART_HEADER_BYTES) break
      const length = buffer.readUInt16BE(0)
      if (length === 0) throw new FrameParseError('UART 帧长度为 0')
      if (length > MAX_FRAME_PAYLOAD) throw new FrameParseError(`UART 帧长度超限: ${length}`)
      const total = UART_HEADER_BYTES + length
      if (buffer.length < total) break // 等后续片段
      const frame = buffer.subarray(0, total)
      const payload = frame.subarray(UART_HEADER_BYTES, total)
      emit({ frame: Buffer.from(frame), payload: Buffer.from(payload) })
      buffer = buffer.subarray(total)
    }
  }

  return {
    push,
    /** 取出并清空已完整重组的帧。 */
    drain() {
      const out = frames.splice(0, frames.length)
      return out
    },
    get pendingBytes() {
      return buffer.length
    },
  }
}

/** 把完整帧按给定切片大小切成任意片段（模拟桥接分片）。 */
export function fragmentBuffer(frame, chunkSizes) {
  const sizes = Array.isArray(chunkSizes) ? chunkSizes : null
  const chunks = []
  let offset = 0
  let i = 0
  while (offset < frame.length) {
    const size = sizes ? sizes[i % sizes.length] : Math.min(32, frame.length - offset)
    chunks.push(Buffer.from(frame.subarray(offset, offset + size)))
    offset += size
    i += 1
  }
  return chunks
}

/** 把片段数组转成 data/inputs.json 里 uart 那样的十六进制字符串数组。 */
export function fragmentsToHex(chunks) {
  return chunks.map(c => c.toString('hex'))
}

/** 把 inputs.uart 那样的十六进制片段拼接并解码成帧对象。 */
export function decodeHexFragments(hexFragments) {
  const full = Buffer.concat(hexFragments.map(h => Buffer.from(h, 'hex')))
  const framer = createUartFramer()
  framer.push(full)
  const frames = framer.drain()
  if (frames.length !== 1) throw new FrameParseError(`期望 1 帧，实际重组出 ${frames.length}`)
  return frames[0]
}
