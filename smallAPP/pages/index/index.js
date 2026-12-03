const firmwareManager = require('../../utils/firmware-manager')

const DEMO_METRICS = {
  voltage: '12.04',
  current: '2.36',
  power: '28.42',
  temperature: '38',
  inputVoltage: '24.10',
  mah: '1240',
  mwh: '14920',
}

const CALIBRATION_TIPS = {
  outputVoltage: '用万用表测量电源输出端的真实电压，把读数换算成 mV 后填入左侧输入框，例如 12.34V 填 12340，再点击校准按钮。最大不能超过 35000mV。',
  outputCurrent: '串接电流表并接入稳定负载，把读数换算成 mA 后填入左侧输入框，例如 2A 填 2000，再点击校准按钮。最大不能超过 6000mA。',
  voltageSet: '进入电压设定校准模式后，按设备提示依次完成低点和高点校准；该按钮只下发校准命令，无需输入数值。',
  currentSet: '进入电流设定校准模式后，按设备提示依次完成低点和高点校准；该按钮只下发校准命令，无需输入数值。',
}

const OTA_DATA_SIZE = 19
const OTA_FRAME_SIZE = 20
const OTA_PAD_BYTE = 0xff

function checksumByte(bytes) {
  let sum = 0
  for (let index = 0; index < bytes.length; index += 1) {
    sum = (sum + bytes[index]) & 0xff
  }
  return sum
}

function buildOtaFrame(firmwareBytes, packetIndex) {
  const start = (packetIndex - 1) * OTA_DATA_SIZE
  const chunk = new Uint8Array(OTA_DATA_SIZE)
  chunk.fill(OTA_PAD_BYTE)

  const remaining = firmwareBytes.length - start
  if (remaining > 0) chunk.set(firmwareBytes.slice(start, start + OTA_DATA_SIZE), 0)

  const frame = new Uint8Array(OTA_FRAME_SIZE)
  frame.set(chunk, 0)
  frame[OTA_DATA_SIZE] = checksumByte(chunk)
  return frame
}

function formatNumber(value, digits) {
  const number = Number(value)
  return Number.isFinite(number) ? number.toFixed(digits) : '--'
}

function firstNumber(source, keys) {
  for (let index = 0; index < keys.length; index += 1) {
    const value = source[keys[index]]
    if (value !== undefined && value !== null && value !== '') {
      const number = Number(value)
      if (Number.isFinite(number)) return number
    }
  }
  return null
}

function errorMessage(error) {
  return (error && (error.errMsg || error.message)) || '未知错误'
}

function createControlGroups() {
  return [
    {
      key: 'voltage',
      name: '输出电压',
      unit: 'V',
      min: 2.5,
      max: 35,
      step: 0.1,
      minLabel: '2.5V',
      maxLabel: '35V',
      hint: '步进 100mV',
      value: 12,
      valueText: '12.00',
      digits: 2,
      color: '#38BDF8',
      command: 'setVoltage',
      quick: [3.3, 5, 9, 12, 24],
    },
    {
      key: 'current',
      name: '输出电流',
      unit: 'A',
      min: 0.3,
      max: 6,
      step: 0.1,
      minLabel: '0.3A',
      maxLabel: '6A',
      hint: '步进 100mA · 300mA ~ 6A',
      value: 2,
      valueText: '2.00',
      digits: 2,
      color: '#A78BFA',
      command: 'setCurrent',
      quick: [1, 2, 3, 4, 5],
    },
    {
      key: 'power',
      name: '输出功率',
      unit: 'W',
      min: 1,
      max: 120,
      step: 1,
      minLabel: '1W',
      maxLabel: '120W',
      hint: '1W ~ 120W',
      value: 60,
      valueText: '60',
      digits: 0,
      color: '#34D399',
      command: 'setPower',
      quick: [],
    },
  ]
}

Page({
  data: {
    devices: [],
    deviceNames: [],
    deviceIndex: 0,
    selectedDeviceId: '',
    showDeviceList: false,
    scanning: false,
    connecting: false,
    connected: false,
    statusText: 'BLE 已就绪，点击扫描连接设备',
    isDemoData: true,
    metrics: Object.assign({}, DEMO_METRICS),
    outputEnabled: false,
    ocpEnabled: false,
    controlGroups: createControlGroups(),
    advancedEnabled: false,
    calibration: { outputVoltage: '', outputCurrent: '' },
    showCalibrationTip: false,
    calibrationTip: '',
    showFirmwareList: false,
    firmwareList: [],
    selectedFirmware: '',
    selectedFirmwareSize: '',
    otaStatus: '点击扫描固件查看本地固件',
    otaUpgrading: false,
    otaProgressText: '0/0',
    otaProgressPercent: 0,
  },

  onLoad() {
    const app = getApp()
    if (!app || !app.ble) {
      this.setData({ statusText: 'BLE 底座未就绪，请检查 app.js' })
      return
    }

    this.app = app
    this.ble = app.ble
    this._lastSliderAt = {}
    this._bindBleEvents()
  },

  onShow() {
    if (this.data.connected && !this.data.otaUpgrading) this._startPolling()
  },

  onHide() {
    this._stopPolling()
  },

  onUnload() {
    this._stopPolling()
    if (!this.ble || !this._handlers) return
    const ble = this.ble
    const handlers = this._handlers
    ble.off('deviceFound', handlers.deviceFound)
    ble.off('deviceUpdated', handlers.deviceFound)
    ble.off('scanStop', handlers.scanStop)
    ble.off('connectStep', handlers.connectStep)
    ble.off('connected', handlers.connected)
    ble.off('disconnected', handlers.disconnected)
    ble.off('atResponse', handlers.atResponse)
    ble.off('telemetry', handlers.telemetry)
    ble.off('error', handlers.error)
    this._handlers = null
  },

  _bindBleEvents() {
    if (this._handlers) return

    const handlers = {
      deviceFound: (device) => this._upsertDevice(device),
      scanStop: () => {
        const count = this.data.devices.length
        this.setData({
          scanning: false,
          statusText: count ? `扫描完成，发现 ${count} 个设备` : '扫描完成，未发现设备',
        })
      },
      connectStep: (step) => this.setData({ statusText: step.message }),
      connected: (result) => {
        this.setData({
          connected: true,
          connecting: false,
          statusText: `已连接 ${this.data.deviceNames[this.data.deviceIndex] || result.deviceId}，开始读取设备数据`,
        })
        this._startPolling()
      },
      disconnected: () => {
        this._stopPolling()
        this._cancelOta({ resume: false })
        this._resetMetrics()
        this.setData({
          connected: false,
          connecting: false,
          outputEnabled: false,
          ocpEnabled: false,
          statusText: '设备已断开连接',
        })
      },
      atResponse: (response) => this._handleAtResponse(response.text),
      telemetry: (telemetry) => this._applyTelemetry(telemetry),
      error: (payload) => {
        this.setData({
          scanning: false,
          connecting: false,
          statusText: `通信异常：${errorMessage(payload && payload.error)}`,
        })
      },
    }

    this._handlers = handlers
    this.ble.on('deviceFound', handlers.deviceFound)
    this.ble.on('deviceUpdated', handlers.deviceFound)
    this.ble.on('scanStop', handlers.scanStop)
    this.ble.on('connectStep', handlers.connectStep)
    this.ble.on('connected', handlers.connected)
    this.ble.on('disconnected', handlers.disconnected)
    this.ble.on('atResponse', handlers.atResponse)
    this.ble.on('telemetry', handlers.telemetry)
    this.ble.on('error', handlers.error)
  },

  _startPolling() {
    this._stopPolling()
    this._pollRead()
    this._pollTimer = setInterval(() => this._pollRead(), 1000)
  },

  _stopPolling() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer)
      this._pollTimer = null
    }
  },

  _pollRead() {
    if (!this.data.connected) return
    this._sendCommand('read1')
  },

  _upsertDevice(device) {
    const devices = this.data.devices.slice()
    const index = devices.findIndex((item) => item.deviceId === device.deviceId)
    const isNew = index < 0
    if (isNew) devices.push(device)
    else devices[index] = Object.assign({}, devices[index], device)

    const deviceNames = devices.map((item) => item.name || item.deviceId)
    const deviceIndex = Math.min(this.data.deviceIndex, devices.length - 1)
    const patch = {
      devices,
      deviceNames,
      deviceIndex,
      selectedDeviceId: devices[deviceIndex].deviceId,
      statusText: `发现设备：${deviceNames[deviceIndex]}`,
    }
    if (isNew && this.data.scanning && devices.length === 1) patch.showDeviceList = true
    this.setData(patch)
  },

  _resetMetrics() {
    this.setData({
      'metrics.voltage': '0.00',
      'metrics.current': '0.00',
      'metrics.power': '0.00',
      'metrics.temperature': '0.0',
      'metrics.inputVoltage': '0.00',
      'metrics.mah': '0',
      'metrics.mwh': '0',
      isDemoData: false,
    })
  },

  _applyTelemetry(data) {
    if (this.data.otaUpgrading) return
    const patch = {}
    const voltage = firstNumber(data, ['voltage', 'v', 'outputVoltage', 'outV'])
    const current = firstNumber(data, ['current', 'a', 'outputCurrent', 'outA'])
    const power = firstNumber(data, ['power', 'p', 'outputPower'])
      || (voltage !== null && current !== null ? voltage * current : null)
    const temperature = firstNumber(data, ['temperature', 'temp'])
    const inputVoltage = firstNumber(data, ['inputVoltage', 'vin', 'inputV'])
    const mah = firstNumber(data, ['mah', 'mAh', 'capacityMah'])
    const mwh = firstNumber(data, ['mwh', 'mWh', 'capacityMwh'])
    const outputEnabled = firstNumber(data, ['outputEnabled', 'output'])
    const ocpEnabled = firstNumber(data, ['ocpEnabled', 'ocp'])

    if (voltage !== null) patch['metrics.voltage'] = formatNumber(voltage, 2)
    if (current !== null) patch['metrics.current'] = formatNumber(current, 2)
    if (power !== null) patch['metrics.power'] = formatNumber(power, 2)
    if (temperature !== null) patch['metrics.temperature'] = formatNumber(temperature, 1)
    if (inputVoltage !== null) patch['metrics.inputVoltage'] = formatNumber(inputVoltage, 2)
    patch['metrics.mah'] = mah !== null ? formatNumber(mah, 0) : '--'
    patch['metrics.mwh'] = mwh !== null ? formatNumber(mwh, 0) : '--'
    if (outputEnabled !== null) patch.outputEnabled = Boolean(outputEnabled)
    if (ocpEnabled !== null) patch.ocpEnabled = Boolean(ocpEnabled)

    if (Object.keys(patch).length) patch.isDemoData = false
    this.setData(patch)
  },

  onDeviceListToggle() {
    if (this.data.connected) return
    this.setData({ showDeviceList: !this.data.showDeviceList })
  },

  onDeviceListClose() {
    this.setData({ showDeviceList: false })
  },

  onDeviceSelect(event) {
    const index = Number(event.currentTarget.dataset.index)
    const device = this.data.devices[index]
    if (!device) return
    this.setData({
      deviceIndex: index,
      selectedDeviceId: device.deviceId,
      showDeviceList: false,
      statusText: `已选择设备：${device.name || device.deviceId}`,
    })
  },

  onScanTap() {
    if (!this.ble || this.data.scanning) return
    this.setData({
      devices: [],
      deviceNames: [],
      deviceIndex: 0,
      selectedDeviceId: '',
      scanning: true,
      showDeviceList: false,
      statusText: '正在扫描 FCPower 设备…',
    })
    this.ble.startScan({ duration: 10000 }).catch((error) => {
      this.setData({
        scanning: false,
        statusText: `扫描失败：${errorMessage(error)}`,
      })
    })
  },

  onConnectTap() {
    if (!this.ble) return
    if (this.data.connected) {
      this._resetMetrics()
      this.setData({ connecting: true, showDeviceList: false, statusText: '正在断开连接…' })
      this.ble.disconnect().catch((error) => {
        this.setData({
          connecting: false,
          statusText: `断开失败：${errorMessage(error)}`,
        })
      })
      return
    }

    if (!this.data.selectedDeviceId) return
    this.setData({ connecting: true, showDeviceList: false, statusText: '正在连接设备…' })
    this.ble.connect(this.data.selectedDeviceId).catch((error) => {
      this.setData({
        connecting: false,
        statusText: `连接失败：${errorMessage(error)}`,
      })
    })
  },

  onQuickTap(event) {
    const index = Number(event.currentTarget.dataset.index)
    const value = Number(event.currentTarget.dataset.value)
    const group = this.data.controlGroups[index]
    if (!group) return

    this.setData({
      [`controlGroups[${index}].value`]: value,
      [`controlGroups[${index}].valueText`]: formatNumber(value, group.digits),
    })
    this._sendGroupCommand(group, value)
  },

  onSliderChanging(event) {
    const index = Number(event.currentTarget.dataset.index)
    const group = this.data.controlGroups[index]
    if (!group) return

    const now = Date.now()
    if (now - (this._lastSliderAt[index] || 0) < 16) return
    this._lastSliderAt[index] = now

    const value = Number(event.detail.value)
    this.setData({
      [`controlGroups[${index}].value`]: value,
      [`controlGroups[${index}].valueText`]: formatNumber(value, group.digits),
    })
  },

  onSliderChanged(event) {
    const index = Number(event.currentTarget.dataset.index)
    const group = this.data.controlGroups[index]
    if (!group) return

    const value = Number(event.detail.value)
    this.setData({
      [`controlGroups[${index}].value`]: value,
      [`controlGroups[${index}].valueText`]: formatNumber(value, group.digits),
    })
    this._sendGroupCommand(group, value)
  },

  onOutputChange(event) {
    const enabled = Boolean(event.detail.value)
    this.setData({ outputEnabled: enabled })
    this._sendCommand(enabled ? 'open' : 'close')
  },

  onOcpChange(event) {
    const enabled = Boolean(event.detail.value)
    this.setData({ ocpEnabled: enabled })
    this._sendCommand('setOcp', { enabled })
  },

  onAdvancedChange(event) {
    this.setData({ advancedEnabled: Boolean(event.detail.value) })
  },

  onOutputVoltageInput(event) {
    const value = String(event.detail.value || '').replace(/[^\d]/g, '')
    this.setData({ 'calibration.outputVoltage': value })
  },

  onOutputCurrentInput(event) {
    const value = String(event.detail.value || '').replace(/[^\d]/g, '')
    this.setData({ 'calibration.outputCurrent': value })
  },

  onCalibrateOutputVoltage() {
    const input = this.data.calibration.outputVoltage
    if (input === '') {
      this.setData({ statusText: '请先输入实测电压 mV' })
      return
    }
    const value = Number(input)
    if (!Number.isFinite(value) || value > 35000) {
      this.setData({ statusText: '电压校准值不能超过 35000mV' })
      return
    }
    this.setData({ statusText: `已发送 AT+AM=${value}` })
    this._sendCommand('calibrateOutputVoltage', { value })
  },

  onCalibrateOutputCurrent() {
    const input = this.data.calibration.outputCurrent
    if (input === '') {
      this.setData({ statusText: '请先输入实测电流 mA' })
      return
    }
    const value = Number(input)
    if (!Number.isFinite(value) || value > 6000) {
      this.setData({ statusText: '电流校准值不能超过 6000mA' })
      return
    }
    this.setData({ statusText: `已发送 AT+AI=${value}` })
    this._sendCommand('calibrateOutputCurrent', { value })
  },

  onCalibrateVoltageSet() {
    this.setData({ statusText: '已发送 AT+VS' })
    this._sendCommand('calibrateVoltageSet')
  },

  onCalibrateCurrentSet() {
    this.setData({ statusText: '已发送 AT+IS' })
    this._sendCommand('calibrateCurrentSet')
  },

  onCalibrationTip(event) {
    const key = event.currentTarget.dataset.key
    this.setData({
      showCalibrationTip: true,
      calibrationTip: CALIBRATION_TIPS[key] || '暂无校准说明',
    })
  },

  onCalibrationTipClose() {
    this.setData({ showCalibrationTip: false })
  },

  onTipPopoverTap() {},

  onFirmwareScanTap() {
    const firmwares = firmwareManager.list()
    this.setData({
      showFirmwareList: true,
      firmwareList: firmwares,
      otaStatus: firmwares.length
        ? `发现 ${firmwares.length} 个本地固件`
        : '未发现本地固件',
    })
  },

  onFirmwareListClose() {
    this.setData({ showFirmwareList: false })
  },

  onFirmwareSelect(event) {
    const version = event.currentTarget.dataset.version
    const selected = this.data.firmwareList.find((item) => item.version === version)
    this.setData({
      selectedFirmware: version,
      selectedFirmwareSize: selected ? selected.size : '',
      showFirmwareList: false,
      otaStatus: `已选择固件 ${version}`,
    })
  },

  onOtaUpgradeTap() {
    if (this.data.otaUpgrading) return

    const version = this.data.selectedFirmware
    if (!version) {
      this.setData({ statusText: '请先扫描并选择固件' })
      return
    }

    try {
      const firmware = firmwareManager.get(version)
      const total = Math.ceil(firmware.data.length / OTA_DATA_SIZE)
      if (!total) throw new Error('固件内容为空')

      this._ota = {
        version,
        data: firmware.data,
        total,
        lastIndex: 0,
      }

      this._stopPolling()
      this.setData({
        otaUpgrading: true,
        otaStatus: `固件 ${version} 共 ${total} 包，等待设备请求`,
        otaProgressText: `0/${total}`,
        otaProgressPercent: 0,
        statusText: `准备 OTA 升级：${version}`,
      })

      this._sendCommand('otaStart', { count: total })
    } catch (error) {
      this._cancelOta()
      this.setData({ statusText: `固件加载失败：${errorMessage(error)}` })
    }
  },

  _handleAtResponse(text) {
    if (/^AT\+OTA=(OK|DONE|FINISH|COMPLETE)/i.test(text)) {
      this._finishOta()
      return
    }

    const match = text.match(/^AT\+OTA=(\d+)/i)
    if (match) this._handleOtaRequest(Number(match[1]))
  },

  _handleOtaRequest(index) {
    const ota = this._ota
    if (!ota || !this.data.otaUpgrading) return

    if (index < 1 || index > ota.total) {
      this.setData({ otaStatus: `设备请求了无效包号 ${index}/${ota.total}` })
      return
    }

    const frame = buildOtaFrame(ota.data, index)
    const percent = Math.min(100, Math.round(index * 100 / ota.total))
    const progressText = `${index}/${ota.total} · ${percent}%`

    this.setData({
      otaStatus: `设备请求第 ${index}/${ota.total} 包`,
      otaProgressText: progressText,
      otaProgressPercent: percent,
    })

    this.ble.write(frame, { chunkSize: OTA_FRAME_SIZE, interval: 0 }).then(() => {
      ota.lastIndex = index
      if (index === ota.total) {
        this.setData({ otaStatus: `固件已全部发送（${index}/${ota.total}），等待设备确认` })
      } else {
        this.setData({ otaStatus: `OTA 升级中 ${index}/${ota.total}` })
      }
    }).catch((error) => {
      this.setData({ otaStatus: `第 ${index} 包发送失败：${errorMessage(error)}` })
    })
  },

  _finishOta() {
    this._ota = null
    this.setData({
      otaUpgrading: false,
      otaStatus: 'OTA 升级完成',
      otaProgressText: '100%',
      otaProgressPercent: 100,
      statusText: 'OTA 升级完成',
    })
    if (this.data.connected) this._startPolling()
  },

  _cancelOta(options) {
    if (!this._ota && !this.data.otaUpgrading) return
    this._ota = null
    this.setData({
      otaUpgrading: false,
      otaStatus: 'OTA 升级已取消',
      otaProgressText: '0/0',
      otaProgressPercent: 0,
    })
    const shouldResume = !options || options.resume !== false
    if (shouldResume && this.data.connected) this._startPolling()
  },

  _sendGroupCommand(group, value) {
    const params = {}
    params[group.key] = value
    this._sendCommand(group.command, params)
  },

  _sendCommand(name, params) {
    const commands = this.app && this.app.deviceConfig.protocol.commands
    if (!commands || !commands[name]) {
      if (!this._protocolTipShown) {
        this._protocolTipShown = true
        this.setData({ statusText: '控制值已更新；协议命令尚未配置' })
      }
      return
    }

    this.app.sendCommand(name, params).catch((error) => {
      this.setData({ statusText: `控制下发失败：${errorMessage(error)}` })
    })
  },
})
