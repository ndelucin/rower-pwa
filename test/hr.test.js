import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { parseHeartRate, createHeartRate, createWatchSource } from '../src/hr.js';
import { createSession } from '../src/session.js';
import { buildExport } from '../src/export.js';
import { sessionHeart, summaryHeart } from '../src/ui/layouts.js';

const dv = (...bytes) => new DataView(new Uint8Array(bytes).buffer);
const settle = () => new Promise((r) => setImmediate(r));

test('parseHeartRate: 8 or 16 bits according to the flags, 0 and truncated frames give null', () => {
  assert.equal(parseHeartRate(dv(0x00, 137)), 137);
  assert.equal(parseHeartRate(dv(0x10, 75, 0x20, 0x03)), 75); // RR intervals after the value
  assert.equal(parseHeartRate(dv(0x01, 0x2c, 0x01)), 300);
  assert.equal(parseHeartRate(dv(0x00, 0)), null);
  assert.equal(parseHeartRate(dv(0x01, 100)), null);
  assert.equal(parseHeartRate(dv()), null);
});

test('a silent watch: the value is forgotten after 5 s, and comes back with the next one', () => {
  const hr = createHeartRate();
  assert.equal(hr.current(0), null);
  hr.update(140, 1000);
  assert.equal(hr.current(5999), 140);
  assert.equal(hr.current(6000), null);
  hr.update(138, 9000);
  assert.equal(hr.current(9000), 138);
});

// Fake Bluetooth: `gate` delays the subscription (pairing in progress).
function fakeWatch({ gate = Promise.resolve(), known = [] } = {}) {
  const measure = new EventTarget();
  measure.startNotifications = () => gate;
  const asked = [];
  const make = (name) => {
    const d = new EventTarget();
    d.name = name;
    d.gatt = {
      connected: false,
      connect: async () => {
        d.gatt.connected = true;
        return { getPrimaryService: async (s) => { asked.push(s); return { getCharacteristic: async (c) => { asked.push(c); return measure; } }; } };
      },
      disconnect: () => { d.gatt.connected = false; },
    };
    return d;
  };
  const device = make('Polar Grit X2');
  const requests = [];
  const bluetooth = { requestDevice: async (o) => { requests.push(o); return device; } };
  if (known.length) bluetooth.getDevices = async () => known.map(make);
  return { bluetooth, device, requests, asked };
}

test('watch source: chooser on the heart rate service only, then its measurement', async () => {
  const fake = fakeWatch();
  await createWatchSource({ bluetooth: fake.bluetooth }).connect();
  assert.deepEqual(fake.requests[0], { filters: [{ services: [0x180d] }], optionalServices: [0x180d] });
  assert.deepEqual(fake.asked, [0x180d, 0x2a37]);
});

test('watch source: the already allowed sensor is used without the chooser, never the rower', async () => {
  const fake = fakeWatch({ known: ['S4 BLE 50', 'Polar Grit X2'] });
  const src = createWatchSource({ bluetooth: fake.bluetooth });
  await src.connect();
  assert.equal(fake.requests.length, 0);
  assert.equal(src.deviceName(), 'Polar Grit X2');
  const onlyRower = fakeWatch({ known: ['S4 BLE 50'] });
  await createWatchSource({ bluetooth: onlyRower.bluetooth }).connect();
  assert.equal(onlyRower.requests.length, 1);
});

test('watch source: a pairing that hangs is given up, and never announces "connected" afterwards', async () => {
  let release;
  const fake = fakeWatch({ gate: new Promise((r) => { release = r; }) });
  const src = createWatchSource({ bluetooth: fake.bluetooth, attachTimeoutMs: 20 });
  const statuses = [];
  src.addEventListener('status', (e) => statuses.push(e.detail));
  await assert.rejects(src.connect(), { name: 'TimeoutError' });
  assert.equal(fake.device.gatt.connected, false);
  release();
  await settle();
  assert.ok(!statuses.includes('connected'));
});

test('watch source: a hung reconnection is given up too, then tried again', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const fake = fakeWatch();
    const src = createWatchSource({ bluetooth: fake.bluetooth });
    const statuses = [];
    src.addEventListener('status', (e) => statuses.push(e.detail));
    await src.connect();
    const connect = fake.device.gatt.connect;
    fake.device.gatt.connect = () => new Promise(() => {});
    fake.device.dispatchEvent(new Event('gattserverdisconnected'));
    mock.timers.tick(1000);
    await settle();
    mock.timers.tick(45000);
    await settle();
    assert.equal(statuses.at(-1), 'disconnected');
    fake.device.gatt.connect = connect;
    mock.timers.tick(2000);
    await settle();
    assert.equal(statuses.at(-1), 'connected');
    src.disconnect();
  } finally {
    mock.timers.reset();
  }
});

test('watch source: a direct attempt abandoned earlier does not cut the link made since then', async () => {
  const fake = fakeWatch();
  fake.bluetooth.getDevices = async () => [fake.device];
  const connect = fake.device.gatt.connect;
  let first = true;
  fake.device.gatt.connect = () => (first ? ((first = false), new Promise(() => {})) : connect());
  const src = createWatchSource({ bluetooth: fake.bluetooth, userActivation: { isActive: true }, knownTimeoutMs: 10, attachTimeoutMs: 40 });
  await src.connect(); // direct attempt hangs, then the chooser gives the same device
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(fake.device.gatt.connected, true);
  src.disconnect();
});

function rowWith(hrAt) {
  const s = createSession();
  s.update({ state: 'waiting', strokeCount: 0, totalDistance: 0, heartRate: 190 }, -1000); // before the start: ignored
  for (let i = 0; i <= 10; i++) s.update({ state: 'rowing', strokeCount: i + 1, totalDistance: i * 4, instPower: 150, heartRate: hrAt(i) }, i * 1000);
  return s;
}

test('session: mean while rowing, maximum with the pauses, both survive the backup copy', () => {
  const s = rowWith((i) => (i <= 5 ? 120 : 140));
  s.update({ state: 'stopped', strokeCount: 11, totalDistance: 40, heartRate: 150 }, 15000);
  const sum = createSession({ restore: JSON.parse(JSON.stringify(s)) }).end(16000);
  assert.equal(sum.avgHr, 130); // seconds 1-5 at 120, 6-10 at 140
  assert.equal(sum.maxHr, 150);
});

test('without a watch, or with a backup made before the heart rate existed: nothing shown', () => {
  const old = rowWith(() => null).toJSON();
  delete old.hr;
  const sum = createSession({ restore: old }).end(11000);
  assert.equal(sum.avgHr, null);
  assert.equal(sum.maxHr, null);
  assert.equal(summaryHeart({ session: sum }), null);
});

test('the exported file is the same with and without a watch (rower-session/1 unchanged)', () => {
  const file = (hr) => buildExport(rowWith(() => hr).end(11000));
  assert.deepEqual(file(140), file(null));
});

test('ring: heart rate only with a watch and only while rowing, "--" when silent', () => {
  const at = (status, heart) => sessionHeart({ session: { status }, heart });
  assert.equal(at('active', null), null);
  assert.deepEqual(at('active', { bpm: 137 }), { text: '137', off: false });
  assert.deepEqual(at('active', { bpm: null }), { text: '--', off: true });
  assert.equal(at('paused', { bpm: 137 }), null);
  assert.equal(at('waiting', { bpm: 137 }), null);
  assert.equal(summaryHeart({ session: { avgHr: 141.6, maxHr: 161 } }).text, '142 · max 161');
});
