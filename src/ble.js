// Real rower over Web Bluetooth: S4 BLE module, FTMS service 0x1826, Rower Data 0x2AD1 (NOTIFY).
// Also carries the heart rate link (src/hr.js), with another service and characteristic.
// Exposes the same data-source contract as sim.js (see CLAUDE.md):
//   EventTarget + connect() / disconnect(), events 'status' and 'data' (DataView), plus 'log' (string).
// v1 only listens: the Control Point (0x2AD9) is deliberately not used (brief § 5).
//
// Chrome's device chooser cannot be styled or skipped by a page (security). To show it only once,
// connect() first tries a rower this site was already allowed to use (navigator.bluetooth.getDevices(),
// when the browser offers it), and opens the chooser only if that fails. The chooser needs a fresh user
// gesture: if the direct attempt took too long, connect() rejects with name 'GestureNeeded' and the next
// call goes straight to the chooser.

export const FTMS_SERVICE = 0x1826;
export const ROWER_DATA = 0x2ad1;

// Services whose direct attempt failed: their next connect() opens the chooser. Module-level: the app creates
// a new source on each tap of the connection button.
const skipKnown = new Set();

export function isBleAvailable(bluetooth = globalThis.navigator?.bluetooth) {
  return !!bluetooth;
}

/**
 * @param {object} opts
 * @param {string} opts.namePrefix   advertised name prefix ("S4 BLE 50")
 * @param {number} opts.service      GATT service, and its notified `characteristic`
 * @param {Array}  opts.filters      filters of the device chooser
 * @param {function} opts.isKnown    (device) -> is this already allowed device the one we want?
 * @param {number} opts.attachTimeoutMs  limit of one connection attempt (default: none)
 * @param {object} opts.bluetooth    navigator.bluetooth (injectable for tests)
 * @param {number} opts.maxRetryMs   cap of the reconnection back-off
 */
export function createBleSource({
  namePrefix = 'S4 BLE',
  service: serviceId = FTMS_SERVICE,
  characteristic: characteristicId = ROWER_DATA,
  // Two filters (OR): by name, or by service, since we do not know whether 0x1826 is advertised.
  filters = [{ namePrefix }, { services: [serviceId] }],
  isKnown = (d) => d.name?.startsWith(namePrefix),
  attachTimeoutMs = Infinity,
  bluetooth = globalThis.navigator?.bluetooth,
  userActivation = globalThis.navigator?.userActivation,
  maxRetryMs = 10000,
  knownTimeoutMs = 5000,
} = {}) {
  const source = new EventTarget();
  const emit = (type, detail) => source.dispatchEvent(new CustomEvent(type, { detail }));
  const log = (msg) => emit('log', msg);

  let device = null;
  let wanted = false;     // true between connect() and disconnect(): auto-reconnect only then
  let retry = 0;
  let retryTimer = null;
  let generation = 0;     // bumped by disconnect(): an attach() started before it must not take over
  let unwatch = null;     // removes the 'gattserverdisconnected' listener of the current device
  const watched = new WeakSet();

  const onValue = (e) => {
    const v = e.target.value;
    // Copy: the browser may reuse the underlying buffer for the next notification.
    emit('data', new DataView(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)));
  };

  async function attachNow() {
    const d = device;
    const gen = generation;
    // A direct attempt abandoned on timeout, or one in flight when disconnect() was called, may finish
    // later: it must not take over (the S4 accepts a single connection: a ghost link keeps it busy).
    const check = () => { if (d !== device || gen !== generation) { d.gatt?.disconnect?.(); throw Object.assign(new Error('abandonné'), { name: 'AbortError' }); } };
    emit('status', 'connecting');
    const server = await d.gatt.connect();
    check();
    log('GATT connecté');
    const service = await server.getPrimaryService(serviceId);
    const notified = await service.getCharacteristic(characteristicId);
    check();
    notified.addEventListener('characteristicvaluechanged', onValue);
    await notified.startNotifications();
    check();
    log(`abonné à 0x${characteristicId.toString(16).toUpperCase()}`);
    retry = 0;
    emit('status', 'connected');
  }

  async function attach() {
    if (attachTimeoutMs === Infinity) return attachNow();
    const d = device;
    const gen = generation;
    try {
      return await withTimeout(attachNow(), attachTimeoutMs);
    } catch (err) {
      // Same generation only: an attempt already abandoned must not cut the link made since then.
      if (err.name === 'TimeoutError' && gen === generation) {
        generation += 1; // the hung attempt may complete later: it must not take over
        d.gatt?.disconnect?.();
      }
      throw err;
    }
  }

  function scheduleReconnect() {
    if (!wanted) return;
    const delay = Math.min(1000 * 2 ** retry, maxRetryMs);
    retry += 1;
    log(`reconnexion dans ${delay / 1000} s (tentative ${retry})`);
    clearTimeout(retryTimer); // never two timers: disconnect() could cancel only the last one
    retryTimer = setTimeout(async () => {
      if (!wanted) return;
      try {
        await attach();
      } catch (err) {
        log(`échec reconnexion : ${err.name} ${err.message}`);
        emit('status', 'disconnected');
        scheduleReconnect();
      }
    }, delay);
  }

  function use(d) {
    device = d;
    if (watched.has(d)) return;
    watched.add(d);
    const onGattDisconnected = () => {
      if (d !== device) return;
      log('déconnecté');
      emit('status', 'disconnected');
      scheduleReconnect();
    };
    d.addEventListener('gattserverdisconnected', onGattDisconnected);
    unwatch = () => { d.removeEventListener('gattserverdisconnected', onGattDisconnected); watched.delete(d); };
  }

  const withTimeout = (promise, ms) => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('délai dépassé'), { name: 'TimeoutError' })), ms);
    });
    promise.catch(() => {}); // an abandoned attempt may reject later
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  };

  /** A device this site is already allowed to use, without the chooser; null if none or unsupported. */
  async function knownRower() {
    if (skipKnown.has(serviceId)) { log('getDevices ignoré (geste expiré au dernier essai)'); return null; }
    if (typeof bluetooth.getDevices !== 'function') { log('getDevices indisponible dans ce Chrome'); return null; }
    try {
      const devices = await bluetooth.getDevices();
      log(`getDevices : ${devices.length} appareil(s) autorisé(s)`);
      return devices.find(isKnown) ?? null;
    } catch (err) {
      log(`getDevices a échoué : ${err.name} ${err.message}`);
      return null;
    }
  }

  /** Must be called from a user gesture (the browser device chooser may open). */
  source.connect = async () => {
    if (!bluetooth) throw new Error('Web Bluetooth indisponible dans ce navigateur');
    wanted = true;
    if (device) use(device); // listener removed by a previous disconnect()
    if (!device) {
      const known = await knownRower();
      if (known) {
        log(`appareil déjà autorisé : ${known.name}, connexion directe`);
        use(known);
        try {
          await withTimeout(attach(), knownTimeoutMs);
          return;
        } catch (err) {
          log(`connexion directe impossible : ${err.name} ${err.message}`);
          known.gatt?.disconnect?.();
          generation += 1; // the abandoned attempt may complete later, even for this same device object
          unwatch?.();
          device = null;
          emit('status', 'disconnected');
          // The chooser needs a user gesture that may have expired while we waited.
          if (userActivation && !userActivation.isActive) {
            skipKnown.add(serviceId);
            wanted = false;
            throw Object.assign(new Error('nouveau geste nécessaire pour ouvrir le sélecteur'), { name: 'GestureNeeded' });
          }
        }
      }
      use(await bluetooth.requestDevice({
        filters,
        optionalServices: [serviceId],
      }));
      skipKnown.delete(serviceId);
      log(`appareil choisi : ${device.name}`);
    }
    try {
      await attach();
    } catch (err) {
      wanted = false;
      clearTimeout(retryTimer);
      device?.gatt?.disconnect?.(); // a half-open link would keep the S4 busy
      unwatch?.();
      device = null;
      emit('status', 'disconnected');
      throw err;
    }
  };

  source.disconnect = () => {
    wanted = false;
    generation += 1;
    clearTimeout(retryTimer);
    unwatch?.();
    unwatch = null;
    device?.gatt?.disconnect?.();
    emit('status', 'disconnected');
  };

  source.deviceName = () => device?.name ?? null;
  return source;
}
