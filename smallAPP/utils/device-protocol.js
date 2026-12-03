const TYPE_SPECS = {
  uint8: { size: 1, get: (view, offset) => view.getUint8(offset), set: (view, offset, value) => view.setUint8(offset, value) },
  int8: { size: 1, get: (view, offset) => view.getInt8(offset), set: (view, offset, value) => view.setInt8(offset, value) },
  uint16le: { size: 2, littleEndian: true, get: (view, offset) => view.getUint16(offset, true), set: (view, offset, value) => view.setUint16(offset, value, true) },
  uint16be: { size: 2, get: (view, offset) => view.getUint16(offset, false), set: (view, offset, value) => view.setUint16(offset, value, false) },
  int16le: { size: 2, littleEndian: true, get: (view, offset) => view.getInt16(offset, true), set: (view, offset, value) => view.setInt16(offset, value, true) },
  int16be: { size: 2, get: (view, offset) => view.getInt16(offset, false), set: (view, offset, value) => view.setInt16(offset, value, false) },
  uint32le: { size: 4, littleEndian: true, get: (view, offset) => view.getUint32(offset, true), set: (view, offset, value) => view.setUint32(offset, value, true) },
  uint32be: { size: 4, get: (view, offset) => view.getUint32(offset, false), set: (view, offset, value) => view.setUint32(offset, value, false) },
  int32le: { size: 4, littleEndian: true, get: (view, offset) => view.getInt32(offset, true), set: (view, offset, value) => view.setInt32(offset, value, true) },
  int32be: { size: 4, get: (view, offset) => view.getInt32(offset, false), set: (view, offset, value) => view.setInt32(offset, value, false) },
  float32le: { size: 4, littleEndian: true, get: (view, offset) => view.getFloat32(offset, true), set: (view, offset, value) => view.setFloat32(offset, value, true) },
  float32be: { size: 4, get: (view, offset) => view.getFloat32(offset, false), set: (view, offset, value) => view.setFloat32(offset, value, false) },
  float64le: { size: 8, littleEndian: true, get: (view, offset) => view.getFloat64(offset, true), set: (view, offset, value) => view.setFloat64(offset, value, true) },
  float64be: { size: 8, get: (view, offset) => view.getFloat64(offset, false), set: (view, offset, value) => view.setFloat64(offset, value, false) },
}

function toBytes(value) {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (Array.isArray(value)) return Uint8Array.from(value)
  return null
}

function bytesToHex(bytes) {
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

function numberToBytes(value, byteLength, endian) {
  const buffer = new ArrayBuffer(byteLength)
  const view = new DataView(buffer)
  const littleEndian = endian !== 'big'
  if (byteLength === 1) view.setUint8(0, value)
  else if (byteLength === 2) view.setUint16(0, value, littleEndian)
  else if (byteLength === 4) view.setUint32(0, value, littleEndian)
  else throw new Error(`不支持 ${byteLength} 字节整数`)
  return Array.from(new Uint8Array(buffer))
}

function bytesToNumber(bytes, endian) {
  if (Array.isArray(bytes)) bytes = Uint8Array.from(bytes)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const littleEndian = endian !== 'big'
  if (bytes.length === 1) return view.getUint8(0)
  if (bytes.length === 2) return view.getUint16(0, littleEndian)
  if (bytes.length === 4) return view.getUint32(0, littleEndian)
  throw new Error(`不支持 ${bytes.length} 字节整数`)
}

function crc16Modbus(bytes) {
  let crc = 0xffff
  for (let index = 0; index < bytes.length; index += 1) {
    crc ^= bytes[index]
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1
    }
  }
  return crc & 0xffff
}

class DeviceProtocol {
  constructor(config) {
    const protocol = (config && config.protocol) || config || {}
    this.config = Object.assign({
      header: [],
      footer: [],
      fixedLength: 0,
      crc: 'none',
      crcEndian: 'little',
      crcIncludeHeader: false,
      sequenceBytes: 0,
      sequenceEndian: 'little',
      payloadOffset: 0,
      fields: [],
      commands: {},
    }, protocol)

    this.sequence = 0
    this._rx = []
  }

  buildCommand(name, params, options) {
    const definition = this.config.commands[name]
    if (!definition) throw new Error(`未配置命令 ${name}`)

    if (definition.raw !== undefined) {
      const raw = String(typeof definition.raw === 'function' ? definition.raw(params || {}) : definition.raw)
      const bytes = []
      for (let index = 0; index < raw.length; index += 1) {
        const code = raw.charCodeAt(index)
        if (code > 0xff) throw new Error(`原始命令仅支持 ASCII：${name}`)
        bytes.push(code)
      }
      return new Uint8Array(bytes).buffer
    }

    const body = []
    if (definition.code !== undefined) {
      body.push(...numberToBytes(definition.code, definition.codeBytes || 1, definition.codeEndian))
    }

    if (this.config.sequenceBytes) {
      body.push(...numberToBytes(
        this.sequence,
        this.config.sequenceBytes,
        this.config.sequenceEndian,
      ))
    }

    body.push(...this.encodeFields(definition.fields || [], params || {}))

    let crcData = body
    if (this.config.crcIncludeHeader) {
      crcData = (this.config.header || []).concat(body)
    }
    if (this.config.crc === 'crc16-modbus') {
      body.push(...numberToBytes(crc16Modbus(crcData), 2, this.config.crcEndian))
    }

    this.sequence = (this.sequence + 1) % (options && options.sequenceReset ? options.sequenceReset : 0x10000)

    return new Uint8Array((this.config.header || []).concat(body, this.config.footer || [])).buffer
  }

  feed(value) {
    const bytes = toBytes(value)
    if (!bytes) throw new Error('数据必须是 ArrayBuffer、Uint8Array 或数字数组')
    this._rx.push(...bytes)

    const frames = []
    const header = this.config.header || []
    const footer = this.config.footer || []

    if (!header.length) {
      if (this._rx.length) frames.push(this._createFrame(this._rx.splice(0, this._rx.length)))
      return frames
    }

    while (this._rx.length >= header.length) {
      const start = this._indexOf(this._rx, header)
      if (start < 0) {
        const keep = header.length - 1
        this._rx.splice(0, Math.max(0, this._rx.length - keep))
        break
      }
      if (start > 0) this._rx.splice(0, start)

      if (footer.length) {
        const end = this._indexOf(this._rx, footer, header.length)
        if (end < 0) break
        frames.push(this._createFrame(this._rx.splice(0, end + footer.length)))
      } else if (this.config.fixedLength > 0) {
        const total = header.length + this.config.fixedLength
        if (this._rx.length < total) break
        frames.push(this._createFrame(this._rx.splice(0, total)))
      } else {
        frames.push(this._createFrame(this._rx.splice(0, this._rx.length)))
      }
    }

    return frames
  }

  decodeTelemetry(frame) {
    if (!this.config.fields.length) return null
    const payload = frame && frame.payload ? Uint8Array.from(frame.payload) : toBytes(frame)
    if (!payload) return null

    const fields = this.decodeFields(payload, this.config.fields)
    return Object.keys(fields).length ? fields : null
  }

  decodeFields(bytes, fields) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const result = {}

    fields.forEach((field) => {
      const spec = TYPE_SPECS[field.type]
      if (!spec) throw new Error(`不支持的数据类型 ${field.type}`)
      if (field.offset + spec.size > bytes.length) return

      let raw = spec.get(view, field.offset)
      let value = raw * (field.scale || 1) + (field.offsetValue || 0)
      if (field.digits !== undefined) value = Number(value.toFixed(field.digits))
      if (field.map && field.map[value] !== undefined) value = field.map[value]
      if (typeof field.parser === 'function') value = field.parser(raw, bytes, view)
      result[field.key] = value
    })

    return result
  }

  encodeFields(fields, params) {
    const result = []

    fields.forEach((field) => {
      if (typeof field.encoder === 'function') {
        result.push(...toBytes(field.encoder(params[field.key], params)))
        return
      }

      const spec = TYPE_SPECS[field.type]
      if (!spec) throw new Error(`不支持的数据类型 ${field.type}`)
      let value = Number(params[field.key])
      if (Number.isNaN(value)) value = Number(field.default)
      if (Number.isNaN(value)) throw new Error(`缺少参数 ${field.key}`)
      value = (value - (field.offsetValue || 0)) / (field.scale || 1)

      const bytes = new Uint8Array(spec.size)
      spec.set(new DataView(bytes.buffer), 0, value)
      result.push(...bytes)
    })

    return result
  }

  reset() {
    this._rx = []
    this.sequence = 0
  }

  _createFrame(frameBytes) {
    const header = this.config.header || []
    const footer = this.config.footer || []
    const payloadEnd = footer.length ? frameBytes.length - footer.length : frameBytes.length
    let payload = frameBytes.slice(header.length, payloadEnd)

    if (this.config.crc === 'crc16-modbus') payload = payload.slice(0, payload.length - 2)
    if (this.config.sequenceBytes) payload = payload.slice(this.config.sequenceBytes)
    if (this.config.payloadOffset) payload = payload.slice(this.config.payloadOffset)

    return {
      raw: Array.from(frameBytes),
      hex: bytesToHex(frameBytes),
      payload: Array.from(payload),
      valid: this._verifyCrc(frameBytes),
      timestamp: Date.now(),
    }
  }

  _verifyCrc(frameBytes) {
    if (this.config.crc !== 'crc16-modbus') return true

    const header = this.config.header || []
    const footer = this.config.footer || []
    const crcOffset = frameBytes.length - footer.length - 2
    if (crcOffset < header.length) return false

    const payload = frameBytes.slice(header.length, crcOffset)
    const crcData = this.config.crcIncludeHeader ? frameBytes.slice(0, crcOffset) : payload
    const expected = bytesToNumber(frameBytes.slice(crcOffset, crcOffset + 2), this.config.crcEndian)
    return expected === crc16Modbus(crcData)
  }

  _indexOf(source, target, from) {
    for (let index = from || 0; index <= source.length - target.length; index += 1) {
      let matched = true
      for (let offset = 0; offset < target.length; offset += 1) {
        if (source[index + offset] !== target[offset]) {
          matched = false
          break
        }
      }
      if (matched) return index
    }
    return -1
  }
}

module.exports = DeviceProtocol
module.exports.TYPE_SPECS = TYPE_SPECS
module.exports.crc16Modbus = crc16Modbus
