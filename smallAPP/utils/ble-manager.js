const DEFAULT_CONFIG = {
  scan: {
    serviceUuids: [],
    namePrefix: '',
    duration: 15000,
    allowDuplicates: false,
    interval: 0,
  },
  ble: {
    serviceUuid: '',
    writeCharacteristicUuid: '',
    notifyCharacteristicUuid: '',
    mtu: 23,
    timeout: 10000,
    autoReconnect: false,
    reconnectDelay: 3000,
  },
}

function noop() {}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function normalizeUuid(uuid) {
  return String(uuid || '').replace(/-/g, '').toLowerCase()
}

function uuidMatches(left, right) {
  const first = normalizeUuid(left)
  const second = normalizeUuid(right)
  if (!first || !second) return false
  if (first === second) return true

  const short = first.length === 4 ? first : second.length === 4 ? second : ''
  const long = first.length === 32 ? first : second.length === 32 ? second : ''
  if (!short || !long) return false
  return long === `0000${short}00001000800000805f9b34fb`
}

function errorText(error) {
  return (error && (error.errMsg || error.message)) || '未知错误'
}

function cleanDeviceName(value) {
  if (typeof value !== 'string') return ''
  const name = value.trim()
  if (!name) return ''
  if (/^[0-9a-f]{12}$/i.test(name)) return ''
  if (/^[0-9a-f]{2}([-:][0-9a-f]{2}){5}$/i.test(name)) return ''
  if (/[\u0000-\u001f\u007f-\u009f\ufffd]/.test(name)) return ''
  if (!/^[\x20-\x7e\u4e00-\u9fa5]+$/.test(name)) return ''
  return name.length <= 24 ? name : ''
}

function deviceDisplayName(device) {
  const candidates = [device.localName, device.name]
  for (let index = 0; index < candidates.length; index += 1) {
    const name = cleanDeviceName(candidates[index])
    if (name) return name
  }
  return '未命名设备'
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

function hexToBytes(hex) {
  const normalized = String(hex || '').replace(/[\s:-]/g, '')
  if (!normalized || normalized.length % 2 !== 0 || !/^[\da-f]+$/i.test(normalized)) {
    throw new Error('无效的十六进制字符串')
  }
  const bytes = new Uint8Array(normalized.length / 2)
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(normalized.slice(i * 2, i * 2 + 2), 16)
  }
  return bytes
}

function invoke(api, options) {
  return new Promise((resolve, reject) => {
    if (typeof wx === 'undefined' || typeof wx[api] !== 'function') {
      reject(new Error(`当前环境不支持 wx.${api}`))
      return
    }
    wx[api](Object.assign({}, options, {
      success: resolve,
      fail: reject,
    }))
  })
}

class BleManager {
  constructor(options) {
    const config = Object.assign({}, DEFAULT_CONFIG, (options && options.config) || {})
    this.config = {
      scan: Object.assign({}, DEFAULT_CONFIG.scan, config.scan || {}),
      ble: Object.assign({}, DEFAULT_CONFIG.ble, config.ble || {}),
      protocol: config.protocol,
    }

    this.protocol = options && options.protocol ? options.protocol : null
    this.state = 'idle'
    this.available = false
    this.scanning = false
    this.notifying = false
    this.devices = []
    this.deviceId = ''
    this.serviceId = ''
    this.writeCharacteristicId = ''
    this.notifyCharacteristicId = ''
    this.services = []
    this.characteristics = []
    this.mtu = this.config.ble.mtu
    this.maxWriteLength = Math.max(1, this.mtu - 3)

    this._events = {}
    this._scanTimer = null
    this._writeQueue = Promise.resolve()
    this._manualDisconnect = false
    this._manualDisconnectDeviceId = ''
    this._manualDisconnectTimer = null
    this._lastDisconnectAt = 0
    this._deviceFoundHandler = null
    this._adapterStateHandler = null
    this._connectionStateHandler = null
    this._notifyHandler = null

    this._registerAdapterListener()
  }

  on(event, handler) {
    if (!this._events[event]) this._events[event] = []
    this._events[event].push(handler)
    return this
  }

  once(event, handler) {
    const wrapper = (payload) => {
      this.off(event, wrapper)
      handler(payload)
    }
    return this.on(event, wrapper)
  }

  off(event, handler) {
    const handlers = this._events[event]
    if (!handlers) return this
    this._events[event] = handler ? handlers.filter((item) => item !== handler) : []
    return this
  }

  emit(event, payload) {
    const handlers = (this._events[event] || []).slice()
    if (event === 'error') {
      handlers.forEach((handler) => handler(payload))
      return this
    }
    handlers.forEach((handler) => {
      try {
        handler(payload)
      } catch (error) {
        this.emit('error', { event, error })
      }
    })
    return this
  }

  async _retry(task, options) {
    const config = options || {}
    const attempts = config.attempts || 3
    const wait = config.wait || 300
    let lastError = null

    for (let index = 0; index < attempts; index += 1) {
      try {
        return await task()
      } catch (error) {
        lastError = error
        if (index < attempts - 1) await delay(wait)
      }
    }

    throw new Error(`${config.label || 'BLE 操作'}失败：${errorText(lastError)}`)
  }

  _clearManualDisconnect() {
    this._manualDisconnect = false
    this._manualDisconnectDeviceId = ''
    if (this._manualDisconnectTimer) {
      clearTimeout(this._manualDisconnectTimer)
      this._manualDisconnectTimer = null
    }
  }

  async init() {
    let adapterState = null
    try {
      adapterState = await invoke('getBluetoothAdapterState')
    } catch (error) {
      adapterState = null
    }

    if (!adapterState || !adapterState.available) {
      await invoke('openBluetoothAdapter')
    }

    this.available = true
    if (adapterState) this.adapterState = adapterState
    this.emit('ready', adapterState)
    return adapterState
  }

  async startScan(options) {
    await this.init()
    await this.stopScan()

    const sinceDisconnect = Date.now() - this._lastDisconnectAt
    if (this._lastDisconnectAt && sinceDisconnect >= 0 && sinceDisconnect < 2000) {
      await delay(500)
    }

    const scanConfig = Object.assign({}, this.config.scan, options || {})
    this.devices = []
    this._scanConfig = scanConfig

    this._deviceFoundHandler = (event) => {
      const found = event.devices || []
      found.forEach((device) => {
        const normalized = this._normalizeDevice(device)
        const nameFilter = scanConfig.nameContains || scanConfig.namePrefix
        if (nameFilter) {
          const target = String(nameFilter).toLowerCase()
          const name = normalized.name.toLowerCase()
          if (scanConfig.nameContains ? !name.includes(target) : !name.startsWith(target)) {
            return
          }
        }

        const index = this.devices.findIndex((item) => item.deviceId === normalized.deviceId)
        if (index >= 0) {
          this.devices[index] = Object.assign({}, this.devices[index], normalized)
          this.emit('deviceUpdated', this.devices[index])
        } else {
          this.devices.push(normalized)
          this.emit('deviceFound', normalized)
        }
      })
    }

    if (typeof wx !== 'undefined' && typeof wx.onBluetoothDeviceFound === 'function') {
      wx.onBluetoothDeviceFound(this._deviceFoundHandler)
    }

    const discoveryOptions = {
      services: scanConfig.serviceUuids || [],
      allowDuplicatesKey: scanConfig.allowDuplicates,
      interval: scanConfig.interval,
    }
    if (scanConfig.powerLevel) discoveryOptions.powerLevel = scanConfig.powerLevel

    await invoke('startBluetoothDevicesDiscovery', discoveryOptions)
    this.scanning = true
    this.emit('scanStart')

    if (scanConfig.duration > 0) {
      this._scanTimer = setTimeout(() => {
        this.stopScan().catch(noop)
      }, scanConfig.duration)
    }

    return this.devices
  }

  async stopScan() {
    if (this._scanTimer) {
      clearTimeout(this._scanTimer)
      this._scanTimer = null
    }

    if (!this.scanning) return

    this.scanning = false
    try {
      await invoke('stopBluetoothDevicesDiscovery')
    } catch (error) {
      this.emit('error', { event: 'stopScan', error })
    }

    if (this._deviceFoundHandler) {
      if (typeof wx !== 'undefined' && typeof wx.offBluetoothDeviceFound === 'function') {
        wx.offBluetoothDeviceFound(this._deviceFoundHandler)
      }
      this._deviceFoundHandler = null
    }

    this.emit('scanStop', this.devices.slice())
  }

  async connect(deviceId, options) {
    await this.init()
    await this.stopScan()

    if (!deviceId) throw new Error('缺少设备 deviceId')

    const config = Object.assign({}, this.config.ble, options || {})
    this._clearManualDisconnect()
    this._ensureConnectionListener()

    await invoke('closeBLEConnection', { deviceId }).catch(noop)
    await delay(120)

    this.deviceId = deviceId
    this.state = 'connecting'
    this.emit('connecting', { deviceId })
    this.emit('connectStep', { step: 'connect', message: '正在建立 BLE 连接…' })

    await this._retry(() => invoke('createBLEConnection', {
      deviceId,
      timeout: config.timeout,
    }), { attempts: 1, label: '建立连接' })

    await delay(350)

    if (config.mtu) {
      await this.setMtu(config.mtu).catch(noop)
    }

    this.emit('connectStep', { step: 'services', message: '正在发现设备服务…' })
    const serviceResult = await this._retry(() => invoke('getBLEDeviceServices', { deviceId }), {
      attempts: 3,
      wait: 350,
      label: '读取服务',
    })
    this.services = serviceResult.services || []
    if (!this.services.length) throw new Error('读取服务失败：设备未返回任何服务')

    this.emit('connectStep', { step: 'characteristics', message: '正在发现特征值…' })
    const target = await this._findCommunicatingCharacteristics(deviceId, this.services, config)
    this.serviceId = target.serviceId
    this.writeCharacteristicId = target.writeCharacteristicId
    this.notifyCharacteristicId = target.notifyCharacteristicId
    this.characteristics = target.characteristics

    this.emit('connectStep', { step: 'notify', message: '正在开启数据通知…' })
    await this._retry(() => this.enableNotify(true), {
      attempts: 2,
      wait: 200,
      label: '开启通知',
    })

    this.state = 'connected'
    this.emit('connected', {
      deviceId,
      serviceId: this.serviceId,
      writeCharacteristicId: this.writeCharacteristicId,
      notifyCharacteristicId: this.notifyCharacteristicId,
      mtu: this.mtu,
    })

    return {
      deviceId,
      serviceId: this.serviceId,
      writeCharacteristicId: this.writeCharacteristicId,
      notifyCharacteristicId: this.notifyCharacteristicId,
    }
  }

  async disconnect() {
    if (!this.deviceId) return

    this._clearManualDisconnect()
    const deviceId = this.deviceId
    const wasConnected = this.state === 'connected'
    this._manualDisconnect = true
    this._manualDisconnectDeviceId = deviceId

    if (wasConnected && this.notifyCharacteristicId) {
      await this.enableNotify(false).catch(noop)
    }

    await invoke('closeBLEConnection', { deviceId }).catch(noop)
    this._lastDisconnectAt = Date.now()

    this.state = 'disconnected'
    this.notifying = false
    this.writeCharacteristicId = ''
    this.notifyCharacteristicId = ''
    this.emit('disconnected', { deviceId, reason: 'manual' })

    this._manualDisconnectTimer = setTimeout(() => {
      this._clearManualDisconnect()
    }, 1500)
  }

  async reconnect() {
    if (!this.deviceId) throw new Error('没有可重连的设备')
    return this.connect(this.deviceId)
  }

  async setMtu(mtu) {
    if (!this.deviceId) throw new Error('请先连接设备')
    if (typeof wx === 'undefined' || typeof wx.setBLEMTU !== 'function') return null

    const result = await invoke('setBLEMTU', {
      deviceId: this.deviceId,
      mtu: Math.max(23, Math.min(512, Number(mtu) || 23)),
    })
    this.mtu = result.mtu || mtu
    this.maxWriteLength = Math.max(1, this.mtu - 3)
    return this.mtu
  }

  async enableNotify(enabled) {
    if (!this.deviceId || !this.serviceId || !this.notifyCharacteristicId) {
      throw new Error('通知特征值尚未就绪')
    }

    await invoke('notifyBLECharacteristicValueChange', {
      deviceId: this.deviceId,
      serviceId: this.serviceId,
      characteristicId: this.notifyCharacteristicId,
      state: enabled,
    })

    this.notifying = enabled
    if (enabled) this._ensureNotifyListener()
    this.emit('notifyStateChange', { enabled })
  }

  async write(value, options) {
    const bytes = toBytes(value)
    if (!bytes) throw new Error('写入数据必须是 ArrayBuffer、Uint8Array 或数字数组')
    if (!this.deviceId || !this.serviceId || !this.writeCharacteristicId) {
      throw new Error('写入特征值尚未就绪')
    }

    const writeOptions = options || {}
    const serviceId = writeOptions.serviceId || this.serviceId
    const characteristicId = writeOptions.characteristicId || this.writeCharacteristicId
    const chunkSize = Math.max(1, writeOptions.chunkSize || this.maxWriteLength)
    const interval = writeOptions.interval || 20
    const chunks = []

    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      chunks.push(bytes.slice(offset, offset + chunkSize))
    }

    const task = this._writeQueue.catch(noop).then(async () => {
      for (let index = 0; index < chunks.length; index += 1) {
        await invoke('writeBLECharacteristicValue', {
          deviceId: this.deviceId,
          serviceId,
          characteristicId,
          value: chunks[index].buffer,
        })
        if (index < chunks.length - 1) await delay(interval)
      }
      this.emit('write', { bytes: bytes.slice(), hex: bytesToHex(bytes) })
      return bytes.length
    })

    this._writeQueue = task.catch(noop)
    return task
  }

  writeHex(hex, options) {
    return this.write(hexToBytes(hex), options)
  }

  async _findCommunicatingCharacteristics(deviceId, services, config) {
    const configuredServiceId = config.serviceUuid
    const configuredWriteId = config.writeCharacteristicUuid
    const configuredNotifyId = config.notifyCharacteristicUuid
    const candidates = configuredServiceId
      ? services.filter((service) => uuidMatches(service.uuid, configuredServiceId))
      : services

    if (!candidates.length) {
      throw new Error(`未找到目标 BLE 服务 ${configuredServiceId}；设备返回：${services.map((item) => item.uuid).join(',')}`)
    }

    const errors = []
    for (const service of candidates) {
      let characteristics = []
      try {
        const result = await this._retry(() => invoke('getBLEDeviceCharacteristics', {
          deviceId,
          serviceId: service.uuid,
        }), {
          attempts: 2,
          wait: 250,
          label: `读取服务 ${service.uuid} 特征值`,
        })
        characteristics = result.characteristics || []
      } catch (error) {
        errors.push(error)
        continue
      }

      const writeCharacteristic = this._selectCharacteristic(characteristics, configuredWriteId, (item) => {
        const props = item.properties || {}
        return Boolean(props.write || props.writeNoResponse)
      })
      const notifyCharacteristic = this._selectCharacteristic(characteristics, configuredNotifyId, (item) => {
        const props = item.properties || {}
        return Boolean(props.notify || props.indicate)
      })

      if (writeCharacteristic && notifyCharacteristic) {
        return {
          serviceId: service.uuid,
          writeCharacteristicId: writeCharacteristic.uuid,
          notifyCharacteristicId: notifyCharacteristic.uuid,
          characteristics,
        }
      }
    }

    const detail = errors.length ? `；${errors.map(errorText).join('；')}` : ''
    throw new Error(`未找到可写且可通知的特征值${detail}`)
  }

  _selectCharacteristic(characteristics, targetUuid, predicate) {
    if (targetUuid) {
      const matched = characteristics.find((item) => uuidMatches(item.uuid, targetUuid))
      if (!matched) {
        throw new Error(`未找到特征值 ${targetUuid}；设备返回：${characteristics.map((item) => item.uuid).join(',')}`)
      }
      if (!predicate(matched)) throw new Error(`特征值 ${targetUuid} 不支持所需操作`)
      return matched
    }
    return characteristics.find(predicate)
  }

  _normalizeDevice(device) {
    const advertisement = device.advertisData
      ? bytesToHex(new Uint8Array(device.advertisData))
      : ''
    return {
      deviceId: device.deviceId,
      name: deviceDisplayName(device),
      rawName: device.name || '',
      RSSI: device.RSSI,
      advertisData: advertisement,
      advertisServiceUUIDs: device.advertisServiceUUIDs || [],
      serviceData: device.serviceData || {},
      localName: device.localName || '',
    }
  }

  _registerAdapterListener() {
    if (typeof wx === 'undefined' || typeof wx.onBluetoothAdapterStateChange !== 'function') return
    this._adapterStateHandler = (state) => {
      this.available = Boolean(state.available)
      this.adapterState = state
      this.emit('adapterStateChange', state)
    }
    wx.onBluetoothAdapterStateChange(this._adapterStateHandler)
  }

  _ensureConnectionListener() {
    if (this._connectionStateHandler) return
    if (typeof wx === 'undefined' || typeof wx.onBLEConnectionStateChange !== 'function') return

    this._connectionStateHandler = (state) => {
      if (this.deviceId && state.deviceId !== this.deviceId) return

      if (state.connected) {
        this.state = 'connected'
        this.emit('connectionStateChange', state)
        return
      }

      this.state = 'disconnected'
      this.notifying = false
      this.writeCharacteristicId = ''
      this.notifyCharacteristicId = ''
      this.emit('connectionStateChange', state)

      const manual = this._manualDisconnect
        && (!this._manualDisconnectDeviceId || state.deviceId === this._manualDisconnectDeviceId)

      if (manual) {
        this._clearManualDisconnect()
      } else {
        this.emit('disconnected', Object.assign({}, state, { reason: 'unexpected' }))
        if (this.config.ble.autoReconnect) {
          setTimeout(() => {
            this.reconnect().catch((error) => this.emit('reconnectFailed', error))
          }, this.config.ble.reconnectDelay)
        }
      }
    }

    wx.onBLEConnectionStateChange(this._connectionStateHandler)
  }

  _ensureNotifyListener() {
    if (this._notifyHandler) return
    if (typeof wx === 'undefined' || typeof wx.onBLECharacteristicValueChange !== 'function') return

    this._notifyHandler = (result) => {
      if (this.deviceId && result.deviceId !== this.deviceId) return
      if (this.notifyCharacteristicId && normalizeUuid(result.characteristicId) !== normalizeUuid(this.notifyCharacteristicId)) {
        return
      }

      const bytes = new Uint8Array(result.value || new ArrayBuffer(0))
      this.emit('data', {
        deviceId: result.deviceId,
        serviceId: result.serviceId,
        characteristicId: result.characteristicId,
        bytes,
        hex: bytesToHex(bytes),
        raw: result.value,
        timestamp: Date.now(),
      })
    }

    wx.onBLECharacteristicValueChange(this._notifyHandler)
  }

  destroy() {
    this.stopScan().catch(noop)
    this.disconnect().catch(noop)

    if (this._adapterStateHandler && typeof wx.offBluetoothAdapterStateChange === 'function') {
      wx.offBluetoothAdapterStateChange(this._adapterStateHandler)
    }
    if (this._connectionStateHandler && typeof wx.offBLEConnectionStateChange === 'function') {
      wx.offBLEConnectionStateChange(this._connectionStateHandler)
    }
    if (this._notifyHandler && typeof wx.offBLECharacteristicValueChange === 'function') {
      wx.offBLECharacteristicValueChange(this._notifyHandler)
    }

    this._clearManualDisconnect()
    this._events = {}
  }
}

module.exports = BleManager
module.exports.hexToBytes = hexToBytes
module.exports.bytesToHex = bytesToHex
