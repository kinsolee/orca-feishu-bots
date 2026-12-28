// Zero-dependency wire-compatible protobuf codec for Feishu long-connection `pbbp2.Frame`.

export const FRAME_METHOD_CONTROL = 0
export const FRAME_METHOD_DATA = 1

export interface FrameHeader {
  key: string
  value: string
}

export interface Pbbp2Frame {
  seqId: bigint
  logId: bigint
  service: number
  method: number
  headers: FrameHeader[]
  payloadEncoding: string
  payloadType: string
  payload?: Uint8Array
  logIdNew: string
}

export const MAX_FRAGMENT_SUM = 64
export const MAX_FRAGMENT_PARTIALS = 128
export const MAX_FRAGMENT_MESSAGE_BYTES = 4 * 1024 * 1024 // 4 MiB

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function getFrameHeader(frame: Pbbp2Frame, key: string): string {
  const found = frame.headers.find((h) => h.key === key)
  return found ? found.value : ''
}

function varintSize(value: bigint): number {
  let v = BigInt.asUintN(64, value)
  let size = 1
  while (v >= 0x80n) {
    v >>= 7n
    size++
  }
  return size
}

function uintVarintSize(value: number): number {
  let v = value >>> 0
  let size = 1
  while (v >= 0x80) {
    v >>>= 7
    size++
  }
  return size
}

function writeVarint(buf: Uint8Array, offset: number, value: bigint): number {
  let v = BigInt.asUintN(64, value)
  while (v >= 0x80n) {
    buf[offset++] = Number((v & 0x7fn) | 0x80n)
    v >>= 7n
  }
  buf[offset++] = Number(v)
  return offset
}

function writeUintVarint(buf: Uint8Array, offset: number, value: number): number {
  let v = value >>> 0
  while (v >= 0x80) {
    buf[offset++] = (v & 0x7f) | 0x80
    v >>>= 7
  }
  buf[offset++] = v
  return offset
}

function writeBytesField(buf: Uint8Array, offset: number, tag: number, data: Uint8Array): number {
  buf[offset++] = tag
  offset = writeUintVarint(buf, offset, data.length)
  buf.set(data, offset)
  return offset + data.length
}

export function marshalPbbp2Frame(frame: Pbbp2Frame): Uint8Array<ArrayBuffer> {
  const serviceBig = BigInt(frame.service)
  const methodBig = BigInt(frame.method)

  const encodedHeaders: Array<{ keyBytes: Uint8Array; valBytes: Uint8Array; bodyLen: number }> = []
  let total =
    1 + varintSize(frame.seqId) +
    1 + varintSize(frame.logId) +
    1 + varintSize(serviceBig) +
    1 + varintSize(methodBig)

  for (let i = 0; i < frame.headers.length; i++) {
    const h = frame.headers[i]
    const keyBytes = encoder.encode(h.key)
    const valBytes = encoder.encode(h.value)
    const bodyLen = 1 + uintVarintSize(keyBytes.length) + keyBytes.length + 1 + uintVarintSize(valBytes.length) + valBytes.length
    encodedHeaders.push({ keyBytes, valBytes, bodyLen })
    total += 1 + uintVarintSize(bodyLen) + bodyLen
  }

  const payloadEncodingBytes = encoder.encode(frame.payloadEncoding)
  const payloadTypeBytes = encoder.encode(frame.payloadType)
  const logIdNewBytes = encoder.encode(frame.logIdNew)

  total += 1 + uintVarintSize(payloadEncodingBytes.length) + payloadEncodingBytes.length
  total += 1 + uintVarintSize(payloadTypeBytes.length) + payloadTypeBytes.length
  if (frame.payload !== undefined) {
    total += 1 + uintVarintSize(frame.payload.length) + frame.payload.length
  }
  total += 1 + uintVarintSize(logIdNewBytes.length) + logIdNewBytes.length

  const out = new Uint8Array(total)
  let offset = 0

  out[offset++] = 1 << 3
  offset = writeVarint(out, offset, frame.seqId)
  out[offset++] = 2 << 3
  offset = writeVarint(out, offset, frame.logId)
  out[offset++] = 3 << 3
  offset = writeVarint(out, offset, serviceBig)
  out[offset++] = 4 << 3
  offset = writeVarint(out, offset, methodBig)

  for (let i = 0; i < encodedHeaders.length; i++) {
    const { keyBytes, valBytes, bodyLen } = encodedHeaders[i]
    out[offset++] = (5 << 3) | 2
    offset = writeUintVarint(out, offset, bodyLen)
    offset = writeBytesField(out, offset, (1 << 3) | 2, keyBytes)
    offset = writeBytesField(out, offset, (2 << 3) | 2, valBytes)
  }

  offset = writeBytesField(out, offset, (6 << 3) | 2, payloadEncodingBytes)
  offset = writeBytesField(out, offset, (7 << 3) | 2, payloadTypeBytes)
  if (frame.payload !== undefined) {
    offset = writeBytesField(out, offset, (8 << 3) | 2, frame.payload)
  }
  writeBytesField(out, offset, (9 << 3) | 2, logIdNewBytes)

  return out
}

function readVarint(buf: Uint8Array, offset: number): { value: bigint; nextOffset: number } | null {
  let result = 0n
  let shift = 0n
  for (let i = 0; i < 10 && offset + i < buf.length; i++) {
    const byte = buf[offset + i]
    result |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: offset + i + 1 }
    }
    shift += 7n
  }
  return null
}

function walkFields(
  buf: Uint8Array,
  visitor: (fieldNum: number, varintVal: bigint, bytesVal: Uint8Array | null) => void
): boolean {
  let offset = 0
  while (offset < buf.length) {
    const keyRes = readVarint(buf, offset)
    if (!keyRes) return false
    offset = keyRes.nextOffset
    const fieldNum = Number(keyRes.value >> 3n)
    const wireType = Number(keyRes.value & 7n)
    if (wireType === 0) {
      const valRes = readVarint(buf, offset)
      if (!valRes) return false
      offset = valRes.nextOffset
      visitor(fieldNum, valRes.value, null)
    } else if (wireType === 2) {
      const lenRes = readVarint(buf, offset)
      if (!lenRes) return false
      const len = Number(lenRes.value)
      offset = lenRes.nextOffset
      if (len < 0 || offset + len > buf.length) return false
      visitor(fieldNum, 0n, buf.subarray(offset, offset + len))
      offset += len
    } else if (wireType === 1) {
      if (offset + 8 > buf.length) return false
      offset += 8
    } else if (wireType === 5) {
      if (offset + 4 > buf.length) return false
      offset += 4
    } else {
      return false
    }
  }
  return true
}

export function unmarshalPbbp2Frame(buf: Uint8Array): Pbbp2Frame | null {
  const frame: Pbbp2Frame = {
    seqId: 0n,
    logId: 0n,
    service: 0,
    method: 0,
    headers: [],
    payloadEncoding: '',
    payloadType: '',
    payload: undefined,
    logIdNew: ''
  }

  const ok = walkFields(buf, (fieldNum, varintVal, bytesVal) => {
    switch (fieldNum) {
      case 1:
        frame.seqId = varintVal
        break
      case 2:
        frame.logId = varintVal
        break
      case 3:
        frame.service = Number(BigInt.asIntN(32, varintVal))
        break
      case 4:
        frame.method = Number(BigInt.asIntN(32, varintVal))
        break
      case 5: {
        if (!bytesVal) break
        const header: FrameHeader = { key: '', value: '' }
        walkFields(bytesVal, (hNum, _v, hBytes) => {
          if (!hBytes) return
          if (hNum === 1) header.key = decoder.decode(hBytes)
          else if (hNum === 2) header.value = decoder.decode(hBytes)
        })
        frame.headers.push(header)
        break
      }
      case 6:
        if (bytesVal) frame.payloadEncoding = decoder.decode(bytesVal)
        break
      case 7:
        if (bytesVal) frame.payloadType = decoder.decode(bytesVal)
        break
      case 8:
        if (bytesVal) frame.payload = new Uint8Array(bytesVal)
        break
      case 9:
        if (bytesVal) frame.logIdNew = decoder.decode(bytesVal)
        break
    }
  })

  return ok ? frame : null
}

/** Reassembles multi-part Feishu WebSocket data frames (`sum` / `seq` headers) with strict memory bounds. */
export class FrameFragmentAssembler {
  private readonly partials = new Map<string, { parts: (Uint8Array | null)[]; totalBytes: number; updatedAt: number }>()
  private readonly ttlMs: number

  constructor(ttlMs = 10_000) {
    this.ttlMs = ttlMs
  }

  get partialCount(): number {
    return this.partials.size
  }

  push(messageId: string, sum: number, seq: number, chunk: Uint8Array, now: number): Uint8Array | null {
    if (!Number.isInteger(sum) || !Number.isInteger(seq) || sum <= 0) return null
    if (sum === 1) {
      if (seq !== 0 || chunk.length > MAX_FRAGMENT_MESSAGE_BYTES) return null
      return chunk
    }
    if (sum > MAX_FRAGMENT_SUM || seq < 0 || seq >= sum) return null
    if (chunk.length > MAX_FRAGMENT_MESSAGE_BYTES) return null

    this.sweep(now, messageId)

    let entry = this.partials.get(messageId)
    if (!entry || entry.parts.length !== sum) {
      if (!entry) {
        while (this.partials.size >= MAX_FRAGMENT_PARTIALS) {
          const oldestKey = this.partials.keys().next().value
          if (oldestKey === undefined) break
          this.partials.delete(oldestKey)
        }
      }
      entry = { parts: new Array<Uint8Array | null>(sum).fill(null), totalBytes: 0, updatedAt: now }
      this.partials.set(messageId, entry)
    }

    const prevLen = entry.parts[seq]?.length ?? 0
    const nextTotalBytes = entry.totalBytes - prevLen + chunk.length
    if (nextTotalBytes > MAX_FRAGMENT_MESSAGE_BYTES) {
      this.partials.delete(messageId)
      return null
    }

    entry.updatedAt = now
    entry.totalBytes = nextTotalBytes
    entry.parts[seq] = chunk
    this.partials.delete(messageId)
    this.partials.set(messageId, entry)

    if (entry.parts.some((p) => p === null)) return null

    const combined = new Uint8Array(entry.totalBytes)
    let offset = 0
    for (const part of entry.parts) {
      if (!part) return null
      combined.set(part, offset)
      offset += part.length
    }
    this.partials.delete(messageId)
    return combined
  }

  sweep(now: number, keepId?: string): void {
    for (const [id, entry] of this.partials.entries()) {
      if (id !== keepId && now - entry.updatedAt > this.ttlMs) {
        this.partials.delete(id)
      }
    }
  }
}
