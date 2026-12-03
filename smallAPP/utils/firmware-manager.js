const registry = require('../firmware/index.js')

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function normalizeBase64(value) {
  if (typeof value === 'string') return value.replace(/\s/g, '')
  if (value && typeof value.base64 === 'string') return value.base64.replace(/\s/g, '')
  if (value && typeof value.data === 'string') return value.data.replace(/\s/g, '')
  return ''
}

function binarySize(base64) {
  const padding = (base64.match(/=+$/) || [''])[0].length
  return Math.floor(base64.length * 3 / 4) - padding
}

function formatSize(bytes) {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`
}

function decodeBase64(base64) {
  if (typeof wx !== 'undefined' && typeof wx.base64ToArrayBuffer === 'function') {
    return new Uint8Array(wx.base64ToArrayBuffer(base64))
  }

  const clean = base64.replace(/=+$/, '')
  const bytes = []
  let buffer = 0
  let bits = 0

  for (let index = 0; index < clean.length; index += 1) {
    const value = BASE64_CHARS.indexOf(clean[index])
    if (value < 0) continue
    buffer = (buffer << 6) | value
    bits += 6
    if (bits >= 8) {
      bits -= 8
      bytes.push((buffer >> bits) & 0xff)
    }
  }

  return Uint8Array.from(bytes)
}

class FirmwareManager {
  constructor(source) {
    this.registry = source || registry
  }

  list() {
    return Object.keys(this.registry.loaders || {}).map((version) => {
      const bytes = binarySize(this.getBase64(version))
      return {
        version,
        bytes,
        size: formatSize(bytes),
        note: (this.registry.notes && this.registry.notes[version]) || '本地固件',
      }
    })
  }

  getBase64(version) {
    const loader = this.registry.loaders && this.registry.loaders[version]
    if (!loader) throw new Error(`未找到固件 ${version}`)
    const content = typeof loader === 'function' ? loader() : loader
    const base64 = normalizeBase64(content)
    if (!base64) throw new Error(`固件 ${version} 内容为空`)
    return base64
  }

  get(version) {
    const base64 = this.getBase64(version)
    return {
      version,
      base64,
      data: decodeBase64(base64),
      size: binarySize(base64),
    }
  }
}

module.exports = new FirmwareManager()
module.exports.FirmwareManager = FirmwareManager
