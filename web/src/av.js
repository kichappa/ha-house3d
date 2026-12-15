// house3d: AV systems. A TV, the soundbar or receiver it is wired through and the boxes plugged into
// them act as one thing: on while any of them is on, one power button for all, and a source picker
// that switches every input along the HDMI path. The wiring comes from the plan (config.systems,
// edited on the TV setup page); live states come from Home Assistant.
//
// Turning a system off reaches three kinds of device:
//  - one with a Home Assistant entity that can switch it off (the soundbar): turn_off;
//  - a "hub": a streamer whose sleep broadcasts HDMI-CEC standby to every device on the HDMI chain
//    (Android TV with power_control_mode = broadcast, driven over ADB). That is how a TV with no power
//    control in Home Assistant and dumb boxes (a PS5) go off. A sleeping hub broadcasts nothing, so it is
//    woken first when something it cannot see is likely on (the PS5 on the soundbar's other input);
//  - "none": left alone (a PC that also serves something).

import { getHass, entityState, serviceCall, mediaCall } from './ha.js';

const OFF = new Set(['off', 'standby']);
const UNKNOWN = new Set(['unavailable', 'unknown']);
export const CEC_SCRIPT = 'script.av_cec_standby'; // installed by tools/ha_av_script.py
export const OFF_SCRIPT = 'script.av_system_off';   // the whole off + ensure-off (15 s and 45 s later), same tool
const POWER_DOMAINS = new Set(['media_player', 'switch', 'remote', 'fan', 'light', 'input_boolean']);

const byId = (sys) => new Map(sys.devices.map((d) => [d.id, d]));
const platformOf = (eid) => getHass()?.entities?.[eid]?.platform || null;

/** true / false from the device's Home Assistant state; null when it has none (dumb) or is offline. */
export function deviceOn(d) {
  if (!d?.entity || !d.state) return null;
  const s = entityState(d.entity);
  if (!s || UNKNOWN.has(s.state)) return null;
  return !OFF.has(s.state);
}

/** Can its entity switch it off? A Chromecast built into a TV only stops casting: no. */
export function entityCanPowerOff(eid) {
  if (!eid || !POWER_DOMAINS.has(eid.split('.')[0])) return false;
  return platformOf(eid) !== 'cast';
}

/** How "turn the system off" reaches this device: 'entity', 'cec' or 'none'. */
export function powerPath(d) {
  if (d.power === 'none') return 'none';
  if (d.power === 'cec') return 'cec';
  if (d.power === 'entity') return d.entity ? 'entity' : 'cec';
  return entityCanPowerOff(d.entity) && !d.hub ? 'entity' : 'cec';
}

// ---------- inputs ----------

/** The entity's source name for HDMI input `port` (the plan's mapping, else "hdmi2" / "HDMI 2"). */
export function sourceOfPort(d, port) {
  if (d.sources?.[port]) return d.sources[port];
  const list = entityState(d.entity)?.attributes?.source_list;
  if (!Array.isArray(list)) return null;
  return list.find((x) => new RegExp(`^\\s*hdmi[\\s_-]*${port}\\b`, 'i').test(String(x))) || null;
}

/** The HDMI input a device is on now (1-based), from its entity; null if it cannot tell. */
function currentPort(d) {
  const src = entityState(d.entity)?.attributes?.source;
  if (src == null) return null;
  for (let p = 1; p <= d.inputs; p++) if (sourceOfPort(d, p) === src) return p;
  return 0; // on a source of its own (Bluetooth, Wi-Fi, optical)
}

/** Where the picture comes from now: { device, label } (device null when it is the sink's own source). */
export function activeSource(sys) {
  const devs = byId(sys);
  const outOf = new Set(sys.links.map((l) => l.from));
  let cur = sys.devices.find((d) => d.kind === 'display') || sys.devices.find((d) => d.inputs && !outOf.has(d.id));
  for (let i = 0; cur && i < 8; i++) {
    if (!cur.inputs) return { device: cur, label: cur.name };
    const into = sys.links.filter((l) => l.to === cur.id);
    let port = currentPort(cur);
    // a TV that does not say which input it is on: the only one wired is the one
    if (port == null && into.length === 1) port = into[0].port;
    if (port == null) return null;
    if (port === 0) {
      const own = entityState(cur.entity)?.attributes?.source;
      return { device: cur, own, label: `${cur.name} · ${sourceName(own)}` };
    }
    const up = into.find((l) => l.port === port);
    if (!up) return { device: null, label: `${cur.name} · HDMI ${port} (nothing set up there)` };
    cur = devs.get(up.from);
  }
  return null;
}

// ---------- a soundbar's own sources (Bluetooth, Wi-Fi, optical): music without the TV ----------

const NAMES = { bt: 'Bluetooth', bluetooth: 'Bluetooth', 'wi-fi': 'Wi-Fi', wifi: 'Wi-Fi', optical: 'Optical', aux: 'AUX', usb: 'USB', tv: 'TV (ARC)' };
/** A friendlier name for an entity's source ("bt" -> "Bluetooth"). */
export const sourceName = (src) => NAMES[String(src).toLowerCase()]
  || String(src).replace(/^hdmi[\s_-]*(\d+)$/i, 'HDMI $1').replace(/^\w/, (c) => c.toUpperCase());

/** A device's sources that are not one of its HDMI inputs. */
export function ownSourceChoices(d) {
  const list = entityState(d.entity)?.attributes?.source_list;
  if (!Array.isArray(list) || !d.inputs) return [];
  const hdmi = new Set(Array.from({ length: d.inputs }, (_, i) => sourceOfPort(d, i + 1)).filter(Boolean));
  return list.filter((x) => !hdmi.has(x) && !/^\s*hdmi/i.test(String(x)));
}
/** The ones offered under "Watch": the plan's choice, else Bluetooth. */
export const ownSources = (d) => (Array.isArray(d.ownSources) ? d.ownSources : ownSourceChoices(d).filter((x) => /^(bt|bluetooth)$/i.test(String(x))));

/** Switches a soundbar or receiver to one of its own sources (on first, if it is off). */
export async function selectOwnSource(sys, id, src) {
  const dev = byId(sys).get(id);
  if (!dev?.entity) return null;
  await cancelEnsureOff();
  if (deviceOn(dev) === false) await mediaCall(dev.entity, 'turn_on');
  if (entityState(dev.entity)?.attributes?.source !== src) await mediaCall(dev.entity, 'select_source', { source: src });
  return null;
}

/** The HDMI hops from a device to the display: [{ to: device, port }]. */
export function pathFrom(sys, id) {
  const devs = byId(sys);
  const out = [];
  let at = id;
  for (let i = 0; i < 8; i++) {
    const l = sys.links.find((x) => x.from === at);
    if (!l) break;
    out.push({ to: devs.get(l.to), port: l.port });
    at = l.to;
  }
  return out;
}

/** The devices that can be picked as "what to watch": the ones with nothing plugged into them. */
export const sources = (sys) => sys.devices.filter((d) => !d.inputs && sys.links.some((l) => l.from === d.id));

/** The whole system's state, for the store: { on, source: device id | null, label }. */
export function systemState(sys) {
  const anyOn = sys.devices.some((d) => deviceOn(d) === true);
  const src = anyOn ? activeSource(sys) : null;
  // screen: a picture is likely on (not just the soundbar playing Bluetooth): the TV in 3D lights only then
  const display = sys.devices.find((d) => d.kind === 'display');
  const screen = anyOn && (deviceOn(display) === true || !src?.own);
  return { on: anyOn, screen, source: src?.device ? (src.own ? `${src.device.id}:${src.own}` : src.device.id) : null, label: src?.label || null };
}

/** Recomputes every system's state from Home Assistant and hands it to the store. */
export function watchSystems(config, store, { interval = 1000 } = {}) {
  if (!config.systems?.length) return () => {};
  const tick = () => {
    if (!getHass()) return;
    store.setSystems(Object.fromEntries(config.systems.map((s) => [s.id, systemState(s)])));
  };
  tick();
  const t = setInterval(tick, interval);
  return () => clearInterval(t);
}

// ---------- doing things ----------

const adb = (d, command) => serviceCall('androidtv', 'adb_command', { command }, d.adb);

async function wake(d) {
  if (d.adb) return adb(d, 'input keyevent KEYCODE_WAKEUP');
  if (d.entity && POWER_DOMAINS.has(d.entity.split('.')[0])) return serviceCall(d.entity.split('.')[0], 'turn_on', {}, d.entity);
  return null;
}

// A deliberate on must not be undone by the ensure-off of an off a moment before.
function cancelEnsureOff() {
  if (getHass()?.states?.[OFF_SCRIPT]?.state === 'on') return serviceCall('script', 'turn_off', {}, OFF_SCRIPT).catch(() => {});
  return null;
}

/** Picks what to watch: wakes it if it can, then sets every input on the way to the TV.
 *  Returns a note for the person when the device has to be switched on by hand. */
export async function selectSource(sys, id) {
  const dev = byId(sys).get(id);
  if (!dev) return null;
  await cancelEnsureOff();
  let woke = false;
  if (dev.entity && deviceOn(dev) === false) { await wake(dev); woke = true; }
  const route = async () => {
    for (const { to, port } of pathFrom(sys, id)) {
      if (!to?.entity) continue;
      const src = sourceOfPort(to, port);
      if (!src) continue;
      if (deviceOn(to) === false && entityCanPowerOff(to.entity)) await mediaCall(to.entity, 'turn_on');
      if (entityState(to.entity)?.attributes?.source !== src) await mediaCall(to.entity, 'select_source', { source: src });
    }
  };
  // A device that wakes claims the inputs itself (HDMI-CEC One Touch Play); ours comes after it.
  if (woke) setTimeout(() => route().catch(() => {}), 4000);
  else await route();
  return dev.entity ? null : `Turn ${dev.name} on with its own remote or controller`;
}

/** Switches the system on: wakes the default source (one with a Home Assistant link), which brings
 *  the TV and the soundbar up over HDMI-CEC. */
export async function systemOnAction(sys) {
  await cancelEnsureOff();
  const devs = byId(sys);
  const pick = devs.get(sys.defaultSource) || sys.devices.find((d) => d.hub) || sources(sys).find((d) => d.entity);
  if (pick) return selectSource(sys, pick.id);
  for (const d of sys.devices) if (entityCanPowerOff(d.entity) && deviceOn(d) === false) await serviceCall(d.entity.split('.')[0], 'turn_on', {}, d.entity);
  return null;
}

/** Switches everything in the system off. Returns what it did, for a toast. */
export async function systemOffAction(sys) {
  const hub = sys.devices.find((d) => d.hub && (d.adb || d.entity));
  const direct = sys.devices.filter((d) => d !== hub && powerPath(d) === 'entity' && deviceOn(d) !== false);
  const viaCec = sys.devices.filter((d) => d !== hub && powerPath(d) === 'cec');
  // Home Assistant runs the whole off and checks again 15 s and 45 s later (script.av_system_off)
  if (getHass()?.states?.[OFF_SCRIPT]) {
    const awake = hub ? deviceOn(hub) === true : false;
    const src = activeSource(sys);
    const display = sys.devices.find((d) => d.kind === 'display');
    const likely = deviceOn(display) === true || Boolean(src?.device && src.device !== hub && !src.device.entity);
    const useHub = Boolean(hub?.adb && powerPath(hub) !== 'none');
    const offs = sys.devices.filter((d) => d !== hub && powerPath(d) === 'entity').map((d) => d.entity);
    await serviceCall('script', 'turn_on', { entity_id: OFF_SCRIPT, variables: {
      off_entities: offs, adb_entity: useHub ? hub.adb : '', hub_entity: useHub ? hub.entity || '' : '',
      wake_first: useHub && !awake && likely, standby: useHub && (awake || likely) } });
    const names = [...direct, ...(useHub && (awake || likely) ? [hub, ...viaCec] : [])].map((d) => d.name);
    return names.length ? `Turning off ${names.join(', ')} · checking again in 15 s and 45 s` : 'Nothing was on · checking again in 15 s and 45 s';
  }
  const jobs = direct.map((d) => serviceCall(d.entity.split('.')[0], 'turn_off', {}, d.entity));
  let cec = false;
  if (hub && powerPath(hub) !== 'none') {
    const awake = deviceOn(hub) === true;
    // Asleep, the hub can still reach the TV and a dumb box, but only by waking up first (which shows it
    // on the TV for a moment). Worth it only when something is likely on that nothing else turns off:
    // the TV says it is on, or the soundbar is on an input another box is wired to.
    const src = activeSource(sys);
    const display = sys.devices.find((d) => d.kind === 'display');
    const likely = deviceOn(display) === true || Boolean(src?.device && src.device !== hub && !src.device.entity);
    if (awake || likely) {
      cec = true;
      if (hub.adb && getHass()?.states?.[CEC_SCRIPT]) {
        jobs.push(serviceCall('script', 'turn_on', { entity_id: CEC_SCRIPT, variables: { adb_entity: hub.adb, wake_first: !awake } }));
      } else if (hub.adb) {
        if (!awake) { await adb(hub, 'input keyevent KEYCODE_WAKEUP'); await new Promise((r) => setTimeout(r, 5000)); }
        jobs.push(adb(hub, 'input keyevent KEYCODE_SLEEP'));
      } else if (awake && hub.entity) {
        jobs.push(serviceCall(hub.entity.split('.')[0], 'turn_off', {}, hub.entity));
      }
    }
  }
  await Promise.all(jobs);
  const names = [...direct, ...(cec ? [hub, ...viaCec] : [])].map((d) => d.name);
  return names.length ? `Turning off ${names.join(', ')}` : 'Nothing to turn off';
}
