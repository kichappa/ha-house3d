import { post, call, canCommand } from './bridge.js';
import { hasFixedColour, ledState } from './config.js';

const STORAGE_KEY = 'house-control:state:v1';

export const AC_MODES = ['cool', 'heat', 'dry', 'fan', 'auto'];
export const AC_FANS = ['auto', 'low', 'medium', 'high', 'turbo'];
export const AC_SWINGS = ['swing', 'l1', 'l2', 'l3', 'l4', 'l5', 'off'];

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function defaultLight(cfg) {
  return { on: false, brightness: 0.8, temp: 3000, color: cfg.color || null };
}

// house3d: plain lamps (not plates, not dumb devices) are what "all lights" and scenes' "*" mean.
const isLamp = (cfg) => !cfg.plate && !cfg.dumb && !cfg.device;
// house3d: "critical" devices (a fridge's or a server's plug…) are never switched in bulk.
const bulk = (cfg) => isLamp(cfg) && !cfg.critical;
// house3d: what "Close out" leaves alone whatever it is plugged into: things that must keep running
// (a fridge, a charging bike, a washer mid-cycle) and sensors. "keepOn": true in the plan adds any item.
export const KEEP_ON_TYPES = new Set(['fridge', 'washer', 'dryer', 'appliance', 'bike', 'presence']);

function defaultAC(cfg, outdoor) {
  return {
    on: false, target: 24, mode: 'cool', fan: 'auto', swing: 'swing',
    sleep: false, eco: false, roomTemp: Math.min(outdoor - 2, 27),
    // On but not running right now (a real thermostat says so); never sent to a device.
    idle: false,
  };
}

export function createStore(config) {
  const listeners = new Set();
  const lightCfg = new Map(config.lights.map((l) => [l.id, l]));
  const acCfg = new Map(config.acs.map((a) => [a.id, a]));

  // house3d: roomScenes: the scene last applied to one room only ({ room id: scene id }); `scene` is
  // the one applied to the whole home. systems: { system id: { on } } from av.js (its devices' states).
  const state = { lights: {}, acs: {}, scene: null, roomScenes: {}, systems: {} };
  for (const l of config.lights) state.lights[l.id] = defaultLight(l);
  for (const a of config.acs) state.acs[a.id] = defaultAC(a, config.outdoorTemp);
  // What each real AC can do, as reported by the native side. A simulated AC can do everything.
  const features = {};

  let restored = false;
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (saved && saved.home === config.name) {
      for (const [id, s] of Object.entries(saved.lights || {})) if (state.lights[id]) Object.assign(state.lights[id], s);
      for (const [id, s] of Object.entries(saved.acs || {})) if (state.acs[id]) Object.assign(state.acs[id], s);
      for (const [id, f] of Object.entries(saved.features || {})) if (state.acs[id]) features[id] = f;
      state.scene = saved.scene || null;
      state.roomScenes = saved.roomScenes && typeof saved.roomScenes === 'object' ? saved.roomScenes : {};
      restored = true;
    }
  } catch { /* storage unavailable: start from defaults */ }

  for (const l of config.lights) if (hasFixedColour(l)) Object.assign(state.lights[l.id], ledState(l));

  let saveTimer = 0;
  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ home: config.name, ...state, systems: undefined, features }));
      } catch { /* ignore */ }
    }, 200);
  }

  // A dumb device shows the on/off state of whatever powers it.
  const dumb = config.lights.filter((l) => l.dumb && l.poweredBy);
  // house3d: a TV system's display (the TV in 3D) is lit while anything in the system is on.
  const systemDisplays = (config.systems || []).map((s) => [s.id, s.devices.find((d) => d.kind === 'display' && d.item)?.item || s.items[0]])
    .filter(([, item]) => item && state.lights[item]);
  function mirror() {
    for (const d of dumb) state.lights[d.id].on = Boolean(state.lights[d.poweredBy]?.on);
    for (const [sid, item] of systemDisplays) if (state.systems[sid]) state.lights[item].on = Boolean(state.systems[sid].screen ?? state.systems[sid].on);
  }

  function emit(change) {
    mirror();
    for (const fn of listeners) fn(change);
    if (change.type !== 'tick') {
      persist();
      post('summary', summary());
      // The native shell passes this on to its other views of the same home (the panel
      // and the island each run their own store), which adopt it without re-sending.
      if (!change.adopted) post('state', { lights: state.lights, acs: state.acs, scene: state.scene, roomScenes: state.roomScenes, source: change.source ?? store.source ?? null });
    }
  }

  // One command per device is in flight at a time. Whatever changes meanwhile is merged
  // into a single follow-up, so dragging a slider costs a couple of requests (or infrared
  // key presses) instead of dozens. A change the device refuses is rolled back.
  const COOL_DOWN = { light: 300, ac: 900 };
  const outbox = new Map();

  // house3d: what this view last asked each device for. Until the device reports it (or has had
  // HOLD ms after its last command to do so), Home Assistant's older values - the previous step of
  // a slider drag, the middle of a fade - must not overwrite it, or the control snaps back. When
  // the hold ends, onSettled asks for the device's real state again: a command a cloud device
  // silently dropped then shows as not done instead of looking done forever.
  const HOLD = { light: 2500, ac: 6000 };
  const intent = new Map(); // id -> { want: { key: value }, timer }
  // Devices report back slightly different numbers than were sent (4200 K -> 4201 K, a colour after
  // HSV rounding): close enough counts as confirmed, so the control does not jump when the hold ends.
  const rgbOfHex = (x) => (typeof x === 'string' && /^#[0-9a-f]{6}$/i.test(x) ? [1, 3, 5].map((i) => parseInt(x.slice(i, i + 2), 16)) : null);
  const same = (a, b, key) => {
    if (a === b) return true;
    if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < (key === 'temp' ? 60 : key === 'target' ? 0.5 : 0.015); // K, °, 0-1
    const ra = rgbOfHex(a), rb = rgbOfHex(b);
    return Boolean(ra && rb && ra.every((v, i) => Math.abs(v - rb[i]) <= 8));
  };
  function hold(id, keys) {
    const g = intent.get(id) || { want: {}, timer: 0 };
    Object.assign(g.want, keys);
    clearTimeout(g.timer); g.timer = 0; // held for as long as a command is in flight
    intent.set(id, g);
  }
  function release(kind, id) {
    const g = intent.get(id);
    if (!g) return;
    clearTimeout(g.timer);
    g.timer = setTimeout(() => { if (intent.get(id) === g) intent.delete(id); store.onSettled?.(id); }, HOLD[kind]);
  }
  /** A remote patch minus the keys a local change still owns. */
  function screen(id, patch) {
    const g = intent.get(id);
    if (!g) return patch;
    const out = {};
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in g.want)) out[k] = v;
      else if (same(v, g.want[k], k)) { delete g.want[k]; out[k] = v; } // confirmed by the device
    }
    return out;
  }

  function transmit(kind, id, patch) {
    if (!canCommand()) return Promise.resolve();
    const current = kind === 'light' ? state.lights[id] : state.acs[id];
    const sent = call('command', { kind, id, patch, state: { ...current } });
    // Never let a lost reply block the device for good.
    return Promise.race([sent, new Promise((resolve) => setTimeout(resolve, 20000))]);
  }

  function dispatch(kind, id, patch, before) {
    const slot = outbox.get(id);
    if (slot) {
      slot.pending = { ...slot.pending, ...patch };
      slot.before = { ...before, ...slot.before }; // the oldest value is the one to return to
      return;
    }
    const entry = { pending: null, before: null };
    outbox.set(id, entry);
    run(kind, id, patch, before, entry);
  }

  function run(kind, id, patch, before, entry) {
    const started = performance.now();
    transmit(kind, id, patch)
      .catch((error) => rollback(kind, id, patch, before, entry, error))
      .then(() => setTimeout(() => {
        if (!entry.pending) { outbox.delete(id); release(kind, id); return; }
        const [next, prior] = [entry.pending, entry.before];
        entry.pending = entry.before = null;
        run(kind, id, next, prior, entry);
      }, Math.max(0, COOL_DOWN[kind] - (performance.now() - started))));
  }

  function rollback(kind, id, patch, before, entry, error) {
    const current = kind === 'light' ? state.lights[id] : state.acs[id];
    let any = false;
    for (const key of error.detail?.failed || Object.keys(patch)) {
      if (!(key in patch)) continue;
      // Changed again in the meantime: that follow-up now falls back to the last good value.
      if (entry.pending && key in entry.pending) { entry.before[key] = before[key]; continue; }
      if (current[key] !== patch[key]) continue; // a real device reported something newer
      current[key] = before[key];
      any = true;
    }
    if (any) emit({ type: kind, id, reverted: true });
    store.onDeviceError?.(id, error.message);
  }

  function sanitizeLight(id, patch) {
    const caps = lightCfg.get(id).capabilities;
    const out = {};
    if ('on' in patch) out.on = Boolean(patch.on);
    if ('brightness' in patch && caps.includes('brightness')) out.brightness = clamp(patch.brightness, 0.05, 1);
    if ('temp' in patch && caps.includes('temp')) { out.temp = clamp(patch.temp, 2200, 6500); out.color = null; }
    if ('color' in patch && caps.includes('color')) out.color = patch.color;
    return out;
  }

  function writeLight(id, patch, { remote = false } = {}) {
    const cur = state.lights[id];
    if (!cur) return false;
    const clean = sanitizeLight(id, patch);
    // Only what actually changed is worth sending to the device.
    const diff = Object.fromEntries(Object.entries(clean).filter(([k, v]) => cur[k] !== v));
    // Learned IR power is an estimate. Explicit room/scene commands must reach
    // the blaster even if a handheld remote changed the actual lamp meanwhile.
    if (!remote && lightCfg.get(id).tuya?.sceneSwitch && 'on' in clean) diff.on = clean.on;
    if (!Object.keys(diff).length) return false;
    const before = Object.fromEntries(Object.keys(diff).map((k) => [k, cur[k]]));
    Object.assign(cur, clean);
    if (!remote) { hold(id, diff); dispatch('light', id, diff, before); }
    return true;
  }

  function writeAC(id, patch, { remote = false } = {}) {
    const cur = state.acs[id];
    const cfg = acCfg.get(id);
    if (!cur) return false;
    const clean = { ...patch };
    if ('target' in clean) clean.target = clamp(Math.round(clean.target), cfg.min, cfg.max);
    // Switched on here: running until the thermostat says otherwise at the next poll.
    if (!remote && clean.on === true && !cur.on) clean.idle = false;
    const diff = Object.fromEntries(Object.entries(clean).filter(([k, v]) => cur[k] !== v));
    if (!Object.keys(diff).length) return false;
    const before = Object.fromEntries(Object.keys(diff).map((k) => [k, cur[k]]));
    Object.assign(cur, clean);
    const { roomTemp, idle, ...sendable } = diff;
    if (!remote && Object.keys(sendable).length) { hold(id, sendable); dispatch('ac', id, sendable, before); }
    return true;
  }

  // house3d: a scene applied with a room touches only that room's devices.
  const inRoom = (room, kind) => (id) => !room || (kind === 'lights' ? lightCfg.get(id)?.room : acCfg.get(id)?.room) === room;

  // The devices a scene switches on: named ones, or every one when "*" turns them on.
  function sceneTargets(scene, kind = 'lights', room = null) {
    const rules = scene[kind] || {};
    const all = Object.keys(kind === 'lights' ? state.lights : state.acs).filter(inRoom(room, kind));
    const star = (id) => (kind === 'lights' ? (bulk(lightCfg.get(id)) ? rules['*']?.on : undefined)
      : acCfg.get(id)?.critical ? undefined : rules['*']?.on);
    return all.filter((id) => (rules[id]?.on ?? star(id)) === true);
  }

  // house3d: Close out. Safe to switch off: not critical, not marked keepOn, not something that must keep
  // running; a wall plate or plug only when everything it powers is safe too (a laundry switch is not).
  // A TV system's own items are left to the system (av.js switches every box in it off).
  const systemItems = new Set((config.systems || []).flatMap((s) => s.items));
  function closable(cfg) {
    if (!cfg || cfg.critical || cfg.keepOn || KEEP_ON_TYPES.has(cfg.type)) return false;
    if (cfg.plate) return config.lights.filter((l) => l.poweredBy === cfg.id).every(closable);
    return true;
  }
  // house3d: is the TV this light goes with on? (a system it belongs to, or the one in its room)
  const tvOnFor = (cfg) => (config.systems || []).some((s) => ((s.lights || []).includes(cfg.id) || s.items.includes(cfg.id) || s.room === cfg.room)
    && state.systems[s.id]?.on);

  /** The lights, ACs and TV systems Close out turns off in a room (null: the whole home). */
  function closeOutTargets(room = null) {
    const lights = config.lights.filter((l) => (!room || l.room === room) && !l.dumb && !systemItems.has(l.id) && closable(l)).map((l) => l.id);
    // a thermostat runs the whole home (and keeps pipes from freezing): Close out leaves it alone
    const acs = config.acs.filter((a) => (!room || a.room === room) && !a.critical && !a.keepOn && a.type !== 'thermostat').map((a) => a.id);
    const systems = (config.systems || []).filter((s) => !room || s.room === room).map((s) => s.id);
    return { lights, acs, systems };
  }

  function summary() {
    const lights = Object.entries(state.lights).filter(([id]) => isLamp(lightCfg.get(id))).map(([, l]) => l);
    const acs = Object.entries(state.acs).filter(([, a]) => a.on);
    return {
      lightsOn: lights.filter((l) => l.on).length,
      lightsTotal: lights.length,
      acOn: acs.length,
      acTarget: acs.length ? acs[0][1].target : null,
      acMode: acs.length ? acs[0][1].mode : null,
    };
  }

  const store = {
    state,
    config,
    restored,
    lightCfg,
    acCfg,
    summary,
    /** Set by the UI: called with (device id, message) when a real device refuses a change. */
    onDeviceError: null,
    /** Who is changing things right now when it is not the person at this screen ("ChatGPT"…). */
    source: null,

    /** What the panel may offer for this AC: modes, fan speeds, and the optional extras. */
    acFeatures(id) {
      return features[id] || { modes: AC_MODES, fans: AC_FANS, sleep: true, eco: true, swing: true };
    },

    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },

    setLight(id, patch) {
      const cfg = lightCfg.get(id);
      // A dumb device has no switch of its own: its power source is switched instead.
      if (cfg?.dumb) {
        if (cfg.poweredBy && 'on' in patch) store.setLight(cfg.poweredBy, { on: patch.on });
        return;
      }
      if (writeLight(id, patch)) { state.scene = null; delete state.roomScenes[cfg.room]; emit({ type: 'light', id }); }
    },
    toggleLight(id) { store.setLight(id, { on: !state.lights[id].on }); },

    setAllLights(on) {
      let any = false;
      for (const id of Object.keys(state.lights)) if (bulk(lightCfg.get(id))) any = writeLight(id, { on }) || any;
      if (any) { state.scene = null; state.roomScenes = {}; emit({ type: 'bulk' }); }
    },

    setAC(id, patch) {
      if (writeAC(id, patch)) emit({ type: 'ac', id });
    },

    closable,
    closeOutTargets,

    /** True while a scene is in force: an on/off scene while any lamp it turns on is lit. house3d: with
     *  a room, in that room (its own scene, else the whole home's); Close out while nothing it would
     *  switch off is on. */
    sceneActive(sceneId, room = null) {
      const scene = config.scenes.find((s) => s.id === sceneId);
      if (scene?.closeOut) {
        const t = closeOutTargets(room);
        return !t.lights.some((id) => state.lights[id]?.on) && !t.acs.some((id) => state.acs[id]?.on)
          && !t.systems.some((id) => state.systems[id]?.on);
      }
      if (!scene?.toggle) return (room ? state.roomScenes[room] ?? state.scene : state.scene) === sceneId;
      return sceneTargets(scene, 'lights', room).some((id) => state.lights[id]?.on);
    },

    /** house3d: { room } applies it to that room only; without one, to the whole home. */
    applyScene(sceneId, { room = null } = {}) {
      const scene = config.scenes.find((s) => s.id === sceneId);
      if (!scene) return;
      const here = (fn) => { if (room) state.roomScenes[room] = fn; else { state.scene = fn; state.roomScenes = {}; } };
      if (scene.closeOut) {
        const t = closeOutTargets(room);
        for (const id of t.lights) writeLight(id, { on: false });
        for (const id of t.acs) writeAC(id, { on: false });
        if (room) { state.scene = null; delete state.roomScenes[room]; } else { state.scene = null; state.roomScenes = {}; }
        emit({ type: 'bulk', scene: sceneId });
        // the TV systems are switched off by whoever drives them (the panel, through av.js)
        store.onCloseOut?.(t.systems.filter((id) => state.systems[id]?.on !== false), room);
        return;
      }
      // An on/off scene ("Living room") a second time turns its lamps (and ACs) off again.
      if (scene.toggle && store.sceneActive(sceneId, room)) {
        for (const id of sceneTargets(scene, 'lights', room)) writeLight(id, { on: false });
        for (const id of sceneTargets(scene, 'acs', room)) writeAC(id, { on: false });
        if (room) { if (state.roomScenes[room] === sceneId) delete state.roomScenes[room]; } else if (state.scene === sceneId) state.scene = null;
        emit({ type: 'bulk' });
        return;
      }
      const following = [];
      for (const id of Object.keys(state.lights).filter(inRoom(room, 'lights'))) {
        const cfg = lightCfg.get(id);
        if (cfg.dumb) continue;
        // house3d: a light that can follow the TV picture (an LED strip mirroring it): a TV scene ("followTv",
        // Movie) switches it on and to following; any other scene leaves it to the picture while its TV is on,
        // and treats it like the room's other lights while the TV is off.
        if (cfg.follow) {
          if (scene.followTv) { following.push(cfg); writeLight(id, { on: true }); continue; }
          if (tvOnFor(cfg)) continue;
        }
        const patch = { ...(bulk(lightCfg.get(id)) ? scene.lights['*'] || {} : {}), ...(scene.lights[id] || {}) };
        // A scene that sets a white temperature should not be overridden by a stale colour.
        if (!('color' in patch) && 'temp' in patch) patch.color = null;
        writeLight(id, patch);
      }
      for (const id of Object.keys(state.acs).filter(inRoom(room, 'acs'))) {
        const patch = { ...(acCfg.get(id).critical ? {} : scene.acs['*'] || {}), ...(scene.acs[id] || {}) };
        if (Object.keys(patch).length) writeAC(id, patch);
      }
      if (room) state.scene = null;
      here(sceneId);
      emit({ type: 'bulk', scene: sceneId });
      if (following.length) store.onFollow?.(following);
    },

    /** house3d: what av.js found each TV system doing: { system id: { on, source } }. */
    setSystems(next) {
      if (JSON.stringify(next) === JSON.stringify(state.systems)) return;
      state.systems = next;
      emit({ type: 'bulk', remote: true, adopted: true });
    },
    /** house3d: called with (system ids, room) when Close out wants TV systems off. */
    onCloseOut: null,
    /** house3d: called with the light configs a TV scene sets to follow the picture (their `follow` switch goes on). */
    onFollow: null,

    /** Reports the state again, for a view that has only just started. */
    share() { post('state', { lights: state.lights, acs: state.acs, scene: state.scene, roomScenes: state.roomScenes }); },

    // The state of another view of this home (see emit). Nothing goes to the devices:
    // the view where the change was made has already sent it.
    adopt(other) {
      let any = false;
      for (const [id, s] of Object.entries(other.lights || {})) any = writeLight(id, s, { remote: true }) || any;
      for (const [id, s] of Object.entries(other.acs || {})) any = writeAC(id, s, { remote: true }) || any;
      const scene = other.scene ?? null;
      if (scene !== state.scene) { state.scene = scene; any = true; }
      const rs = other.roomScenes || {};
      if (JSON.stringify(rs) !== JSON.stringify(state.roomScenes)) { state.roomScenes = { ...rs }; any = true; }
      if (any) emit({ type: 'bulk', remote: true, adopted: true, source: other.source || null });
    },

    // State reported by real devices (native provider). Never echoed back as a command.
    applyRemote(update) {
      let any = false;
      for (const [id, patch] of Object.entries(update.lights || {})) any = writeLight(id, screen(id, patch), { remote: true }) || any;
      for (const [id, patch] of Object.entries(update.acs || {})) any = writeAC(id, screen(id, patch), { remote: true }) || any;
      for (const [id, f] of Object.entries(update.features || {})) {
        if (!state.acs[id] || JSON.stringify(features[id]) === JSON.stringify(f)) continue;
        features[id] = f;
        any = true;
      }
      if (any) emit({ type: 'bulk', remote: true });
    },
  };

  // Without real sensors the room temperature is simulated: it drifts towards the
  // set-point while an AC runs and back towards the outdoor-ish ambient when it is off.
  setInterval(() => {
    let any = false;
    for (const [id, a] of Object.entries(state.acs)) {
      const cfg = acCfg.get(id);
      if (cfg.tuya?.sensorId || cfg.sensor?.id || cfg.link?.id) continue; // a real sensor or unit reports this room
      const ambient = Math.min(config.outdoorTemp - 2, 27);
      const goal = a.on && a.mode !== 'fan' ? a.target : ambient;
      const step = a.on ? 0.2 : 0.1;
      const next = Math.abs(goal - a.roomTemp) <= step ? goal : a.roomTemp + Math.sign(goal - a.roomTemp) * step;
      if (next !== a.roomTemp) { a.roomTemp = Math.round(next * 10) / 10; any = true; }
    }
    if (any) { for (const fn of listeners) fn({ type: 'tick' }); persist(); }
  }, 3000);

  return store;
}
