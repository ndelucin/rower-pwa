// Heart rate from a watch or a chest strap over Web Bluetooth: standard Heart Rate service 0x180D,
// measurement 0x2A37 (NOTIFY, about once per second). Optional: without it the app works exactly the same.
// The link itself (chooser, reconnection) is the one of ble.js; this file adds the decoding and the freshness.
//
// Seen with a Polar Grit X2: the watch asks for a pairing, and as long as it is not done it goes silent after
// a few seconds WITHOUT any 'disconnected' event. A value is therefore only shown while it is fresh.
import { createBleSource } from './ble.js';

export const HEART_RATE_SERVICE = 0x180d;
export const HEART_RATE_MEASUREMENT = 0x2a37;
export const STALE_MS = 5000;

/** Heart Rate Measurement -> bpm, null when truncated or 0 (no skin contact). Flags bit 0: 16-bit value. */
export function parseHeartRate(dv) {
  if (dv.byteLength < 2) return null;
  const wide = dv.getUint8(0) & 1;
  if (wide && dv.byteLength < 3) return null;
  return (wide ? dv.getUint16(1, true) : dv.getUint8(1)) || null;
}

/** Last value received, forgotten after `staleMs` without a new one. Time is a parameter (pure). */
export function createHeartRate({ staleMs = STALE_MS } = {}) {
  let bpm = null;
  let at = null;
  return {
    update(value, now) { bpm = value; at = now; },
    current: (now) => (at != null && now - at < staleMs ? bpm : null),
    reset() { bpm = at = null; },
  };
}

/** Same contract as the rower source (see CLAUDE.md). */
export function createWatchSource(opts = {}) {
  return createBleSource({
    service: HEART_RATE_SERVICE,
    characteristic: HEART_RATE_MEASUREMENT,
    filters: [{ services: [HEART_RATE_SERVICE] }],
    // The site only ever asks for a rower or a heart rate sensor: what is not the S4 is the sensor.
    isKnown: (d) => !d.name?.startsWith('S4 BLE'),
    attachTimeoutMs: 45000, // the first pairing is confirmed by hand, and a failed one can hang (~30 s)
    ...opts,
  });
}

/** Simulated watch (?hr=1 with ?sim=…). `mute`: goes silent after 8 s, like a failed pairing. */
export function createSimWatch({ mute = false, bpm = 137 } = {}) {
  const src = new EventTarget();
  const emit = (type, detail) => src.dispatchEvent(new CustomEvent(type, { detail }));
  let timer = null;
  let n = 0;
  src.connect = async () => {
    const send = () => {
      if (mute && n >= 8) return;
      emit('data', new DataView(new Uint8Array([0, bpm + (n++ % 5)]).buffer));
    };
    emit('status', 'connected');
    send();
    timer = setInterval(send, 1000);
  };
  src.disconnect = () => { clearInterval(timer); emit('status', 'disconnected'); };
  src.deviceName = () => 'Montre simulée';
  return src;
}
