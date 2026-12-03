// app.js
const BleManager = require('./utils/ble-manager')
const DeviceProtocol = require('./utils/device-protocol')
const deviceConfig = require('./config/device')

const protocol = new DeviceProtocol(deviceConfig.protocol)
const ble = new BleManager({ config: deviceConfig, protocol })

function asciiText(bytes) {
  let text = ''
  for (let index = 0; index < bytes.length; index += 1) {
    const code = bytes[index]
    if (code === 9 || code === 10 || code === 13) {
      text += String.fromCharCode(code)
    } else if (code >= 32 && code <= 126) {
      text += String.fromCharCode(code)
    } else {
      return ''
    }
  }
  return text.trim()
}

ble.on('data', (packet) => {
  const text = asciiText(packet.bytes)
  if (/^AT\+/i.test(text)) {
    ble.emit('atResponse', {
      text,
      hex: packet.hex,
      timestamp: packet.timestamp,
    })
    return
  }

  protocol.feed(packet.bytes).forEach((frame) => {
    if (!frame.valid) {
      ble.emit('invalidFrame', frame)
      return
    }
    ble.emit('frame', frame)
    const telemetry = protocol.decodeTelemetry(frame)
    if (telemetry) ble.emit('telemetry', telemetry)
  })
})

App({
  ble,
  protocol,
  deviceConfig,
  globalData: {},
  sendCommand(name, params) {
    return ble.write(protocol.buildCommand(name, params))
  },
})
