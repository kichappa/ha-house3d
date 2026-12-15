import { loadStoredPlan } from './ha.js';

// Loads and normalises a floor plan ("home.json"). Everything the 3D scene and the UI
// know about the apartment comes from this one document, so swapping the file swaps the home.

const LIGHT_TYPES = ['ceiling', 'pendant', 'spots', 'floor', 'table', 'strip',
  'switch', 'outlet', 'ceilingFan', 'fan', 'tv', 'soundbar', 'speaker', 'appliance', 'washer', 'dryer', 'fridge', 'presence', 'bike', 'floorFan'];
// house3d: wall plates (a smart or plain wall switch, a smart plug / outlet) and "dumb" devices
// (no smart chip of their own: a ceiling fan, a TV, a plain lamp...). A dumb device names the
// plate (or smart plug) that powers it in "poweredBy"; it shows that plate's on/off state, and
// tapping it in 3D highlights that plate.
export const PLATE_TYPES = ['switch', 'outlet'];
// house3d: lamps whose colour Home Assistant cannot change show a fixed "led" colour in 3D:
// a number = white of that warmth (Kelvin), a "#rrggbb" string = that colour. Default 3000 K.
export const LED_TYPES = ['ceiling', 'pendant', 'spots', 'floor', 'table', 'strip', 'ceilingFan'];
export const hasFixedColour = (l) => LED_TYPES.includes(l.type) && !(l.type === 'ceilingFan' && l.hasLight === false)
  && !(l.capabilities || []).some((c) => c === 'color' || c === 'temp');
export const ledState = (l) => (typeof l.led === 'string' && /^#[0-9a-f]{6}$/i.test(l.led)
  ? { color: l.led } : { temp: Number.isFinite(l.led) ? Math.min(6500, Math.max(2200, l.led)) : 3000, color: null });
export const DEVICE_TYPES = ['ceilingFan', 'fan', 'tv', 'soundbar', 'speaker', 'appliance', 'washer', 'dryer', 'fridge', 'presence', 'bike', 'floorFan'];
const PLATE_Y = { switch: 1.2, outlet: 0.3 };

// house3d: furniture tops (metres, matching three/furniture.js) that small devices stand on.
const SURFACE_TOP = {
  coffeeTable: 0.4, tv: 0.46, tvStand: 0.46, nightstand: 0.5, sideboard: 0.76, desk: 0.76, diningSet: 0.76,
  dresser: 0.84, vanity: 0.86, kitchen: 0.9, island: 0.93, fridge: 1.92,
  bookshelf: (f) => f.height ?? 1.8, wardrobe: (f) => f.height ?? 2.1,
};
const SURFACE_SIZE = { coffeeTable: 0.58, tv: 0.4, tvStand: 0.4, nightstand: 0.4, sideboard: 0.42, desk: 0.65, diningSet: 1.0,
  dresser: 0.45, vanity: 0.5, kitchen: 0.62, island: 0.86, fridge: 0.68, bookshelf: 0.32, wardrobe: 0.6 };
const SURFACE_W = { nightstand: 0.46, fridge: 0.7, coffeeTable: 1.1, tv: 1.7, tvStand: 1.5, sideboard: 1.6, desk: 1.4,
  diningSet: 1.8, dresser: 1.3, vanity: 1, kitchen: 3, island: 2, bookshelf: 1, wardrobe: 1.6 };
// Devices that rest on a surface, and how high their own "y" sits above it.
export const RESTING = { presence: () => 0.025, soundbar: () => 0.035, tv: (l) => 0.03 + (l.length ?? 1.25) * 0.29, table: () => 0, appliance: () => 0, speaker: () => 0.1, floorFan: () => 0 };

/** The highest furniture top under a point: { type, top } or null. Rotated footprints count. */
export function surfaceUnder([px, pz], furniture = [], level = null) {
  let best = null;
  for (const f of furniture) {
    if (!(f.type in SURFACE_TOP) || !Array.isArray(f.pos) || (level && f.level && f.level !== level)) continue;
    const w = (f.width ?? SURFACE_W[f.type]) + 0.04;
    const d = SURFACE_SIZE[f.type] + 0.04;
    const t = ((f.rot || 0) * Math.PI) / 180;
    const dx = px - f.pos[0];
    const dz = pz - f.pos[1];
    const lx = dx * Math.cos(t) - dz * Math.sin(t);
    const lz = dx * Math.sin(t) + dz * Math.cos(t);
    if (Math.abs(lx) > w / 2 || Math.abs(lz) > d / 2) continue;
    const top = typeof SURFACE_TOP[f.type] === 'function' ? SURFACE_TOP[f.type](f) : SURFACE_TOP[f.type];
    if (!best || top > best.top) best = { type: f.type, top };
  }
  return best;
}

// The wall of a room nearest to a point: where a plate goes, and which way it faces. Only the
// room's real walls count: its outline as one shape (edges between its own parts are not walls)
// minus "open" edges and doors.
function snapToWall([px, pz], parts, openings = []) {
  const inside = (x, z) => parts.some((r) => x > r.x && x < r.x + r.w && z > r.z && z < r.z + r.d);
  const gap = (x, z) => openings.some((o) => (o.type === 'open' || o.type === 'door')
    && x >= Math.min(o.from[0], o.to[0]) - 0.01 && x <= Math.max(o.from[0], o.to[0]) + 0.01
    && z >= Math.min(o.from[1], o.to[1]) - 0.01 && z <= Math.max(o.from[1], o.to[1]) + 0.01);
  let best = null;
  const STEP = 0.05;
  for (const r of parts) {
    // [start, end, fixed coordinate, axis, outward normal, rot facing into the room]
    const edges = [
      [r.x, r.x + r.w, r.z, 'x', [0, -1], 0], [r.x, r.x + r.w, r.z + r.d, 'x', [0, 1], 180],
      [r.z, r.z + r.d, r.x, 'z', [-1, 0], 90], [r.z, r.z + r.d, r.x + r.w, 'z', [1, 0], -90],
    ];
    for (const [a0, a1, c, axis, [nx, nz], rot] of edges) {
      for (let t = a0 + 0.1; t <= a1 - 0.1 + 1e-6; t += STEP) {
        const [x, z] = axis === 'x' ? [t, c] : [c, t];
        if (inside(x + nx * 0.06, z + nz * 0.06) || gap(x, z)) continue; // not a wall here
        const d = Math.hypot(px - x, pz - z);
        if (!best || d < best.d) best = { d, pos: [Math.round(x * 1000) / 1000, Math.round(z * 1000) / 1000], rot };
      }
    }
  }
  return best;
}
const WALLS = ['north', 'south', 'east', 'west'];

export class ConfigError extends Error {}

export const LIGHT_KINDS = LIGHT_TYPES;

// A lamp or an AC is real when it is linked to a device of a connected platform:
// `link: { service, id }` (Home Assistant, Philips Hue, Apple Home) or, for Smart Life,
// `tuya: { deviceId }`. An AC's `sensor: { service, id }` is a thermometer for its room.
export const LINK_FIELDS = ['tuya', 'link', 'sensor'];

export function linkOf(d) {
  if (d?.link?.service && d.link.id) return { service: d.link.service, id: d.link.id };
  if (d?.tuya?.deviceId) return { service: 'smartlife', id: d.tuya.deviceId };
  return null;
}

export const isLinked = (d) => Boolean(linkOf(d));

/** The platforms House Control can link to, in the order the editor lists them. */
export const SERVICES = {
  smartlife: { name: 'Smart Life', short: 'Smart Life' },
  homeassistant: { name: 'Home Assistant', short: 'Home Assistant' },
  hue: { name: 'Philips Hue', short: 'Hue' },
  homekit: { name: 'Apple Home', short: 'Apple Home' },
};
export const FLOOR_KINDS = ['oak', 'walnut', 'tile', 'stone'];

// A home on several floors lists them in "levels", lowest first: [{ id, name, wallHeight? }].
// Rooms, furniture and openings say which one they are on with "level"; lamps and ACs are on
// their room's. Without "levels" (or without "level" on an item) everything is on the first.
export const SLAB = 0.3; // thickness of the floor between two levels, metres

export function levelsOf(raw) {
  const list = Array.isArray(raw?.levels) ? raw.levels.filter((l) => l && typeof l.id === 'string' && l.id) : [];
  return list.length ? list : [{ id: 'main', name: 'Ground floor' }];
}

// The plan exactly as written on disk (the editor works on this form).
export async function loadRawConfig() {
  const boot = window.__HOUSE_BOOT__;
  if (boot?.config) return boot.config;
  // house3d: the plan saved in Home Assistant wins over the bundled one (unless ?plan= asks).
  if (!new URLSearchParams(location.search).get('plan')) {
    const stored = await loadStoredPlan();
    if (stored) return stored;
  }
  const plan = (boot?.plan !== 'custom' && boot?.plan) || new URLSearchParams(location.search).get('plan') || 'demo';
  const res = await fetch(`./plans/${plan}.json`, { cache: 'no-cache' }); // HA serves /local with a 31-day cache
  if (!res.ok) throw new ConfigError(`Plan "${plan}" not found (HTTP ${res.status})`);
  try {
    return await res.json();
  } catch (e) {
    throw new ConfigError(`Plan "${plan}" is not valid JSON: ${e.message}`);
  }
}

export async function loadConfig() {
  return normalize(await loadRawConfig());
}

function need(cond, msg) {
  if (!cond) throw new ConfigError(msg);
}

const isPoint = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);

export function normalize(raw) {
  need(raw && typeof raw === 'object', 'Plan must be a JSON object');
  need(Array.isArray(raw.rooms) && raw.rooms.length > 0, 'Plan needs at least one room in "rooms"');

  const ids = new Set();
  const unique = (id, what) => {
    need(typeof id === 'string' && id, `${what} is missing an "id"`);
    need(!ids.has(id), `Duplicate id "${id}"`);
    ids.add(id);
  };

  const wallHeight = raw.wallHeight ?? 2.6;
  const levelIds = new Set();
  let elevation = 0;
  const levels = levelsOf(raw).map((l) => {
    need(!levelIds.has(l.id), `Duplicate floor id "${l.id}"`);
    levelIds.add(l.id);
    const H = Number.isFinite(l.wallHeight) && l.wallHeight > 0 ? l.wallHeight : wallHeight;
    const level = { id: l.id, name: l.name || l.id, wallHeight: H, elevation };
    elevation += H + SLAB;
    return level;
  });
  const ground = levels[0].id;
  const levelOf = (item, what) => {
    if (item.level == null) return ground;
    need(levelIds.has(item.level), `${what} is on unknown floor "${item.level}"`);
    return item.level;
  };

  // house3d: an L-shaped (or any non-rectangular) room is its main rectangle plus "parts":
  // rooms with "partOf": "<main room id>". A part is drawn as floor of the main room, no wall
  // is drawn between the two, and lights use the main room's id. `rooms` has one entry per
  // main room (its bounding box); `roomParts` has every rectangle with its main room's id.
  const roomParts = [];
  const rawRooms = raw.rooms.map((r) => {
    unique(r.id, 'A room');
    need(Array.isArray(r.rect) && r.rect.length === 4 && r.rect.every(Number.isFinite),
      `Room "${r.id}" needs "rect": [x, z, width, depth]`);
    const [x, z, w, d] = r.rect;
    need(w > 0 && d > 0, `Room "${r.id}" has an empty rect`);
    return { id: r.id, partOf: r.partOf || null, name: r.name || r.id, x, z, w, d,
      floor: r.floor || 'oak', level: levelOf(r, `Room "${r.id}"`), hidden: r.hidden === true, active: r.active !== false,
      showHuman: r.showHuman !== false };
  });
  const mains = new Map(rawRooms.filter((r) => !r.partOf).map((r) => [r.id, r]));
  for (const r of rawRooms) {
    const main = r.partOf ? mains.get(r.partOf) : r;
    need(main, `Room "${r.id}" is part of unknown room "${r.partOf}"`);
    roomParts.push({ id: main.id, part: r.id, name: main.name, x: r.x, z: r.z, w: r.w, d: r.d,
      floor: r.partOf ? main.floor : r.floor, level: main.level, active: main.active });
  }
  const rooms = [...mains.values()].map((m) => {
    const ps = roomParts.filter((p) => p.id === m.id);
    const minX = Math.min(...ps.map((p) => p.x));
    const minZ = Math.min(...ps.map((p) => p.z));
    const maxX = Math.max(...ps.map((p) => p.x + p.w));
    const maxZ = Math.max(...ps.map((p) => p.z + p.d));
    return { id: m.id, name: m.name, x: minX, z: minZ, w: maxX - minX, d: maxZ - minZ, floor: m.floor, level: m.level, hidden: m.hidden,
      active: m.active, showHuman: m.showHuman };
  });
  const roomIds = new Set(rooms.map((r) => r.id));
  const mainOf = new Map(rawRooms.map((r) => [r.id, r.partOf || r.id])); // a part's lamps belong to its main room
  const roomLevel = new Map(rooms.map((r) => [r.id, r.level]));

  const openings = (raw.openings || []).map((o, i) => {
    need(isPoint(o.from) && isPoint(o.to), `Opening #${i + 1} needs "from" and "to" points`);
    need(o.from[0] === o.to[0] || o.from[1] === o.to[1], `Opening #${i + 1} must be axis-aligned`);
    return { type: o.type || 'door', from: o.from, to: o.to, sill: o.sill ?? 0.85, head: o.head ?? 2.1, level: levelOf(o, `Opening #${i + 1}`) };
  });

  const lights = (raw.lights || []).map((l0) => {
    const l = { ...l0, room: mainOf.get(l0.room) ?? l0.room };
    unique(l.id, 'A light');
    need(roomIds.has(l.room), `Light "${l.id}" refers to unknown room "${l.room}"`);
    need(LIGHT_TYPES.includes(l.type), `Light "${l.id}" has unknown type "${l.type}" (use ${LIGHT_TYPES.join(', ')})`);
    need(isPoint(l.pos), `Light "${l.id}" needs "pos": [x, z]`);
    return {
      ...l,
      name: l.name || l.id,
      rot: l.rot || 0,
      capabilities: l.capabilities || [], // plain smart plugs: on/off only
      level: roomLevel.get(l.room),
      ...house3dKind(l),
    };
  });
  // Dumb devices must name a real plate or lamp as their power source.
  const lightIds = new Set(lights.map((l) => l.id));
  for (const l of lights) {
    need(!l.poweredBy || lightIds.has(l.poweredBy), `"${l.id}" is powered by unknown "${l.poweredBy}"`);
    need(l.poweredBy !== l.id, `"${l.id}" cannot power itself`);
  }

  // house3d: what a light entry really is (lamp, wall plate or dumb device), and where a plate sits.
  function house3dKind(l) {
    const plate = PLATE_TYPES.includes(l.type);
    const linked = Boolean(l.link?.id || l.tuya?.deviceId);
    const out = { plate, dumb: !plate && !linked && (Boolean(l.poweredBy) || DEVICE_TYPES.includes(l.type)),
      device: DEVICE_TYPES.includes(l.type), poweredBy: l.poweredBy || null };
    if (plate) {
      out.capabilities = [];
      const at = snapToWall(l.pos, roomParts.filter((r) => r.id === l.room), openings);
      if (at && at.d < 0.6) { out.pos = at.pos; out.rot = at.rot; }
      out.y = l.y ?? PLATE_Y[l.type];
    }
    if (out.dumb || out.device) out.capabilities = [];
    if (l.type === 'tv') out.color = l.color || '#7fb0ff';
    if (l.type === 'washer') out.color = l.color || '#9cc8ff';   // running: a cool-lit drum
    if (l.type === 'dryer') out.color = l.color || '#ffb27a';    // running: a warm one
    if (l.type === 'bike') out.color = l.color || '#5dff9a';     // charging: the battery's LEDs
    // Standing on furniture: sit on its top (unless the plan says "ySnap": false).
    if (RESTING[l.type] && l.ySnap !== false) {
      const s = surfaceUnder(l.pos, raw.furniture || [], l.level);
      if (s) { out.surface = s; out.y = Math.round((s.top + RESTING[l.type](l)) * 1000) / 1000; }
    }
    return out;
  }

  const acs = (raw.acs || []).map((a0) => {
    const a = { ...a0, room: mainOf.get(a0.room) ?? a0.room };
    unique(a.id, 'An AC');
    need(roomIds.has(a.room), `AC "${a.id}" refers to unknown room "${a.room}"`);
    need(isPoint(a.pos), `AC "${a.id}" needs "pos": [x, z]`);
    need(WALLS.includes(a.wall), `AC "${a.id}" needs "wall": one of ${WALLS.join(', ')}`);
    return { ...a, name: a.name || a.id, type: a.type === 'thermostat' ? 'thermostat' : 'ac', y: a.y ?? (a.type === 'thermostat' ? 1.5 : 2.2),
      min: a.min ?? 16, max: a.max ?? 30, level: roomLevel.get(a.room) };
  });

  // house3d: "closeOut": true = a "Close out" scene: everything safe to turn off in the room (or the
  // whole home) goes off, TV systems included; see store.closable for what counts as safe.
  const scenes = (raw.scenes || []).map((s) => {
    need(typeof s.id === 'string' && s.id, 'A scene is missing an "id"');
    return { id: s.id, name: s.name || s.id, icon: s.icon || 'sun', lights: s.lights || {}, acs: s.acs || {}, toggle: s.toggle === true,
      closeOut: s.closeOut === true, followTv: s.followTv === true };
  });

  const systems = normalizeSystems(raw.systems, roomIds, mainOf, new Set(lights.map((l) => l.id)));
  // house3d: the dashboard's tile arrangement: { order: { room id: [tile keys] }, width: { tile key: 'full' | 'half' } }
  // (tile key: a light's or AC's id, or "system:<id>"), set with Arrange in the list's head
  const tiles = { order: {}, width: {} };
  for (const [r, keys] of Object.entries(raw.tiles?.order || {})) if (Array.isArray(keys)) tiles.order[mainOf.get(r) ?? r] = keys.filter((k) => typeof k === 'string');
  for (const [k, w] of Object.entries(raw.tiles?.width || {})) if (w === 'full' || w === 'half') tiles.width[k] = w;

  const furniture = (raw.furniture || []).map((f, i) => {
    const level = levelOf(f, `Furniture #${i + 1}`);
    // Stairs climb to the floor above unless told otherwise.
    const H = levels.find((l) => l.id === level).wallHeight;
    return f.type === 'stairs' && f.height == null ? { ...f, level, height: H + SLAB } : { ...f, level };
  });

  const box = (rs) => ({
    minX: Math.min(...rs.map((r) => r.x)),
    minZ: Math.min(...rs.map((r) => r.z)),
    maxX: Math.max(...rs.map((r) => r.x + r.w)),
    maxZ: Math.max(...rs.map((r) => r.z + r.d)),
  });
  // A floor with no rooms yet borrows the outline of the whole home.
  const all = box(rooms);
  for (const l of levels) {
    const own = rooms.filter((r) => r.level === l.id);
    l.bounds = own.length ? box(own) : all;
  }

  return {
    name: raw.name || 'Home',
    wallHeight,
    interiorWallHeight: raw.interiorWallHeight ?? 1.25,
    camera: { azimuth: raw.camera?.azimuth ?? 34, elevation: raw.camera?.elevation ?? 47 },
    outdoorTemp: raw.outdoorTemp ?? 27,
    north: Number.isFinite(raw.north) ? raw.north : 0, // house3d: true north, ° clockwise from the plan's up
    levels,
    rooms,
    roomParts,
    openings,
    furniture,
    lights,
    acs,
    scenes,
    systems,
    tiles,
    bounds: all,
  };
}

// ---------- house3d: AV systems (a TV, the soundbar it goes through, the boxes plugged into them) ----------
//
// "systems": [{ id, name, room, items: [plan item ids drawn as part of it], lights: [lamps that go with it], defaultSource,
//   devices: [{ id, name, kind, entity, adb, remote, inputs, sources: { port: source name }, power, hub, item }],
//   links: [{ from: device id, to: device id, port }] }]
// A link is one HDMI cable: `from`'s output into input `port` (1-based) of `to`. A device has one
// output. power: how "turn the system off" reaches it: "auto" (its Home Assistant entity when that
// can switch it off, else HDMI-CEC), "entity", "cec" (the standby signal a hub broadcasts) or "none"
// (left on: a PC that is also a server). hub: a streamer that broadcasts CEC standby to every HDMI
// device when it goes to sleep (Android TV with power_control_mode = broadcast), driven over ADB.

export const AV_KINDS = {
  display: { name: 'TV or display', icon: 'tv', inputs: 4 },
  audio: { name: 'Soundbar or receiver', icon: 'soundbar', inputs: 2 },
  streamer: { name: 'Streamer', icon: 'cast', inputs: 0 },
  console: { name: 'Game console', icon: 'gamepad', inputs: 0 },
  pc: { name: 'Computer', icon: 'laptop', inputs: 0 },
  other: { name: 'Other HDMI device', icon: 'cable', inputs: 0 },
};
export const AV_POWER = ['auto', 'entity', 'cec', 'none'];
// The sections of a TV system's panel, in their default order; "panel" (order) and "panelHidden" change it.
export const AV_PANEL = [
  // named as the panel's own section headings
  ['remote', 'Remote'], ['watch', 'Watch'], ['lights', 'Lights'], ['playback', 'Playback'],
  ['picture', 'Backlight from the picture'], ['inputs', 'Input and sound mode'], ['devices', 'In this system'],
];

function normalizeSystems(list, roomIds, mainOf, itemIds) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  return list.filter((s) => s && typeof s.id === 'string' && s.id).map((s) => {
    need(!seen.has(s.id), `Duplicate system id "${s.id}"`);
    seen.add(s.id);
    const room = mainOf.get(s.room) ?? s.room;
    need(roomIds.has(room), `System "${s.id}" refers to unknown room "${s.room}"`);
    const devIds = new Set();
    const devices = (Array.isArray(s.devices) ? s.devices : []).filter((d) => d && typeof d.id === 'string' && d.id).map((d) => {
      need(!devIds.has(d.id), `System "${s.id}" has two devices "${d.id}"`);
      devIds.add(d.id);
      const kind = AV_KINDS[d.kind] ? d.kind : 'other';
      const inputs = Number.isInteger(d.inputs) && d.inputs >= 0 && d.inputs <= 12 ? d.inputs : AV_KINDS[kind].inputs;
      const str = (v) => (typeof v === 'string' && v ? v : null);
      return { id: d.id, name: str(d.name) || d.id, kind, entity: str(d.entity), adb: str(d.adb), remote: str(d.remote), inputs,
        sources: d.sources && typeof d.sources === 'object' ? d.sources : {}, power: AV_POWER.includes(d.power) ? d.power : 'auto',
        ownSources: Array.isArray(d.ownSources) ? d.ownSources.filter((x) => typeof x === 'string') : null, // its own inputs under "Watch"; null: Bluetooth
        hub: d.hub === true, item: itemIds.has(d.item) ? d.item : null, state: d.state !== false };
    });
    const byId = new Map(devices.map((d) => [d.id, d]));
    const taken = new Set();
    const outs = new Set();
    const links = (Array.isArray(s.links) ? s.links : []).filter((l) => {
      const to = byId.get(l?.to);
      // a dropped link (a device that is gone, a port that is not there) is ignored, not an error
      if (!byId.has(l?.from) || !to || l.from === l.to || !Number.isInteger(l.port) || l.port < 1 || l.port > to.inputs) return false;
      const key = `${l.to}:${l.port}`;
      if (taken.has(key) || outs.has(l.from)) return false;
      taken.add(key); outs.add(l.from);
      return true;
    }).map((l) => ({ from: l.from, to: l.to, port: l.port }));
    const items = (Array.isArray(s.items) ? s.items : []).filter((id) => itemIds.has(id));
    for (const d of devices) if (d.item && !items.includes(d.item)) items.push(d.item);
    // lights that go with the TV (an LED strip mirroring the picture, a backlight): controlled from its panel
    const lights = (Array.isArray(s.lights) ? s.lights : []).filter((id) => itemIds.has(id) && !items.includes(id));
    const known = AV_PANEL.map(([id]) => id);
    const panel = [...new Set((Array.isArray(s.panel) ? s.panel : []).filter((x) => known.includes(x))), ...known];
    const panelHidden = (Array.isArray(s.panelHidden) ? s.panelHidden : []).filter((x) => known.includes(x));
    return { id: s.id, name: typeof s.name === 'string' && s.name ? s.name : 'TV', room, items, lights, devices, links,
      defaultSource: byId.has(s.defaultSource) ? s.defaultSource : null, panel: [...new Set(panel)], panelHidden };
  });
}
