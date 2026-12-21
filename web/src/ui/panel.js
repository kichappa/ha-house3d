// The control panel that lives in the menu bar popover: header, scenes, rooms,
// device tiles and the detail sheets for a light or an AC.
import * as THREE from 'three';
import { h, clamp, createSlider, createColorPad, openMenu } from './dom.js';
import { icon } from './icons.js';
import { lightColor } from '../three/lights.js';
import { MODE_COLORS } from '../three/ac.js';
import { AC_SWINGS } from '../store.js';
import { haptic, isPhone } from '../bridge.js';
import { isLinked, loadRawConfig } from '../config.js';
import { entityState, mediaCall, serviceCall, deviceModel, getHass, saveStoredPlan } from '../ha.js';
import { shortLeft, longLeft, spoken } from '../timers.js';
import { kioskWanted } from '../kiosk.js';
import { layoutPin, setLayoutPin, gfx, setGfx, resetGfx, GFX_PRESETS, gfxCustomised, applyUiPrefs } from '../prefs.js';
import { createAvUi } from './av-ui.js';
import { QUALITY } from '../three/quality.js';

const MODE_LABEL = { cool: 'Cool', heat: 'Heat', dry: 'Dry', fan: 'Fan', auto: 'Auto' };
const FAN_LABEL = { auto: 'Auto', low: 'Low', medium: 'Medium', high: 'High', turbo: 'Turbo' };
const SWING_LABEL = { swing: 'Swing', l1: 'L1', l2: 'L2', l3: 'L3', l4: 'L4', l5: 'L5', off: 'Off' };
const SWATCHES = ['#ff5a4f', '#ff9a3c', '#ffd84a', '#5fe08a', '#42d6e8', '#4f8dff', '#8b5cff', '#ff5fc4'];

const TEMP_GRADIENT = 'linear-gradient(90deg, #2f7df6 0%, #58b4f5 34%, #f3e2c0 62%, #f6a54a 82%, #f0762c 100%)';
const DIM_GRADIENT = 'linear-gradient(90deg, #4a4f5e 0%, #b9a98c 45%, #ffe2b0 100%)';
const KELVIN_GRADIENT = 'linear-gradient(90deg, #ff9438 0%, #ffbd7a 30%, #ffe2c2 62%, #dfe9ff 100%)';

const NAVY = new THREE.Color('#17274f');
const tmp = new THREE.Color();
const css = (c) => `#${c.getHexString()}`;

function lightStatus(cfg, s) {
  if (cfg.type === 'bike') return s.on ? 'Charging' : 'Not charging'; // house3d: its charger's plug
  if (!s.on) return 'Off';
  // house3d: a ceiling fan runs only what its pull-strings leave on
  if (cfg.type === 'ceilingFan') {
    const light = cfg.hasLight !== false && cfg.lightString !== 'off';
    const fan = cfg.fanString !== 'off';
    return light && fan ? 'On · light and fan' : light ? 'On · light only' : fan ? 'On · fan only' : 'On · strings off';
  }
  return cfg.capabilities.includes('brightness') ? `${Math.round(s.brightness * 100)}%` : 'On';
}

function acTemperatureColor(target, cfg) {
  const t = clamp((target - cfg.min) / (cfg.max - cfg.min), 0, 1);
  return tmp.set('#1c4fc0').lerp(new THREE.Color('#8a3d12'), t).clone();
}

export function createPanel(root, config, store, { onFocus, onMenu }) {
  const { state } = store;
  const ui = { room: 'all', sheet: null, level: config.levels[0].id };
  let world = null;
  const roomName = new Map(config.rooms.map((r) => [r.id, r.name]));
  const lamps = config.lights.filter((l) => !l.plate && !l.dumb && !l.device); // what "lights on" counts
  // house3d: auto-off timers: where each item's timer comes from, and which are counting down now
  let timerSources = new Map();
  let timers = new Map();
  const groupUpdaters = [];
  // A group is switched in Home Assistant as one, unless it holds a critical device: then every
  // other member is switched on its own and the critical one is left alone.
  function switchGroup(g, on) {
    const critical = g.members.filter((m) => store.lightCfg.get(m)?.critical);
    if (!critical.length) { groupHooks.toggle(g, on); return; }
    for (const m of g.members) if (!critical.includes(m)) store.setLight(m, { on });
    toast(`${g.name}: left ${critical.map((m) => store.lightCfg.get(m).name).join(', ')} as it is (critical)`, null, 'info'); // house3d: news, not an error
  }
  let sheetTimer = 0;
  const isMedia = (cfg) => (cfg?.link?.id || '').startsWith('media_player.');
  let groupHooks = null;
  let groupsById = new Map();
  const roomLevel = new Map(config.rooms.map((r) => [r.id, r.level]));
  const multiLevel = config.levels.length > 1;

  /* ---------- skeleton ---------- */

  const canvas = h('canvas', { tabindex: -1 });
  const tooltip = h('div.tooltip');
  const homeSub = h('div.home-sub');
  // house3d: the top-right button blanks this screen (it used to switch the whole home off: too much
  // for one tap). All on / All off stay in the list's head.
  const screenBtn = h('button.round.screen-btn', { title: 'Screen off, like its timeout (tap to wake)', 'aria-label': 'Screen off', hidden: true, onclick: () => screenOff() }, icon('screenOff', 18, 2));
  const gear = h('button.round', { title: 'Edit the plan and its devices', 'aria-label': 'Edit the plan and its devices', onclick: () => onMenu(gear) }, icon('settings', 17));
  // house3d: photograph a room to update the plan
  const scanBtn = h('button.round', { title: 'Scan a room with photos', 'aria-label': 'Scan a room with photos', onclick: () => onMenu(scanBtn, 'scan') }, icon('camera', 17));
  // house3d: full screen inside Home Assistant (this device only)
  const fullBtn = h('button.round', { title: 'Full screen on this device', 'aria-label': 'Full screen', onclick: () => onMenu(fullBtn, 'kiosk') }, icon(kioskWanted() ? 'minimize' : 'maximize', 17));
  const layoutBtn = h('button.round', { title: 'Display: layout, graphics, refresh', 'aria-label': 'Display settings', onclick: () => onMenu(layoutBtn, 'layout') }, icon('split', 17));
  // Shown while an AI assistant has a link to this home (AI Access on the Mac).
  const aiBadge = h('button.ai-badge', { hidden: true, title: 'An AI assistant has access — click to manage', 'aria-label': 'AI access',
    onclick: () => onMenu(aiBadge, 'agent') }, icon('sparkles', 13, 2.2), h('span', 'AI'));

  const scenes = h('div.scenes');
  const groupsRow = h('div.groups'); // house3d: Home Assistant groups
  groupsRow.style.display = 'none';
  const rooms = h('div.rooms');
  const listTitle = h('span.title');
  const grid = h('div.grid');
  const panel = h('section.panel',
    scenes, groupsRow, rooms,
    h('div.list-head', listTitle,
      // house3d: Arrange: the tiles' order and width (Done / Cancel replace these while it is on)
      h('button.pill.arr-off', { onclick: () => bulk(true) }, 'All on'),
      h('button.pill.arr-off', { onclick: () => bulk(false) }, 'All off'),
      h('button.round.arr-off.arrange-btn', { 'aria-label': 'Arrange tiles', title: 'Arrange: order and width of the tiles', onclick: () => startArrange() }, icon('arrange', 15, 2.2)),
      h('button.pill.arr-on', { onclick: () => endArrange(false) }, 'Cancel'),
      h('button.pill.primary.arr-on', { onclick: () => endArrange(true) }, 'Done')),
    h('div.devices', grid));
  const sheet = h('section.sheet.hidden');
  sheet.inert = true;
  const toastEl = h('div.panel-toast');
  // house3d: a function of its own (it was only a method of the returned panel, so the panel's own
  // toast(...) calls - media errors, "critical", the timer and Display notices - threw instead)
  function toast(text, ai = null, kind = null) {
    toastEl.replaceChildren(...(ai ? [h('span.toast-ai', icon('sparkles', 13, 2.2), ai), h('span', text)] : [text]));
    toastEl.classList.toggle('ai', Boolean(ai));
    toastEl.classList.toggle('info', kind === 'info'); // house3d: news, not an error
    toastEl.classList.add('show');
    clearTimeout(toastEl.timer);
    toastEl.timer = setTimeout(() => toastEl.classList.remove('show'), 3200);
  }
  const confirmEl = h('div.confirm.hidden'); // house3d: "Turn the TV off?"
  const ringEl = h('div.ring.hidden');          // house3d: "which one did you mean?"

  // A home on several floors: one button per floor under the 3D model, lowest first.
  const floorButtons = new Map();
  const floors = h('div.floors', { role: 'group', 'aria-label': 'Floors', hidden: !multiLevel },
    config.levels.map((l) => {
      const count = h('span.count.zero', '0');
      const b = h('button.floor', { 'aria-label': l.name, onclick: () => { haptic('tick'); showLevel(l.id); } }, h('span', l.name), count);
      floorButtons.set(l.id, { b, count });
      return b;
    }));

  // Back from wherever the camera was moved to; only there while it is somewhere else.
  const viewReset = h('button.view-reset', {
    title: 'Reset view',
    'aria-label': 'Reset view',
    onclick: () => { haptic('tick'); world?.resetView(); },
  }, icon('fit', 15, 2));

  const clip = h('div.card-clip',
    h('div.stage', canvas, floors, viewReset),
    h('div.tint'),
    h('header.top',
      h('div.home', h('div.home-text', h('div.home-name', { title: config.name }, config.name), homeSub)), // house3d: no house badge (it did nothing)
      aiBadge, fullBtn, layoutBtn, scanBtn, gear, screenBtn),
    tooltip, panel, sheet, toastEl, confirmEl, ringEl);
  const card = h('div.card.booting', h('div.notch'), clip);
  root.replaceChildren(card);

  /* ---------- scenes ---------- */

  // house3d: with a room picked, a scene is for that room only (the whole home with "All").
  const scope = () => (ui.room === 'all' ? null : ui.room);
  const sceneButtons = new Map();
  for (const s of config.scenes) {
    const b = h('button.scene', { onclick: () => { haptic('medium'); if (s.closeOut) closeOut(s); else store.applyScene(s.id, { room: scope() }); } }, icon(s.icon, 19), s.name);
    sceneButtons.set(s.id, b);
    scenes.append(b);
  }
  if (!config.scenes.length) scenes.style.display = 'none';

  // house3d: Close out asks first, naming what is on now that it would switch off.
  function closeOut(s) {
    const room = scope();
    const t = store.closeOutTargets(room);
    const names = [...t.systems.filter((id) => state.systems[id]?.on).map((id) => av.systemsById.get(id).name),
      ...t.lights.filter((id) => state.lights[id]?.on).map((id) => store.lightCfg.get(id).name),
      ...t.acs.filter((id) => state.acs[id]?.on).map((id) => store.acCfg.get(id).name)];
    const where = room ? roomName.get(room) : 'the whole home';
    if (!names.length) { toast(`Everything in ${where} that ${s.name} turns off is already off`, null, 'info'); store.applyScene(s.id, { room }); return; }
    confirmEl.replaceChildren(h('div.confirm-box',
      h('div.confirm-title', `${s.name} ${where}?`),
      h('div.confirm-detail', `Turns off ${names.join(', ')}. Leaves critical things, chargers, the fridge and the thermostat alone.`),
      h('div.confirm-actions',
        h('button.pill', { onclick: () => confirmEl.classList.add('hidden') }, 'Cancel'),
        h('button.pill.primary', { onclick: () => { confirmEl.classList.add('hidden'); haptic('medium'); store.applyScene(s.id, { room }); } }, s.name))));
    confirmEl.classList.remove('hidden');
    const opened = performance.now();
    confirmEl.onclick = (e) => { if (e.target === confirmEl && performance.now() - opened > 450) confirmEl.classList.add('hidden'); };
  }

  /* ---------- rooms ---------- */

  // house3d: this device's room (a wall tablet in the living room): the panel opens on it and comes
  // back to it after HOME_IDLE without a touch, so other rooms' controls are one tap away, not shown.
  const HOME_KEY = 'house3d:room';
  const HOME_IDLE = 2 * 60 * 1000;
  const homeRoom = () => { try { return localStorage.getItem(HOME_KEY) || null; } catch { return null; } };
  const setHomeRoom = (id) => { try { if (id) localStorage.setItem(HOME_KEY, id); else localStorage.removeItem(HOME_KEY); } catch { /* private mode */ } };
  let lastTouch = Date.now();
  for (const t of ['pointerdown', 'keydown', 'wheel']) root.addEventListener(t, () => { lastTouch = Date.now(); }, { capture: true, passive: true });
  function goHome() {
    const home = homeRoom();
    if (home && roomButtons.has(home) && ui.room !== home) selectRoom(home);
  }
  setInterval(() => { if (!ui.sheet && homeRoom() && Date.now() - lastTouch > HOME_IDLE) goHome(); }, 15000);

  const roomButtons = new Map();
  for (const r of [{ id: 'all', name: 'All' }, ...config.rooms.filter((x) => !x.hidden && x.active !== false)]) {
    const count = h('span.count.zero', '0');
    const b = h('button.room', { onclick: () => { haptic('tick'); selectRoom(r.id); } }, r.name, count);
    roomButtons.set(r.id, { b, count });
    rooms.append(b);
  }

  function selectRoom(id) {
    if (id !== 'all' && !roomButtons.has(id)) return; // a closet or other hidden room
    if (ui.room === id) id = 'all';
    ui.room = id;
    layoutTiles();
    update();
    roomButtons.get(id).b.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    onFocus(id === 'all' ? null : { kind: 'room', id });
    saveNav();
  }

  // The model shows another floor; a room on a different one is let go.
  function showLevel(id) {
    if (ui.room !== 'all' && roomLevel.get(ui.room) !== id) { ui.room = 'all'; layoutTiles(); }
    world?.setLevel(id);
    levelShown(id);
  }

  function levelShown(id) {
    if (ui.level === id) return;
    ui.level = id;
    if (multiLevel && ui.room === 'all') layoutTiles();
    update();
    saveNav();
  }

  function inScope(cfg) {
    return ui.room === 'all' || cfg.room === ui.room;
  }

  function bulk(on) {
    haptic('medium');
    if (ui.room === 'all') { store.setAllLights(on); return; }
    for (const l of lamps) if (l.room === ui.room && !l.critical) store.setLight(l.id, { on });
  }

  // house3d: screen off = what this browser's screen timeout does. Browser Mod blanks the page when the
  // browser's screen light goes off (its timeout turns that light off) and wakes it on a tap; the
  // button just turns that light off now. Shown only where this browser is registered in Browser Mod.
  let screenLight;
  let screenLookedAt = 0;
  function browserScreen() {
    if (screenLight !== undefined && (screenLight || Date.now() - screenLookedAt < 10000)) return screenLight;
    screenLookedAt = Date.now();
    const hass = getHass();
    let id = null;
    try { id = window.parent?.browser_mod?.browserID || localStorage.getItem('browser_mod-browser-id'); } catch { /* no access */ }
    screenLight = null;
    if (!hass || !id) return screenLight;
    // Its "<prefix>_browser_id" sensor holds this browser's ID; the screen light shares the prefix.
    for (const [eid, st] of Object.entries(hass.states)) {
      if (eid.startsWith('sensor.') && eid.endsWith('_browser_id') && st.state === id) {
        const light = `light.${eid.slice(7, -'_browser_id'.length)}_screen`;
        if (hass.states[light]) { screenLight = light; break; }
      }
    }
    return screenLight;
  }
  function screenOff() {
    const light = browserScreen();
    if (!light) { toast('This screen is not set up in Browser Mod'); return; }
    haptic('medium');
    serviceCall('light', 'turn_off', {}, light).catch((e) => toast(`Screen off: ${e.message || e}`));
  }

  /* ---------- tiles ---------- */

  const tiles = new Map();

  function lightTile(cfg) {
    const dimmable = cfg.capabilities.includes('brightness');
    // house3d: an auto-off timer also gives a plain device a sheet (timer sources arrive later)
    const hasSheet = () => cfg.capabilities.length > 0 || isMedia(cfg) || timerSources.has(cfg.id);
    const sub = h('div.tile-sub');
    // A phone has no room for the button: touching and holding the tile opens the sheet there.
    const more = !isPhone
      ? h('button.tile-more', { 'aria-label': `${cfg.name} settings`, onclick: (e) => { e.stopPropagation(); openSheet({ kind: 'light', id: cfg.id }); } }, icon('sliders', 15))
      : null;
    const el = h(`div.tile${dimmable ? '.dimmable' : ''}`, { role: 'button', tabindex: 0, 'aria-label': cfg.name },
      h('div.bubble', icon(cfg.plate || cfg.device ? cfg.type : cfg.capabilities.length ? cfg.type : 'plug', 19)),
      h('div.tile-text', h('div.tile-name', cfg.name), sub),
      cfg.critical ? h('span.tile-lock', { title: 'Critical: All on/off, scenes and groups leave it alone', 'aria-label': 'Critical' }, icon('lock', 14, 2.2)) : null, // house3d
      more,
      h('div.tile-level'));

    // Tap toggles; dragging sideways dims (HomeKit-style).
    let gesture = null;
    el.addEventListener('pointerdown', (ev) => {
      if (ev.target.closest('.tile-more') || ev.button !== 0) return;
      el.setPointerCapture(ev.pointerId);
      const s = state.lights[cfg.id];
      gesture = { x: ev.clientX, y: ev.clientY, start: s.on ? s.brightness : 0, moved: false, step: null, at: performance.now() };
      el.classList.add('pressed');
      if (isPhone && hasSheet()) {
        gesture.hold = setTimeout(() => {
          if (!gesture || gesture.moved) return;
          gesture = null;
          el.classList.remove('pressed');
          haptic('medium');
          openSheet({ kind: 'light', id: cfg.id });
        }, 420);
      }
    });
    el.addEventListener('pointermove', (ev) => {
      if (!gesture) return;
      const dx = ev.clientX - gesture.x;
      // house3d: a held finger wobbles, so touch gets more room than a mouse before the hold is lost
      const touch = ev.pointerType !== 'mouse';
      if (Math.hypot(dx, ev.clientY - gesture.y) > (touch ? 16 : 8)) { clearTimeout(gesture.hold); gesture.far = true; }
      // A mostly vertical move is the list being scrolled, not a dim.
      if (!gesture.moved && dimmable && Math.abs(dx) > (touch ? 14 : 6) && Math.abs(dx) > Math.abs(ev.clientY - gesture.y)) {
        gesture.moved = true;
        gesture.x = ev.clientX - Math.sign(dx) * 6; // dim from here, without a jump by the slop
        el.classList.add('dragging');
      }
      if (gesture.moved) {
        const b = clamp(gesture.start + (ev.clientX - gesture.x) / el.clientWidth, 0, 1);
        const step = Math.round(b * 20);
        if (step !== gesture.step) { if (gesture.step !== null) haptic('tick'); gesture.step = step; }
        store.setLight(cfg.id, b < 0.04 ? { on: false } : { on: true, brightness: b });
      }
    });
    const finish = (ev) => {
      if (!gesture) return;
      const tapped = !gesture.moved && ev.type === 'pointerup';
      // house3d: a busy 3D view can deliver the release before the hold timer runs (the TV tile has the
      // same guard): a press held long enough, without moving, still opens the sheet instead of switching
      const held = tapped && isPhone && hasSheet() && !gesture.far && performance.now() - gesture.at >= 420;
      clearTimeout(gesture.hold);
      gesture = null;
      el.classList.remove('pressed', 'dragging');
      if (held) { haptic('medium'); openSheet({ kind: 'light', id: cfg.id }); }
      else if (tapped) toggleLight(cfg.id);
    };
    el.addEventListener('pointerup', finish);
    el.addEventListener('pointercancel', finish);
    el.addEventListener('keydown', (ev) => {
      if (ev.key === ' ' || ev.key === 'Enter') { ev.preventDefault(); toggleLight(cfg.id); }
    });

    return {
      el, cfg, kind: 'light',
      update() {
        const s = state.lights[cfg.id];
        el.classList.toggle('on', s.on);
        el.style.setProperty('--c', css(lightColor(s, tmp)));
        el.style.setProperty('--level', s.on ? String(s.brightness) : '0');
        // On a phone the group heading above the tile already names the room.
        const t = timers.get(cfg.id);
        const status = t ? `${lightStatus(cfg, s)} · off in ${shortLeft(t.left)}` : lightStatus(cfg, s);
        sub.textContent = ui.room === 'all' && !isPhone ? `${status} · ${roomName.get(cfg.room)}` : status;
        el.classList.toggle('timing', Boolean(t));
        if (more) more.hidden = !hasSheet();
      },
    };
  }

  function acTile(cfg) {
    const sub = h('div.tile-sub');
    const value = h('div.value');
    const bubble = h('div.bubble');
    const step = (d) => (e) => {
      e.stopPropagation();
      haptic('tick');
      const s = state.acs[cfg.id];
      store.setAC(cfg.id, { on: true, target: s.target + d });
    };
    const el = h('div.tile.ac', { role: 'button', tabindex: 0, 'aria-label': cfg.name, onclick: () => openSheet({ kind: 'ac', id: cfg.id }) },
      bubble,
      h('div.tile-text', h('div.tile-name', cfg.name), sub),
      cfg.critical ? h('span.tile-lock', { title: 'Critical: All on/off, scenes and groups leave it alone', 'aria-label': 'Critical' }, icon('lock', 14, 2.2)) : null, // house3d
      h('div.stepper',
        h('button', { 'aria-label': 'Cooler', onclick: step(-1) }, icon('minus', 15, 2.2)),
        value,
        h('button', { 'aria-label': 'Warmer', onclick: step(1) }, icon('plus', 15, 2.2))),
      h('button.mini-power', { 'aria-label': `${cfg.name} power`, onclick: (e) => {
        e.stopPropagation();
        const on = !state.acs[cfg.id].on;
        confirmPower(cfg, on, () => { haptic('medium'); store.setAC(cfg.id, { on }); });
      } }, icon('power', 16, 2.2)));
    el.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') openSheet({ kind: 'ac', id: cfg.id }); });
    let shownMode = null;
    return {
      el, cfg, kind: 'ac',
      update() {
        const s = state.acs[cfg.id];
        el.classList.toggle('on', s.on);
        el.classList.toggle('idle', s.on && s.idle);
        el.style.setProperty('--c', MODE_COLORS[s.mode]);
        // house3d: a thermostat shows a thermometer, not the AC's mode icon
        if (shownMode !== s.mode) { bubble.replaceChildren(icon(cfg.type === 'thermostat' ? 'thermo' : s.mode, 19)); shownMode = s.mode; }
        value.textContent = `${s.target}°`;
        sub.textContent = `${!s.on ? 'Off' : s.idle ? 'Idle' : MODE_LABEL[s.mode]} · Room ${s.roomTemp.toFixed(isPhone ? 0 : 1)}°`;
      },
    };
  }

  for (const cfg of config.acs) tiles.set(cfg.id, acTile(cfg));
  // house3d: a tile is something you can switch. A plain (unlinked) wall plate, or a dumb device
  // whose power source is not smart, has none; it is still in the 3D model.
  const linkedIds = new Set(config.lights.filter((l) => isLinked(l)).map((l) => l.id));
  const plateIds = new Set(config.lights.filter((l) => l.plate).map((l) => l.id));
  // A dumb device gets a tile only when a smart plate (switch / plug) powers it; rear speakers
  // that follow the soundbar do not need a tile of their own.
  const switchable = (l) => (l.plate ? linkedIds.has(l.id) : l.dumb ? linkedIds.has(l.poweredBy) && plateIds.has(l.poweredBy) : true);
  // house3d: a TV system is one tile; the TV, soundbar and speakers in it have none of their own.
  const av = createAvUi({ store, config, toast, info: (t) => toast(t, null, 'info'), createSlider, DIM_GRADIENT, openSheet: (t) => openSheet(t), closeSheet: () => closeSheet(), menuPicker: (a, f) => menuPicker(a, f),
    mediaSheet: (id, opts) => mediaSheet(id, opts), roomName, confirmEl, toggleLight: (id) => toggleLight(id) });
  store.onCloseOut = (ids) => av.closeOut(ids);
  // house3d: Movie (a scene with followTv) turns on "follow the TV picture" for the lights that have that switch
  store.onFollow = (cfgs) => { for (const c of cfgs) serviceCall('input_boolean', 'turn_on', {}, c.follow).catch((e) => toast(`${c.name}: ${e.message || e}`)); };
  for (const sys of config.systems || []) {
    tiles.set(`system:${sys.id}`, av.tile(sys, { isPhone, roomLabel: () => (ui.room === 'all' && !isPhone ? roomName.get(sys.room) : '') }));
  }
  for (const cfg of config.lights) if (switchable(cfg) && !av.systemOf.has(cfg.id) && !av.lightOf.has(cfg.id)) tiles.set(cfg.id, lightTile(cfg));

  // house3d: `name`: what the sheet asking calls it (a TV system's name for its soundbar), so the question matches
  function toggleLight(id, name = null) {
    const cfg = name ? { ...store.lightCfg.get(id), name } : store.lightCfg.get(id);
    confirmPower(cfg, !state.lights[id].on, () => {
      haptic('light');
      world?.lights.get(id)?.bump();
      store.toggleLight(id);
    });
  }

  // house3d: asking before a switch. A TV or a soundbar (any media player) asks both ways unless
  // its plan says "confirm": false; any device with "confirmOff": true asks before going off.
  const isMediaCfg = (cfg) => ['tv', 'soundbar'].includes(cfg?.type) || (cfg?.link?.id || '').startsWith('media_player.');
  const needsConfirm = (cfg, on) => (cfg?.confirm === true || (isMediaCfg(cfg) && cfg?.confirm !== false)) || (!on && cfg?.confirmOff === true);
  function confirmPower(cfg, on, run) {
    if (!needsConfirm(cfg, on)) { run(); return; }
    const close = () => { confirmEl.classList.add('hidden'); confirmEl.replaceChildren(); };
    confirmEl.replaceChildren(h('div.confirm-box',
      h('div.confirm-title', `Turn ${cfg.name} ${on ? 'on' : 'off'}?`),
      h('div.confirm-actions',
        h('button.pill', { onclick: close }, 'Cancel'),
        h('button.pill.primary', { onclick: () => { close(); run(); } }, on ? 'Turn on' : 'Turn off'))));
    confirmEl.classList.remove('hidden');
    // house3d: a tile asks on its pointerup; the click of that same tap lands on the backdrop right
    // after, and closed the question at once. The backdrop only closes it once it has been up a moment.
    const opened = performance.now();
    confirmEl.onclick = (e) => { if (e.target === confirmEl && performance.now() - opened > 450) close(); };
  }

  function layoutTiles() {
    const nodes = [];
    let i = 0;
    const add = (t) => { t.el.style.setProperty('--i', i++); nodes.push(t.el); };
    // On several floors the one on show comes first, each under its own heading.
    const levels = [...config.levels].sort((a, b) => (b.id === ui.level) - (a.id === ui.level));
    for (const level of levels) {
      const before = nodes.length;
      for (const room of config.rooms) {
        if (room.level !== level.id || (ui.room !== 'all' && room.id !== ui.room)) continue;
        const devices = [...tiles.values()].filter((t) => t.cfg.room === room.id);
        if (!devices.length) continue;
        if (ui.room === 'all') nodes.push(h('div.group-label', room.name));
        ordered(room.id, devices).forEach(add);
      }
      if (multiLevel && ui.room === 'all' && nodes.length > before) nodes.splice(before, 0, h('div.level-label', level.name));
    }
    if (!nodes.length) nodes.push(h('div.group-label', 'No devices in this room yet'));
    else if (isPhone && config.lights.some((l) => l.capabilities.length && inScope(l))) {
      nodes.push(h('div.grid-hint', 'Touch and hold a light for brightness and colour'));
    }
    grid.replaceChildren(...nodes);
    if (!arranging) grid.parentElement.scrollTop = 0;
  }

  /* ---------- house3d: Arrange: the tiles' order (per room) and width, kept in the plan ---------- */

  let arranging = null; // the arrangement being edited, or null
  const tileKey = (t) => (t.kind === 'system' ? `system:${t.cfg.id}` : t.cfg.id);
  const layoutNow = () => arranging || config.tiles || { order: {}, width: {} };
  const defaultWidth = (t) => (t.kind === 'ac' ? 'full' : 'half');
  const widthOf = (t) => layoutNow().width?.[tileKey(t)] || defaultWidth(t);
  /** A room's tiles in their saved order; ones not in it keep the usual order (TV, AC, lights) after them. */
  function ordered(roomId, devices) {
    const base = [...devices.filter((t) => t.kind === 'system'), ...devices.filter((t) => t.kind === 'ac'), ...devices.filter((t) => t.kind === 'light')];
    const order = layoutNow().order?.[roomId];
    const out = order ? base.slice().sort((a, b) => {
      const ia = order.indexOf(tileKey(a)), ib = order.indexOf(tileKey(b));
      return (ia < 0 ? 1e6 + base.indexOf(a) : ia) - (ib < 0 ? 1e6 + base.indexOf(b) : ib);
    }) : base;
    for (const t of out) {
      t.el.classList.toggle('wide', widthOf(t) === 'full');
      t.el.classList.toggle('narrow', widthOf(t) === 'half');
      t.el.querySelector(':scope > .arrange')?.remove();
      if (arranging) t.el.append(arrangeBar(t, roomId, out));
    }
    return out;
  }
  function arrangeBar(t, roomId, list) {
    const keys = list.map(tileKey);
    const i = keys.indexOf(tileKey(t));
    const move = (d) => {
      const j = i + d;
      if (j < 0 || j >= keys.length) return;
      [keys[i], keys[j]] = [keys[j], keys[i]];
      arranging.order[roomId] = keys;
      haptic('tick');
      layoutTiles();
    };
    const setW = (w) => { arranging.width[tileKey(t)] = w; haptic('tick'); layoutTiles(); };
    const w = widthOf(t);
    const stop = (e) => e.stopPropagation(); // the tile under it must not switch
    return h('div.arrange', { onpointerdown: stop, onpointerup: stop, onclick: stop },
      h('div.arr-name', t.cfg.name),
      h('div.arr-row',
        h('button.round', { 'aria-label': 'Earlier', disabled: i === 0, onclick: () => move(-1) }, icon('back', 14, 2.4)),
        h('div.arr-seg', h(`button${w === 'half' ? '.on' : ''}`, { onclick: () => setW('half') }, 'Half'), h(`button${w === 'full' ? '.on' : ''}`, { onclick: () => setW('full') }, 'Full')),
        h('button.round', { 'aria-label': 'Later', disabled: i === keys.length - 1, onclick: () => move(1) }, icon('next', 14, 2.4))));
  }
  // while arranging, a press on a tile moves nothing and switches nothing
  for (const type of ['pointerdown', 'pointerup', 'click']) {
    grid.addEventListener(type, (e) => { if (arranging && !e.target.closest('.arrange')) { e.stopPropagation(); e.preventDefault(); } }, true);
  }
  function startArrange() {
    if (!getHass()?.user?.is_admin) { toast('Only a Home Assistant admin can arrange the tiles', null, 'info'); return; }
    arranging = structuredClone(config.tiles || { order: {}, width: {} });
    card.classList.add('arranging');
    layoutTiles();
  }
  async function endArrange(save) {
    const next = arranging;
    arranging = null;
    card.classList.remove('arranging');
    if (save && next) {
      try {
        const raw = structuredClone(await loadRawConfig()); // the plan as saved now: only the arrangement changes
        raw.tiles = next;
        await saveStoredPlan(raw);
        config.tiles = next;
        toast('Arrangement saved', null, 'info');
      } catch (e) { toast(`Arrangement: ${e.message || e}`); }
    }
    layoutTiles();
  }

  /* ---------- sheets ---------- */

  let sheetView = null;

  function openSheet(target) {
    ui.sheet = target;
    if (target.kind === 'group') groupHooks?.show(groupsById.get(target.id), true);
    sheetView = target.kind === 'display' ? displaySheet() : target.kind === 'ac' ? acSheet(target.id) : target.kind === 'group' ? groupSheet(target.id)
      : target.kind === 'system' ? av.systemSheet(target.id) : target.kind === 'avsetup' ? av.setupSheet(target.id) // house3d
      : isMedia(store.lightCfg.get(target.id)) ? mediaSheet(target.id, { name: target.name }) : lightSheet(target.id);
    // a media player's volume, track and source change without the store knowing: refresh while open
    clearInterval(sheetTimer);
    if (sheetView.live) sheetTimer = setInterval(() => sheetView?.update(), 1000);
    sheet.replaceChildren(...sheetView.nodes.filter(Boolean)); // house3d: an optional part that is not there is null, not the text "null"
    sheet.scrollTop = 0; // house3d: a sheet opened from a scrolled one starts at its top
    panel.classList.add('hidden');
    sheet.classList.remove('hidden');
    panel.inert = true;
    sheet.inert = false;
    card.classList.add('detail');
    hideTooltip();
    if (target.kind === 'system' || target.kind === 'avsetup') {
      const room = av.systemsById.get(target.id)?.room || (String(target.id).startsWith('new:') ? target.id.slice(4) : null);
      if (room) onFocus({ kind: 'room', id: room });
    }
    else if (target.kind !== 'display') onFocus(target.kind === 'ac' ? target : { kind: 'room', id: store.lightCfg.get(target.kind === 'group' ? groupsById.get(target.id).members[0] : target.id).room });
    update();
    saveNav();
  }

  function closeSheet() {
    if (!ui.sheet) return false;
    clearInterval(sheetTimer);
    if (ui.sheet.kind === 'group') groupHooks?.show(groupsById.get(ui.sheet.id), false);
    ui.sheet = null;
    sheetView = null;
    sheet.classList.add('hidden');
    panel.classList.remove('hidden');
    panel.inert = false;
    sheet.inert = true;
    card.classList.remove('detail');
    onFocus(ui.room === 'all' ? null : { kind: 'room', id: ui.room });
    update();
    saveNav();
    return true;
  }

  // house3d: where the person is (room, open sheet and the sheet it came from) is kept in this frame's address
  // (#room=…&sheet=kind:id&back=kind:id&t=…) and in the tab's session storage: a refresh of the dashboard
  // comes back to the same place, and so does a refresh of Home Assistant (which reloads the frame from its
  // fixed address, without the #). A place older than HOME_IDLE gives way to this device's home room.
  const NAV_KEY = 'house3d:nav';
  const navOf = (t) => (t ? `${t.kind}:${t.id ?? ''}` : null);
  const targetOf = (v) => { if (!v) return null; const i = v.indexOf(':'); return { kind: v.slice(0, i), id: v.slice(i + 1) || undefined }; };
  let restoring = false;
  // read now, while the panel is being built: going to the home room at start saves over it
  const startNav = (() => { if (location.hash.length > 1) return location.hash.slice(1); try { return sessionStorage.getItem(NAV_KEY) || ''; } catch { return ''; } })();
  function saveNav() {
    if (restoring) return;
    const q = new URLSearchParams();
    if (ui.room !== 'all') q.set('room', ui.room);
    if (ui.sheet) { q.set('sheet', navOf(ui.sheet)); if (ui.sheet.back) q.set('back', navOf(ui.sheet.back)); }
    q.set('t', String(Math.round(Date.now() / 1000)));
    const hash = q.toString();
    try { sessionStorage.setItem(NAV_KEY, hash); } catch { /* private mode */ }
    try { history.replaceState(history.state, '', `${location.pathname}${location.search}#${hash}`); } catch { /* sandboxed */ }
  }
  const validTarget = (t) => {
    if (!t?.kind) return false;
    if (t.kind === 'display') return true;
    if (t.kind === 'light') return store.lightCfg.has(t.id);
    if (t.kind === 'ac') return store.acCfg.has(t.id);
    if (t.kind === 'group') return groupsById.has(t.id);
    if (t.kind === 'system') return av.systemsById.has(t.id);
    if (t.kind === 'avsetup') return av.systemsById.has(t.id) || String(t.id).startsWith('new:');
    return false;
  };
  function restoreNav() {
    const saved = startNav;
    if (!saved) return;
    const q = new URLSearchParams(saved);
    const age = Date.now() / 1000 - Number(q.get('t') || 0);
    if (homeRoom() && !(age < HOME_IDLE / 1000)) return; // stale: the home room it went to stays
    restoring = true;
    try {
      const room = q.get('room') || 'all';
      if (room !== ui.room && (room === 'all' || roomButtons.has(room))) selectRoom(room);
      const sheetT = targetOf(q.get('sheet'));
      if (validTarget(sheetT)) {
        const back = targetOf(q.get('back'));
        openSheet(validTarget(back) ? { ...sheetT, back } : sheetT);
      }
    } finally { restoring = false; }
    saveNav();
  }

  // house3d: back goes where the sheet was opened from (a device opened from a TV system's sheet goes back to
  // it, as the TV setup page did already); a sheet with changes of its own decides itself (sheetView.back:
  // the TV setup page asks before dropping unsaved wiring). The back button, Escape and the edge swipe agree.
  function goBack() {
    if (!ui.sheet) return false;
    if (sheetView?.back) sheetView.back();
    else if (ui.sheet.back) openSheet(ui.sheet.back);
    else closeSheet();
    return true;
  }

  function sheetHead(name, sub, powerBtn) {
    return h('div.sheet-head',
      h('button.round', { 'aria-label': 'Back', onclick: goBack }, icon('back', 19, 2.2)),
      h('div.sheet-title', h('div.sheet-name', name), sub),
      powerBtn);
  }

  function bigNumber(unit) {
    const num = h('span.num');
    const el = h('div.big', num, h('small', unit));
    let shown = null;
    return {
      el,
      set(value, off) {
        el.classList.toggle('off', off);
        if (value === shown) return;
        if (shown !== null) {
          num.classList.remove('tick-up', 'tick-down');
          void num.offsetWidth;
          num.classList.add(value > shown ? 'tick-up' : 'tick-down');
        }
        num.textContent = value;
        shown = value;
      },
    };
  }

  // house3d: a dropdown drawn in the page (openMenu) instead of a native <select>: on the Android tablet a
  // native select opens an OS picker that, left open while the app idles, came back with a huge HA logo
  // clipped into every row. choices: [[value, label], ...]; set(choices, current) refreshes it.
  function menuPicker(ariaLabel, onPick) {
    let choices = [];
    let cur = null;
    const value = h('span.media-pick-value');
    const el = h('button.media-select.media-pick', {
      type: 'button', 'aria-label': ariaLabel,
      onclick: (ev) => {
        ev.preventDefault();
        if (!choices.length) return;
        el.classList.add('open');
        openMenu(clip, el, choices.map(([v, label]) => ({
          label, selected: v === cur, icon: v === cur ? icon('check', 16, 2.4) : null,
          action: () => { haptic('light'); cur = v; value.textContent = label; onPick(v); },
        })), { onClose: () => el.classList.remove('open') });
      },
    }, value, icon('down', 15, 2.2));
    return {
      el,
      set(next, current) {
        choices = next;
        if (current != null) cur = current;
        value.textContent = (choices.find(([v]) => v === cur) || [null, cur ?? ''])[1];
      },
    };
  }

  function acSheet(id) {
    const cfg = store.acCfg.get(id);
    const s = () => state.acs[id];
    const set = (patch) => store.setAC(id, patch);
    const acCfgOf = store.acCfg.get(id);
    const sub = h('div.sheet-sub');
    const powerBtn = h('button.round.power', { 'aria-label': 'Power', onclick: () => { const on = !s().on; confirmPower(acCfgOf, on, () => { haptic('medium'); set({ on }); }); } }, icon('power', 21, 2.2));
    const big = bigNumber('°C');
    const eco = h('button.toggle-chip', { onclick: () => { haptic('light'); set({ eco: !s().eco }); } }, icon('leaf', 17), 'Eco Mode', h('span.switch'));
    const slider = createSlider({
      min: cfg.min, max: cfg.max, value: s().target, gradient: TEMP_GRADIENT,
      labels: [`${cfg.min}°`, `${cfg.max}°`],
      onInput: (v) => set({ on: true, target: v }),
    });

    const features = () => store.acFeatures(id);
    const option = (key, label, labels, values, iconName) => {
      const value = h('div.option-value');
      let holder = h('span');
      const el = h('button.option', { onclick: () => {
        el.classList.add('open');
        openMenu(clip, el, values().map((v) => ({
          label: labels[v], selected: s()[key] === v, icon: s()[key] === v ? icon('check', 16, 2.4) : null,
          action: () => { haptic('light'); set(key === 'mode' ? { on: true, mode: v } : { [key]: v }); },
        })), { onClose: () => el.classList.remove('open') });
      } }, holder, h('span.corner', icon('down', 15, 2.2)), h('div.option-label', label), value);
      let shown = null;
      return {
        el,
        update() {
          value.textContent = labels[s()[key]];
          const ic = iconName || s().mode;
          if (shown !== ic) {
            const next = icon(ic, 24, 1.6);
            holder.replaceWith(next);
            holder = next;
            shown = ic;
          }
        },
      };
    };

    const mode = option('mode', 'Mode', MODE_LABEL, () => features().modes, null);
    const fan = option('fan', isPhone ? 'Fan' : 'Fan speed', FAN_LABEL, () => features().fans, 'fan');
    const swing = option('swing', 'Airflow', SWING_LABEL, () => AC_SWINGS, 'wind');
    const sleepValue = h('div.option-value');
    const sleep = h('button.option', { onclick: () => { haptic('light'); set({ sleep: !s().sleep }); } },
      icon('moon', 24, 1.6), h('span.corner.dot'), h('div.option-label', 'Sleep'), sleepValue);
    const options = h('div.options', mode.el, fan.el, sleep, swing.el);

    return {
      nodes: [
        sheetHead(cfg.name, sub, powerBtn),
        h('div.readout', big.el, eco),
        h('div.slider-row',
          h('button.round', { 'aria-label': 'Cooler', onclick: () => { haptic('tick'); set({ on: true, target: s().target - 1 }); } }, icon('minus', 18, 2.2)),
          slider.el,
          h('button.round', { 'aria-label': 'Warmer', onclick: () => { haptic('tick'); set({ on: true, target: s().target + 1 }); } }, icon('plus', 18, 2.2))),
        options,
      ],
      update() {
        const a = s();
        // A real AC only shows the controls it has a function for.
        const f = features();
        const shown = [[mode.el, f.modes.length > 0], [fan.el, f.fans.length > 0], [sleep, f.sleep], [swing.el, f.swing]];
        for (const [el, on] of shown) el.hidden = !on;
        eco.hidden = !f.eco;
        options.style.gridTemplateColumns = `repeat(${shown.filter(([, on]) => on).length || 1}, 1fr)`;
        powerBtn.classList.toggle('on', a.on);
        sub.replaceChildren(icon('thermo', 14), 'Room ', h('b', `${a.roomTemp.toFixed(1)}°C`),
          h('span.live', { style: { background: a.on ? MODE_COLORS[a.mode] : 'rgba(255,255,255,.25)', boxShadow: a.on && !a.idle ? `0 0 8px ${MODE_COLORS[a.mode]}` : 'none' } }));
        big.set(a.target, !a.on);
        slider.set(a.target);
        eco.classList.toggle('on', a.eco);
        mode.update(); fan.update(); swing.update();
        sleep.classList.toggle('active', a.sleep);
        sleepValue.textContent = a.sleep ? 'On' : 'Off';
      },
    };
  }

  // house3d: the Display sheet: this device's layout and graphics (changed live where possible),
  // a frame-rate measurement, and a full reload that picks up new versions of the dashboard.
  function displaySheet() {
    const sub = h('div.sheet-sub');
    const g = () => (world ? world.graphics : gfx());
    let fps = null;
    const apply = (patch) => {
      setGfx(patch);
      applyUiPrefs();
      if (world?.setGraphics(patch)) toast('This one takes effect after a refresh (button below)', null, 'info');
      view.update();
    };
    const pills = (options, get, set) => {
      const row = h('div.disp-seg');
      const draw = () => row.replaceChildren(...options.map(([v, label]) => h(`button.pill${get() === v ? '.on' : ''}`, { onclick: () => { haptic('tick'); set(v); } }, label)));
      return { el: row, draw };
    };
    // house3d: "Lock to 60 fps": maxFps 60 / 0 (0 = draw on every screen refresh), live
    const fpsLock = (() => {
      const b = h('button.disp-toggle', { onclick: () => { haptic('tick'); apply({ maxFps: (g().maxFps || 0) > 0 ? 0 : 60 }); } },
        h('span.disp-knob'), h('span', h('b', 'Lock to 60 fps'), h('small', 'draws at most 60 times a second, even on 90 / 120 Hz screens: smoother and cooler')));
      return { el: b, draw: () => b.classList.toggle('on', (g().maxFps || 0) > 0) };
    })();
    const toggle = (key, label, note) => {
      const b = h('button.disp-toggle', { onclick: () => { haptic('tick'); apply({ [key]: !g()[key] }); } }, h('span.disp-knob'), h('span', h('b', label), note ? h('small', note) : null));
      return { el: b, draw: () => b.classList.toggle('on', Boolean(g()[key])) };
    };
    const layout = pills([[null, 'Automatic'], ['split', 'Side by side'], ['stack', 'Stacked']], layoutPin, (v) => { setLayoutPin(v); view.update(); });
    const home = pills([[null, 'Whole home'], ...[...roomButtons.keys()].filter((id) => id !== 'all').map((id) => [id, roomName.get(id)])],
      homeRoom, (v) => { setHomeRoom(v); if (v) goHome(); view.update(); });
    const preset = pills([['low', 'Low power'], ['full', 'Full'], ['device', 'Device default']],
      () => (!gfxCustomised() ? 'device' : Object.entries(GFX_PRESETS).find(([, p]) => Object.entries(p).every(([k, v]) => gfx()[k] === v))?.[0] || null),
      (v) => {
        const next = v === 'device' ? resetGfx() : setGfx(GFX_PRESETS[v]);
        applyUiPrefs();
        if (world?.setGraphics({ ...next })) toast('This one takes effect after a refresh (button below)', null, 'info');
        view.update();
      });
    const res = pills([[0.75, '0.75×'], [1, '1×'], [1.5, '1.5×'], [2, '2×']], () => gfx().pixelRatio, (v) => apply({ pixelRatio: v }));
    // house3d: dynamic resolution (world.js): this ratio while the camera moves, the one above once still
    const motionRes = pills([[1, '1×'], [1.25, '1.25×'], [1.5, '1.5×'], [null, 'Same']],
      () => (gfx().motionPixelRatio > 0 ? gfx().motionPixelRatio : null), (v) => apply({ motionPixelRatio: v }));
    // house3d: how the sharp image replaces the soft moving one (sharpFade ms; 0 = at once), live
    const sharpen = pills([[0, 'Instant'], [150, '150 ms'], [300, '300 ms']], () => gfx().sharpFade ?? 0, (v) => apply({ sharpFade: v }));
    const sunDetail = pills([[512, 'Low'], [1024, 'Medium'], [2048, 'High']], () => gfx().sunDetail, (v) => apply({ sunDetail: v }));
    // house3d: the render path's own switches (three/world.js, batch.js, glow.js, shaderpatch.js)
    const shadowCap = pills([[0, '0'], [1, '1'], [2, '2'], [4, '4'], [8, '8']], () => gfx().lampShadowCap, (v) => apply({ lampShadowCap: v }));
    const glowSamples = pills([[0, 'Off'], [4, '4×']], () => gfx().glowSamples, (v) => apply({ glowSamples: v }));
    const perfToggles = [
      fpsLock,
      toggle('batch', 'Merge static parts', 'walls, furniture and fixtures in a few draw calls; after a refresh'),
      toggle('lightBudget', 'Light budget', 'lamps that are off leave the shaders; lamp shadows go to lamps that are on'),
      toggle('lightCull', 'Light culling', 'lamps that are off and the sun at night cost nothing; same picture; after a refresh'),
      toggle('fastShaders', 'Fast lamp shadows', 'one shadow sample per lamp instead of five; after a refresh'),
      toggle('glowLite', 'Lean glow', 'a quarter-resolution bloom instead of the full one'),
    ];
    const toggles = [
      toggle('glow', 'Glow', 'bloom around lit lamps'),
      toggle('lampShadows', 'Lamp shadows', 'the costliest: each lamp re-checks shadows every frame'),
      toggle('sunShadows', 'Sun shadows'),
      toggle('windowLight', 'Window light', 'soft daylight beams'),
      toggle('antialias', 'Smooth edges', 'MSAA; after a refresh'),
      toggle('flatUI', 'Flat controls', 'no blur or shadows on the buttons over the 3D view; much faster on old tablets'),
    ];
    const fpsOut = h('span.disp-fps', '—');
    // house3d: world.graphics.fault: set when the GPU failed and the render path fell back
    const faultNote = h('p.timer-note.disp-note.disp-fault');
    // house3d: Benchmark = world.bench(4): the camera turns for 4 s; fps, frame times, draw calls
    const measureBtn = h('button.pill', {
      onclick: async () => {
        if (!world) return;
        measureBtn.disabled = true;
        fpsOut.textContent = 'measuring for 4 s…';
        fps = world.bench ? await world.bench(4) : { fps: await world.measure(3) };
        measureBtn.disabled = false;
        view.update();
      },
    }, icon('activity', 14), 'Benchmark');
    const refresh = h('button.pill.primary.disp-refresh', {
      onclick: () => { try { window.parent.location.reload(); } catch { location.reload(); } },
    }, icon('rotate', 14), 'Refresh dashboard (load updates)');
    const nodes = [sheetHead('Display', sub, null),
      h('div.field-label', h('span', 'Layout')), layout.el,
      h('div.field-label', h('span', 'Room on this device')), home.el,
      h('p.timer-note.disp-note', 'The controls open on it and come back to it after 2 minutes without a touch.'),
      h('div.field-label', h('span', 'Graphics on this device')), preset.el,
      h('div.field-label', h('span', 'Resolution when still (pixels per screen point)')), res.el,
      h('div.field-label', h('span', 'Resolution while moving')), motionRes.el,
      h('div.field-label', h('span', 'Sharpen after moving')), sharpen.el,
      h('div.disp-toggles', toggles.map((t) => t.el)),
      h('div.field-label', h('span', 'Sun shadow detail')), sunDetail.el,
      h('div.field-label', h('span', 'Performance')),
      h('div.disp-toggles', perfToggles.map((t) => t.el)),
      h('div.field-label', h('span', 'Lamps casting shadows, at most')), shadowCap.el,
      h('div.field-label', h('span', 'Glow smoothing (MSAA; costly on old tablets)')), glowSamples.el,
      h('div.disp-row', measureBtn, fpsOut),
      faultNote,
      refresh,
      h('div.sheet-note', 'Stored on this device only. Refresh reloads Home Assistant and House 3D, so a new version shows without clearing the app cache.')];
    const view = {
      nodes,
      update() {
        const cur = g();
        layout.draw(); home.draw(); preset.draw(); res.draw(); motionRes.draw(); sharpen.draw(); sunDetail.draw(); shadowCap.draw(); glowSamples.draw();
        for (const t of [...toggles, ...perfToggles]) t.draw();
        sub.replaceChildren(`${QUALITY.gpu || 'GPU unknown'} · started ${QUALITY.low ? 'low power' : 'full'} (${QUALITY.source})`);
        faultNote.hidden = !cur.fault;
        faultNote.textContent = cur.fault ? `Graphics fallback: ${cur.fault}. Refresh to try again.` : '';
        const size = cur.size ? `${cur.size[0]}×${cur.size[1]}` : '';
        const b = fps;
        fpsOut.textContent = b == null ? `drawing ${size} at ${cur.drawnPixelRatio ?? '?'}× (screen ${window.devicePixelRatio || 1}×)`
          : [`${b.fps} fps`, b.frameP90 != null ? `p90 ${b.frameP90} ms` : null, b.calls != null ? `${b.calls} draws` : null,
            b.cpuMed != null ? `CPU ${b.cpuMed} ms` : null,
            b.renderPixelRatio ? `while moving at ${b.renderPixelRatio}× (${size})` : `${size} at ${cur.drawnPixelRatio}×`,
            b.fastShaders ? `fast shaders ${Object.values(b.fastShaders).filter(Boolean).length}/${Object.keys(b.fastShaders).length}` : null].filter(Boolean).join(' · ');
      },
    };
    return view;
  }

  // house3d: the sheet of a TV or a soundbar (a linked media_player): power (with the confirmation),
  // volume and mute, play/pause and skip, input source and sound mode, read live from Home Assistant.
  // house3d: the TV backlight follows the top of the picture (tools/onn/topcolor.sh on the Onn):
  // its switch, and the two helpers the script reads (how often it samples, how tall the top band is).
  // The "Onn topcolor keeper" automation passes them on to the TV while it is on.
  // The TV item's `tvColour: { interval, band, light, target, fade }` (written by tools/tv_setup.py) names its helpers
  // and the plan id of its lamp (whose `follow` is the switch); without it, these helpers and the first lamp with `follow`.
  // `target` is an input_select of light entity ids: the follow automation reads it for every colour, so picking a
  // lamp here swaps which light follows. `fade` (ms) is a native fade for lamps without a step script that are not
  // KAJPLATS; step scripts get none (Tapo ignores it), a KAJPLATS a guarded 0.4 s through its step script.
  const TV_COLOUR = { interval: 'input_number.tv_colour_interval', band: 'input_number.tv_colour_band',
    target: 'input_select.tv_backlight_target', fade: 'input_select.tv_colour_fade' };
  const tvColourIds = (tv) => (tv?.tvColour ? { ...tv.tvColour } : { ...TV_COLOUR });
  const tvFollower = (tv) => (tv?.tvColour ? config.lights.find((l) => l.id === tv.tvColour.light && l.follow) : config.lights.find((l) => l.follow));
  const colourLamps = () => config.lights.filter((l) => (l.capabilities || []).includes('color') && l.link?.service === 'homeassistant' && String(l.link.id || '').startsWith('light.'));
  const stepsOnly = (eid) => Boolean(entityState(`script.lamp_step_${String(eid).split('.')[1]}`)) || /KAJPLATS/i.test(deviceModel(eid));
  // the follow switch on a lamp's sheet: the TV whose target is this lamp now; the plan's `follow` lamp of a TV with
  // a target helper loses it once another lamp is picked (other `follow` uses stay)
  function followSwitchFor(cfg) {
    let claimed = false;
    for (const tv of config.lights) {
      if (tv.type !== 'tv') continue;
      const f = tvFollower(tv);
      const target = entityState(tvColourIds(tv).target)?.state;
      if (!f || !target) continue;
      if (target === cfg.link?.id) return f.follow;
      if (f.id === cfg.id) claimed = true;
    }
    return claimed ? null : cfg.follow || null;
  }
  function tvColourSection(tv) {
    const ids = tvColourIds(tv);
    if (!entityState(ids.interval) && !entityState(ids.band)) return null;
    const follower = tvFollower(tv);
    const set = (eid, value) => serviceCall('input_number', 'set_value', { value }, eid).catch((e) => toast(e.message || String(e)));
    const lampName = (eid) => config.lights.find((l) => l.link?.id === eid)?.name || entityState(eid)?.attributes?.friendly_name || eid;
    const targetNow = () => (entityState(ids.target) ? entityState(ids.target).state : null);
    const followName = h('b');
    const followBtn = follower ? h('button.disp-toggle', {
      onclick: (e) => { haptic('tick'); e.currentTarget.classList.toggle('on'); serviceCall('input_boolean', 'toggle', {}, follower.follow).catch((er) => toast(er.message || String(er))); },
    }, h('span.disp-knob'), h('span', followName, h('small', 'takes the colour of the top of the screen'))) : null;
    // which light follows: options the helper lacks are added first
    const pick = async (eid) => {
      const opts = entityState(ids.target)?.attributes?.options || [];
      try {
        if (!opts.includes(eid)) await serviceCall('input_select', 'set_options', { options: [...opts, eid] }, ids.target);
        await serviceCall('input_select', 'select_option', { option: eid }, ids.target);
      } catch (e) { toast(e.message || String(e)); }
    };
    const targetLabel = h('div.field-label', h('span', 'Light that follows'));
    const targetRow = h('div.tv-target');
    let targetShown = null;
    const drawTarget = () => {
      const cur = targetNow();
      targetLabel.style.display = targetRow.style.display = cur == null ? 'none' : '';
      const lamps = colourLamps();
      const key = JSON.stringify([cur, lamps.map((l) => [l.id, l.name])]);
      if (cur == null || key === targetShown) return;
      targetShown = key;
      const choices = lamps.filter((l, i) => lamps.findIndex((m) => m.link.id === l.link.id) === i).map((l) => [l.link.id, l.name]);
      if (!choices.some(([e]) => e === cur)) choices.push([cur, lampName(cur)]);
      if (choices.length <= 4) {
        targetRow.replaceChildren(h('div.disp-seg', ...choices.map(([e, name]) => h(`button.pill${e === cur ? '.on' : ''}`, { onclick: () => { haptic('tick'); pick(e); } }, name))));
      } else {
        const sel = menuPicker('Light that follows', (e) => pick(e));
        sel.set(choices, cur);
        targetRow.replaceChildren(sel.el);
      }
    };
    const choice = (eid, options) => {
      const row = h('div.disp-seg');
      let shown = null;
      const draw = () => {
        const v = Number(entityState(eid)?.state);
        if (v === shown) return;
        shown = v;
        row.replaceChildren(...options.map(([val, label]) => h(`button.pill${v === val ? '.on' : ''}`, { onclick: () => { haptic('tick'); set(eid, val); } }, label)));
      };
      return { row, draw };
    };
    const every = choice(ids.interval, [[0, 'Fastest'], [0.5, '0.5 s'], [1, '1 s'], [2, '2 s'], [5, '5 s']]);
    const band = choice(ids.band, [[10, '10 %'], [15, '15 %'], [25, '25 %'], [40, '40 %']]);
    const fade = choice(ids.fade, [[0, 'Off'], [150, '150 ms'], [300, '300 ms']]);
    const fadeLabel = h('div.field-label', h('span', 'Fade'));
    const fadeNote = h('p.timer-note', 'This lamp can’t fade; steps only.');
    const everyLabel = h('span');
    const bandLabel = h('span');
    const el = h('div.tv-colour', followBtn, targetLabel, targetRow, // house3d: the fade is an HA dropdown (input_select), not shown here
      h('div.field-label', h('span', 'Colour sampled every'), everyLabel), every.row,
      h('div.field-label', h('span', 'Top band of the picture'), bandLabel), band.row,
      h('p.timer-note', 'Changes reach the TV while it is on. Fastest is about one sample every 0.7 s.'));
    return {
      el,
      update() {
        followBtn?.classList.toggle('on', entityState(follower.follow)?.state === 'on');
        const cur = targetNow();
        if (followBtn) followName.textContent = `${cur ? lampName(cur) : follower.name} follows the picture`;
        drawTarget();
        const fades = Boolean(cur && entityState(ids.fade));
        const can = fades && !stepsOnly(cur);
        fadeLabel.style.display = fade.row.style.display = can ? '' : 'none';
        fadeNote.style.display = fades && !can ? '' : 'none';
        if (fades && !can) {
          fadeNote.textContent = /KAJPLATS/i.test(deviceModel(cur))
            ? 'This lamp fades 0.4 s through its step script, on green-safe paths only.' : 'This lamp can’t fade; steps only.';
        }
        if (can) fade.draw();
        every.draw(); band.draw();
        const iv = Number(entityState(ids.interval)?.state);
        const b = Number(entityState(ids.band)?.state);
        everyLabel.textContent = Number.isFinite(iv) ? (iv === 0 ? 'as fast as it can' : `${iv} s + sampling`) : '—';
        bandLabel.textContent = Number.isFinite(b) ? `top ${b} %` : '—';
      },
    };
  }

  // house3d: a soundbar reports a new volume only at its next poll (the % showed the previous change until
  // the one after it): ask Home Assistant to read it again just after a change.
  const volRefresh = new Map();
  function refreshSoon(eid) {
    if (!eid) return;
    for (const t of volRefresh.get(eid) || []) clearTimeout(t);
    const go = () => serviceCall('homeassistant', 'update_entity', {}, eid).catch(() => {});
    volRefresh.set(eid, [setTimeout(go, 700), setTimeout(go, 2600)]);
  }

  /** opts.volumeEntity (house3d, TV systems): where volume goes, the system's soundbar or receiver.
   *  opts.name (house3d): the name it has in the TV system it was opened from (the device list uses the device's own name,
   *  so its sheet does too, not the 3D item's "Soundbar"). */
  function mediaSheet(id, opts = {}) {
    const cfg = store.lightCfg.get(id);
    const title = opts.name || cfg.name;
    const entity = cfg.link.id;
    const st = () => entityState(entity);
    const call = (service, data) => {
      if (service.startsWith('volume_')) refreshSoon(entity);
      return mediaCall(entity, service, data).catch((e) => toast(`${title}: ${e.message || e.code || e}`));
    };
    const sub = h('div.sheet-sub');
    const powerBtn = h('button.round.power', { 'aria-label': 'Power', onclick: () => toggleLight(id, title) }, icon('power', 21, 2.2));
    const big = bigNumber('%');
    const nodes = [sheetHead(title, sub, powerBtn), h('div.readout', big.el)];
    let pending = 0; // ignore Home Assistant's (older) volume for a moment after a drag
    const volume = createSlider({
      min: 0, max: 100, value: Math.round((st()?.attributes?.volume_level ?? 0) * 100), gradient: DIM_GRADIENT, detent: 5,
      onInput: (v) => { pending = Date.now(); big.set(v, false); clearTimeout(volume.t); volume.t = setTimeout(() => call('volume_set', { volume_level: v / 100 }), 150); },
    });
    // house3d: the mute key shows a speaker with waves / crossed out, like the remote's (it was a speaker box)
    const mute = h('button.round', { 'aria-label': 'Mute', onclick: () => { haptic('tick'); call('volume_mute', { is_volume_muted: !st()?.attributes?.is_volume_muted }); } }, icon('volume', 18, 2));
    // house3d: − / + show the new level at once (1 % a step); Home Assistant's reading follows (refreshSoon)
    let shown = null;
    const nudge = (n) => {
      const cur = st()?.attributes?.volume_level;
      if (cur == null) return;
      const base = shown != null && Date.now() - pending < 2500 ? shown : cur;
      shown = clamp(Math.round((base + n * 0.01) * 100) / 100, 0, 1);
      pending = Date.now() + 400;
      volume.set(Math.round(shown * 100));
      big.set(Math.round(shown * 100), false);
    };
    // house3d: quieter and louder on either side of the slider (there was only a +); strokes as on the AC's −/+
    const volRow = h('div.slider-row', mute,
      h('button.round', { 'aria-label': 'Quieter', onclick: () => { haptic('tick'); nudge(-1); call('volume_down'); } }, icon('minus', 18, 2.2)),
      volume.el,
      h('button.round', { 'aria-label': 'Louder', onclick: () => { haptic('tick'); nudge(1); call('volume_up'); } }, icon('plus', 18, 2.2)));
    const transport = h('div.media-transport',
      h('button.round', { 'aria-label': 'Previous', onclick: () => call('media_previous_track') }, icon('skipBack', 18, 2.2)),
      h('button.round.play', { 'aria-label': 'Play or pause', onclick: () => { haptic('light'); call('media_play_pause'); } }, icon('play', 20, 2.2)),
      h('button.round', { 'aria-label': 'Next', onclick: () => call('media_next_track') }, icon('skipFwd', 18, 2.2)));
    const playBtn = transport.children[1];
    const source = menuPicker('Input', (v) => call('select_source', { source: v }));
    const soundMode = menuPicker('Sound mode', (v) => call('select_sound_mode', { sound_mode: v }));
    const sourceRow = h('div.media-field', h('span', 'Input'), source.el);
    const modeRow = h('div.media-field', h('span', 'Sound mode'), soundMode.el);
    const now = h('div.sheet-note');
    // house3d: a TV remote: keys through a remote entity (Android TV Remote: DPAD_UP…), volume
    // through a script (e.g. the soundbar's CEC-over-ADB step script, steps: ±1). Arrows and volume
    // repeat while held.
    let remoteEl = null;
    let volEntity = null, vTrack = null, vPct = null, muteKey = null, remotePlay = null;
    if (cfg.remote || cfg.volumeScript || opts.volumeEntity) {
      const key = (k) => serviceCall('remote', 'send_command', { command: k }, cfg.remote).catch((e) => toast(`Remote: ${e.message || e.code || e}`));
      // house3d: volume goes to the sound device: the TV system's soundbar or receiver when there is one,
      // else this room's soundbar (with a volume script), else this player. A volume script is used only
      // for the soundbar it was written for.
      const roomBar = config.lights.find((l) => l.type === 'soundbar' && l.room === cfg.room && l.link?.service === 'homeassistant' && l.link.id.startsWith('media_player.'))?.link.id || null;
      const useScript = Boolean(cfg.volumeScript) && (!opts.volumeEntity || opts.volumeEntity === roomBar);
      volEntity = opts.volumeEntity || (cfg.volumeScript ? roomBar : entity);
      // house3d: the level moves at once (a step is 1 %, as the soundbar counts); Home Assistant's own reading
      // takes over once it has caught up (refreshSoon), so a press no longer waits seconds to show
      let guess = null;
      const vol = (n) => {
        refreshSoon(volEntity);
        const cur = entityState(volEntity)?.attributes?.volume_level;
        if (vTrack && cur != null) {
          const base = guess != null && Date.now() - pending < 2500 ? guess : cur;
          guess = clamp(Math.round((base + n * 0.01) * 100) / 100, 0, 1);
          pending = Date.now() + 400;
          vTrack.style.setProperty('--v', String(guess));
          vPct.textContent = `${Math.round(guess * 100)}%`;
        }
        return (useScript
          ? serviceCall('script', cfg.volumeScript.replace(/^script\./, ''), { steps: n })
          : mediaCall(volEntity, n > 0 ? 'volume_up' : 'volume_down')).catch((e) => toast(`Volume: ${e.message || e.code || e}`));
      };
      const repeat = (label, ico, run, cls = '') => {
        let t = 0;
        const stop = () => { clearInterval(t); t = 0; };
        return h(`button.round${cls}`, {
          'aria-label': label,
          onpointerdown: (e) => { e.preventDefault(); haptic('tick'); run(); stop(); t = setInterval(run, 260); },
          onpointerup: stop, onpointerleave: stop, onpointercancel: stop,
          oncontextmenu: (e) => e.preventDefault(),
        }, ico);
      };
      const tap = (label, ico, run, cls = '') => h(`button.round${cls}`, { 'aria-label': label, onclick: () => { haptic('light'); run(); } }, ico);
      // house3d: shaped like a remote: a round D-pad with OK in the middle, the keys under it, and a
      // volume rocker beside it (+ on top, - at the bottom). With a volume script the level lives on
      // the soundbar in the same room: the rocker shows it, and dragging its track sets it there.
      const volTarget = volEntity;
      vTrack = h('div.vol-track', h('i.vol-fill'));
      vPct = h('span.vol-pct', '');
      muteKey = h('button.vol-mute', {
        'aria-label': 'Mute', onclick: () => {
          if (!volTarget) return;
          haptic('tick');
          refreshSoon(volTarget);
          mediaCall(volTarget, 'volume_mute', { is_volume_muted: !entityState(volTarget)?.attributes?.is_volume_muted }).catch((e) => toast(`Mute: ${e.message || e.code || e}`));
        },
      }, icon('volume', 20, 2));
      let drag = null;
      const levelAt = (ev) => { const r = vTrack.getBoundingClientRect(); return clamp(1 - (ev.clientY - r.top) / r.height, 0, 1); };
      const setLevel = (v) => { pending = Date.now(); vTrack.style.setProperty('--v', String(v)); vPct.textContent = `${Math.round(v * 100)}%`; };
      vTrack.addEventListener('pointerdown', (ev) => {
        if (!volTarget || entityState(volTarget)?.attributes?.volume_level == null) return;
        ev.preventDefault(); vTrack.setPointerCapture(ev.pointerId); drag = true; setLevel(levelAt(ev));
      });
      vTrack.addEventListener('pointermove', (ev) => { if (drag) setLevel(levelAt(ev)); });
      const endDrag = (ev) => {
        if (!drag) return;
        drag = null;
        const v = levelAt(ev);
        setLevel(v); haptic('tick');
        refreshSoon(volTarget);
        mediaCall(volTarget, 'volume_set', { volume_level: Math.round(v * 100) / 100 }).catch((e) => toast(`Volume: ${e.message || e.code || e}`));
      };
      vTrack.addEventListener('pointerup', endDrag);
      vTrack.addEventListener('pointercancel', () => { drag = null; });
      const dpad = cfg.remote ? h('div.dpad-ring',
        repeat('Up', icon('up', 26, 2.4), () => key('DPAD_UP'), '.arrow.up'),
        repeat('Left', icon('back', 26, 2.4), () => key('DPAD_LEFT'), '.arrow.left'),
        repeat('Right', icon('next', 26, 2.4), () => key('DPAD_RIGHT'), '.arrow.right'),
        repeat('Down', icon('down', 26, 2.4), () => key('DPAD_DOWN'), '.arrow.down'),
        tap('OK', h('span', 'OK'), () => key('DPAD_CENTER'), '.ok')) : null;
      remotePlay = cfg.remote ? tap('Play or pause', icon('play', 20, 2.2), () => key('MEDIA_PLAY_PAUSE')) : null;
      const keys = cfg.remote ? h('div.remote-keys',
        tap('Back', icon('undo', 20, 2.2), () => key('BACK')),
        tap('Home', icon('home', 20, 2), () => key('HOME')),
        remotePlay) : null;
      remoteEl = h('div.remote-body',
        h('div.remote-main', dpad, keys),
        h('div.vol-pill',
          muteKey,
          repeat('Volume up', icon('plus', 20, 2.4), () => vol(1), '.vol-key'),
          vTrack,
          repeat('Volume down', icon('minus', 20, 2.4), () => vol(-1), '.vol-key'),
          vPct));
    }
    const tvColour = cfg.type === 'tv' ? tvColourSection(cfg) : null; // house3d
    const volLabel = h('div.field-label', h('span', 'Volume'));
    const playLabel = h('div.field-label', h('span', 'Playback'));
    const remoteLabel = remoteEl ? h('div.field-label', h('span', cfg.remote ? 'Remote' : 'Volume')) : null;
    const pictureLabel = tvColour ? h('div.field-label', h('span', 'Backlight from the picture')) : null;
    nodes.push(remoteLabel, remoteEl, volLabel, volRow, playLabel, transport, pictureLabel, tvColour?.el, sourceRow, modeRow, now,
      av?.startButton(cfg)); // house3d: TV systems (null parts are dropped when the sheet opens)
    // house3d: the same nodes by section, for a TV system's panel that puts them in the order it is set to
    const parts = { remote: [remoteLabel, remoteEl], volume: [nodes[1], volLabel, volRow], playback: [playLabel, transport],
      picture: [pictureLabel, tvColour?.el], inputs: [sourceRow, modeRow], note: [now] };
    const fill = (pick, list, cur) => pick.set(list.map((x) => [x, x]), cur);
    return {
      nodes,
      parts,
      live: true,
      update() {
        const s = st();
        const a = s?.attributes || {};
        const on = state.lights[id].on;
        powerBtn.classList.toggle('on', on);
        const what = [a.app_name, a.media_title].filter(Boolean).join(' · ');
        sub.replaceChildren(roomName.get(cfg.room), ' · ', h('b', !s ? 'Not found' : s.state === 'unavailable' ? 'Offline' : s.state[0].toUpperCase() + s.state.slice(1)),
          what ? ` · ${what}` : '');
        const hasVol = a.volume_level != null && !cfg.volumeScript;
        // house3d: with a remote, volume lives on the remote's rocker; no separate (orphaned) section
        const volSection = hasVol && !remoteEl;
        volRow.style.display = volLabel.style.display = volSection ? '' : 'none';
        if (volSection && Date.now() - pending > 2500) { volume.set(Math.round(a.volume_level * 100)); big.set(Math.round(a.volume_level * 100), !on || a.is_volume_muted); }
        if (!volSection) big.set(on ? 100 : 0, !on);
        nodes[1].style.display = remoteEl ? 'none' : ''; // the big % readout: the rocker shows the level
        if (mute.classList.contains('on') !== Boolean(a.is_volume_muted) || !mute.firstChild) mute.replaceChildren(icon(a.is_volume_muted ? 'muted' : 'volume', 18, 2));
        mute.classList.toggle('on', Boolean(a.is_volume_muted));
        const playing = s?.state === 'playing';
        playBtn.replaceChildren(icon(playing ? 'pause' : 'play', 20, 2.2));
        remotePlay?.replaceChildren(icon(playing ? 'pause' : 'play', 20, 2.2));
        const media = ['playing', 'paused', 'buffering'].includes(s?.state) || Boolean(a.media_title);
        playLabel.style.display = transport.style.display = media ? '' : 'none';
        if (vTrack) {
          const vs = volEntity ? entityState(volEntity)?.attributes || {} : {};
          const known = vs.volume_level != null;
          vTrack.classList.toggle('unknown', !known);
          if (known && Date.now() - pending > 2500) { vTrack.style.setProperty('--v', String(vs.volume_level)); vPct.textContent = vs.is_volume_muted ? 'muted' : `${Math.round(vs.volume_level * 100)}%`; }
          if (!known) vPct.textContent = '';
          muteKey.replaceChildren(icon(vs.is_volume_muted ? 'muted' : 'volume', 20, 2));
          muteKey.classList.toggle('on', Boolean(vs.is_volume_muted));
        }
        sourceRow.style.display = Array.isArray(a.source_list) && a.source_list.length ? '' : 'none';
        // house3d: inputs by what is plugged into them ("HDMI 2 · PS5", "Bluetooth"), from the TV setup's wiring
        if (Array.isArray(a.source_list)) source.set(a.source_list.map((x) => [x, av.inputLabel(entity, x)]), a.source);
        modeRow.style.display = Array.isArray(a.sound_mode_list) && a.sound_mode_list.length ? '' : 'none';
        if (Array.isArray(a.sound_mode_list)) fill(soundMode, a.sound_mode_list, a.sound_mode);
        // house3d: no raw entity id under a player that works (its input is in the Input picker); the id only
        // where it helps, when Home Assistant does not have it
        const note = !s ? `${entity} is not in Home Assistant right now` : a.source && !(a.source_list || []).length ? `Input: ${av.inputLabel(entity, a.source)}` : '';
        now.textContent = note;
        now.hidden = !note;
        tvColour?.update();
      },
    };
  }

  // house3d: a Home Assistant group's sheet: the lamp sheet, for all its members at once.
  function groupSheet(gid) {
    const g = groupsById.get(gid);
    const members = g.members.filter((m) => state.lights[m]);
    const caps = [...new Set(members.flatMap((m) => store.lightCfg.get(m).capabilities))];
    const lead = () => state.lights[members.find((m) => state.lights[m].on) || members[0]];
    return lightSheet(members[0], {
      name: g.name, caps, s: lead,
      set: (patch) => { for (const m of members) store.setLight(m, patch); },
      toggle: () => { haptic('light'); const on = !members.some((m) => state.lights[m].on); switchGroup(g, on); },
      sub: () => { const n = members.filter((m) => state.lights[m].on).length; return [`Group · ${members.length} lamps`, ' · ', h('b', n ? `${n} on` : 'Off')]; },
    });
  }

  // house3d: a device's auto-off timer in its sheet: time left (and a draining bar) while it runs,
  // and the timer's own controls: a plug's auto-off (on/off, minutes), a countdown (start/cancel).
  function timerSection(id) {
    const src = timerSources.get(id);
    if (!src) return null;
    const label = h('span.timer-text');
    const bar = h('i');
    const call = (domain, service, data, entity) => serviceCall(domain, service, data, entity).catch((e) => toast(e.message || String(e)));
    const parts = [h('div.timer-line', icon('clock', 15, 2.2), label), h('div.timer-bar', bar)];
    let autoBtn = null;
    let minsLabel = null;
    const tp = src.tplink;
    if (tp?.enabled || tp?.minutes) {
      const row = [];
      if (tp.enabled) {
        autoBtn = h('button.disp-toggle.timer-auto', { onclick: () => { haptic('tick'); call('switch', 'toggle', {}, tp.enabled); } },
          h('span.disp-knob'), h('span', h('b', 'Auto-off'), h('small', 'the plug switches itself off after a while')));
        row.push(autoBtn);
      }
      if (tp.minutes) {
        minsLabel = h('span.timer-mins');
        const step = (d) => () => {
          const n = entityState(tp.minutes);
          const a = n?.attributes || {};
          const v = Math.min(a.max ?? 1440, Math.max(a.min ?? 1, (Number(n?.state) || 0) + d));
          haptic('tick');
          call('number', 'set_value', { value: v }, tp.minutes);
        };
        row.push(h('div.timer-step',
          h('button.round', { 'aria-label': '15 minutes less', onclick: step(-15) }, icon('minus', 16, 2.4)),
          minsLabel,
          h('button.round', { 'aria-label': '15 minutes more', onclick: step(15) }, icon('plus', 16, 2.4))));
      }
      parts.push(...row);
    }
    if (src.countdown) {
      const n = () => entityState(src.countdown);
      const unit = () => ({ s: 1, sec: 1, min: 60, h: 3600 }[n()?.attributes?.unit_of_measurement] || 1);
      const start = (sec) => () => { haptic('light'); call('number', 'set_value', { value: Math.round(sec / unit()) }, src.countdown); };
      parts.push(h('div.timer-pills', h('span.timer-pre', 'Turn off in'),
        h('button.pill', { onclick: start(30 * 60) }, '30 min'), h('button.pill', { onclick: start(3600) }, '1 h'),
        h('button.pill', { onclick: start(2 * 3600) }, '2 h'), h('button.pill', { onclick: start(0) }, 'Cancel')));
    }
    for (const a of src.autos) parts.push(h('p.timer-note', `“${a.name}” switches it off ${spoken(a.delay)} after it comes on.`));
    const el = h('div.timer-box', ...parts);
    return {
      el,
      update() {
        const t = timers.get(id);
        el.classList.toggle('running', Boolean(t));
        if (t) {
          label.replaceChildren('Turns off in ', h('b', longLeft(t.left)), h('span.timer-how', ` · ${t.how}`));
          bar.style.width = `${Math.max(0, Math.min(100, (t.left / t.total) * 100))}%`;
        } else {
          const en = tp?.enabled ? entityState(tp.enabled)?.state === 'on' : Boolean(tp);
          const mins = Number(entityState(tp?.minutes)?.state);
          label.replaceChildren(tp && en && mins > 0 ? `Auto-off ${spoken(mins * 60)} after it comes on`
            : src.autos.length ? 'Switched off by an automation after a while' : tp && !en ? 'Auto-off is off' : 'No timer running');
          bar.style.width = '0%';
        }
        autoBtn?.classList.toggle('on', entityState(tp.enabled)?.state === 'on');
        if (minsLabel) { const m = Number(entityState(tp.minutes)?.state); minsLabel.textContent = Number.isFinite(m) ? `after ${spoken(m * 60)}` : '—'; }
      },
    };
  }

  function lightSheet(id, group = null) {
    const cfg = group ? { ...store.lightCfg.get(id), name: group.name, capabilities: group.caps } : store.lightCfg.get(id);
    const s = group ? group.s : () => state.lights[id];
    const set = group ? group.set : (patch) => store.setLight(id, patch);
    const caps = cfg.capabilities;
    const dimmable = caps.includes('brightness');
    const sub = h('div.sheet-sub');
    const powerBtn = h('button.round.power', { 'aria-label': 'Power', onclick: () => (group ? group.toggle() : toggleLight(id)) }, icon('power', 21, 2.2));
    // house3d: a plug, a fan or a charger reads On / Off, not "100 %" (that looked like a battery level)
    const big = bigNumber(dimmable ? '%' : '');
    const nodes = [sheetHead(cfg.name, sub, powerBtn), h('div.readout', big.el)];
    const sliders = {};

    if (caps.includes('brightness')) {
      sliders.brightness = createSlider({
        min: 5, max: 100, value: Math.round(s().brightness * 100), gradient: DIM_GRADIENT, detent: 5,
        onInput: (v) => set({ on: true, brightness: v / 100 }),
      });
      nodes.push(h('div.slider-row',
        h('button.round', { 'aria-label': 'Dimmer', onclick: () => { haptic('tick'); set({ on: true, brightness: s().brightness - 0.1 }); } }, icon('dim', 18)),
        sliders.brightness.el,
        h('button.round', { 'aria-label': 'Brighter', onclick: () => { haptic('tick'); set({ on: true, brightness: s().brightness + 0.1 }); } }, icon('bright', 18))));
    }
    let kelvinLabel = null;
    if (caps.includes('temp')) {
      kelvinLabel = h('span');
      sliders.temp = createSlider({
        min: 2200, max: 6500, step: 100, value: s().temp, gradient: KELVIN_GRADIENT, compact: true, detent: 500,
        onInput: (v) => set({ on: true, temp: v }),
      });
      nodes.push(h('div.field-label', h('span', 'Colour temperature'), kelvinLabel), h('div.slider-row', sliders.temp.el));
    }
    // house3d: a lamp whose colour can follow something else (an input_boolean in HA, e.g. the TV
    // backlight following the TV picture): a switch for it at the top of the sheet.
    // house3d: with a swappable TV backlight (tvColour.target), the switch sits on the lamp that follows now.
    let followBtn = null;
    const followId = group ? null : followSwitchFor(cfg);
    if (followId) {
      followBtn = h('button.disp-toggle.follow', { onclick: () => { haptic('tick'); followBtn.classList.toggle('on'); serviceCall('input_boolean', 'toggle', {}, followId).catch((e) => toast(e.message || String(e))); } },
        h('span.disp-knob'), h('span', h('b', cfg.followLabel || 'Follow the TV picture'), h('small', cfg.followHint || 'its colour comes from the top of the TV screen')));
      nodes.push(followBtn);
    }
    const timerBox = group ? null : timerSection(id);
    if (timerBox) nodes.push(timerBox.el);
    let swatches = [];
    let pad = null;
    let colorLabel = null;
    if (caps.includes('color')) {
      colorLabel = h('span');
      pad = createColorPad({ value: s().color, onInput: (c) => set({ on: true, color: c }) });
      swatches = SWATCHES.map((c) => h('button.swatch', { 'aria-label': `Colour ${c}`, vars: { '--sw': c }, onclick: () => { haptic('light'); set({ on: true, color: c }); } }));
      nodes.push(h('div.field-label', h('span', 'Colour'), colorLabel), pad.el, h('div.swatches', swatches));
    } else {
      // house3d: the note fits the device: no "dim" for a plug, no tile for a group or for a lamp that has none
      // (a TV's lamps live in its panel); the room is already in the line under the name
      const act = isPhone ? 'Tap' : 'Click';
      const how = group ? `${act} the group’s chip to switch all of it at once.`
        : !tiles.has(id) ? `${act} it in the 3D view to switch it on or off.`
          : dimmable ? `Drag across its tile to dim it; ${act.toLowerCase()} its tile or its 3D model to switch it on or off.`
            : `${act} its tile or its 3D model to switch it on or off.`;
      nodes.push(h('div.sheet-note', icon(cfg.type, 20), how));
    }

    return {
      nodes,
      live: Boolean(followBtn), // house3d: the follow switch is an HA helper the store doesn't watch
      update() {
        const l = s();
        powerBtn.classList.toggle('on', l.on);
        if (followBtn) followBtn.classList.toggle('on', entityState(followId)?.state === 'on');
        timerBox?.update();
        if (group) sub.replaceChildren(...group.sub());
        // house3d: the tile's words where they say more than On (a bike "Charging", a ceiling fan "light only")
        else sub.replaceChildren(roomName.get(cfg.room), ' · ', h('b', dimmable ? (l.on ? 'On' : 'Off') : lightStatus(cfg, l)));
        big.set(dimmable ? Math.round(l.brightness * 100) : l.on ? 'On' : 'Off', !l.on);
        sliders.brightness?.set(Math.round(l.brightness * 100));
        sliders.temp?.set(l.temp);
        if (kelvinLabel) kelvinLabel.textContent = l.color ? '—' : `${l.temp} K`;
        swatches.forEach((el, i) => el.classList.toggle('selected', l.color?.toLowerCase() === SWATCHES[i]));
        pad?.set(l.color);
        if (colorLabel) colorLabel.textContent = l.color ? l.color.toUpperCase() : 'White';
      },
    };
  }

  /* ---------- tooltip ---------- */

  function hideTooltip() { tooltip.classList.remove('show'); }

  function showTooltip(hit) {
    if (!hit) { hideTooltip(); return; }
    let name;
    let status;
    let on;
    let color;
    if (hit.kind === 'light') {
      const cfg = store.lightCfg.get(hit.id);
      const s = state.lights[hit.id];
      name = cfg.name; status = lightStatus(cfg, s); on = s.on; color = css(lightColor(s, tmp));
    } else if (hit.kind === 'group') { // house3d: a group's floor zone
      const g = groupsById.get(hit.id);
      if (!g) { hideTooltip(); return; }
      const n = g.members.filter((m) => state.lights[m]?.on).length;
      name = g.name; status = `${n}/${g.members.length} on · hold for controls`; on = n > 0; color = g.color || '#7fb0ff';
    } else {
      const cfg = store.acCfg.get(hit.id);
      const s = state.acs[hit.id];
      name = cfg.name; status = s.on ? `${s.idle ? 'Idle' : MODE_LABEL[s.mode]} ${s.target}°` : 'Off'; on = s.on && !s.idle; color = MODE_COLORS[s.mode];
    }
    tooltip.replaceChildren(h('i.dot'), name, h('span', status));
    tooltip.classList.toggle('on', on);
    tooltip.style.setProperty('--dot', color);
    tooltip.style.left = `${clamp(hit.x, 70, card.clientWidth - 70)}px`;
    tooltip.style.top = `${Math.max(64, hit.y)}px`;
    tooltip.classList.add('show');
  }

  /* ---------- derived state ---------- */

  function mood() {
    if (ui.sheet?.kind === 'ac') {
      const a = state.acs[ui.sheet.id];
      if (!a.on) return NAVY.clone().multiplyScalar(0.8);
      if (a.mode === 'cool' || a.mode === 'heat' || a.mode === 'auto') return acTemperatureColor(a.target, store.acCfg.get(ui.sheet.id));
      return new THREE.Color(MODE_COLORS[a.mode]).multiplyScalar(0.38);
    }
    const sum = new THREE.Color(0, 0, 0);
    let weight = 0;
    for (const cfg of config.lights) {
      const s = state.lights[cfg.id];
      if (!s.on) continue;
      const w = cfg.capabilities.includes('brightness') ? s.brightness : 1;
      lightColor(s, tmp);
      sum.r += tmp.r * w; sum.g += tmp.g * w; sum.b += tmp.b * w;
      weight += w;
    }
    if (!weight) return NAVY.clone();
    sum.multiplyScalar(0.42 / weight);
    return NAVY.clone().lerp(sum, clamp(weight / 3.5, 0.25, 0.8));
  }

  function update() {
    const lights = lamps.map((l) => state.lights[l.id]);
    const onCount = lights.filter((l) => l.on).length;
    const acsOn = Object.values(state.acs).filter((a) => a.on);
    const anyOn = onCount > 0 || acsOn.length > 0;

    // house3d: two unbreakable parts; in portrait they stack ("2 of 6" over "lights on")
    homeSub.replaceChildren(
      h('span.hs-count',
        h('span.live', { style: anyOn ? {} : { background: 'rgba(255,255,255,.25)', boxShadow: 'none' } }),
        h('b', onCount ? `${onCount} of ${lights.length}` : 'No')),
      // house3d: a thermostat is called one here too, as on its tile (it said "AC")
      h('span.hs-label', `lights on${acsOn.length ? ` · ${config.acs.find((c) => state.acs[c.id] === acsOn[0])?.type === 'thermostat' ? 'Thermostat' : 'AC'} ${acsOn[0].target}°` : ''}`));

    screenBtn.hidden = !browserScreen(); // house3d
    for (const [id, b] of sceneButtons) {
      // house3d: Close out is lit while something it would turn off is on, and dim once all of that is off
      if (config.scenes.find((x) => x.id === id)?.closeOut) {
        const done = store.sceneActive(id, scope());
        b.classList.toggle('active', !done);
        b.classList.toggle('dim', done);
      } else b.classList.toggle('active', store.sceneActive(id, scope()));
    }

    for (const [id, { b, count }] of roomButtons) {
      b.classList.toggle('active', ui.room === id);
      const n = lamps.filter((l) => (id === 'all' || l.room === id) && state.lights[l.id].on).length;
      count.textContent = n;
      count.classList.toggle('zero', n === 0 || id === 'all');
    }
    for (const [id, { b, count }] of floorButtons) {
      b.classList.toggle('active', ui.level === id);
      b.setAttribute('aria-pressed', String(ui.level === id));
      const n = lamps.filter((l) => l.level === id && state.lights[l.id].on).length;
      count.textContent = n;
      count.classList.toggle('zero', n === 0);
    }

    const scoped = lamps.filter(inScope);
    const scopedOn = scoped.filter((l) => state.lights[l.id].on).length;
    listTitle.replaceChildren(h('b', ui.room === 'all' ? 'Whole home' : roomName.get(ui.room)), ` · ${scopedOn} of ${scoped.length} on`);

    for (const t of tiles.values()) t.update();
    for (const fn of groupUpdaters) fn();
    sheetView?.update();
    const m = css(mood());
    card.style.setProperty('--mood', m);
  }

  store.on(() => update());
  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !goBack()) onMenu(null, 'escape'); // house3d: one step back, like the back button
  });

  layoutTiles();
  update();

  return {
    canvas,
    card,
    attach(w) { world = w; card.classList.remove('booting'); levelShown(w.level); goHome(); restoreNav(); },
    /** house3d: where each item's auto-off timer comes from: Map(item id -> source). */
    setTimerSources(src) { timerSources = src; for (const id of src.keys()) tiles.get(id)?.update(); }, // a sheet opened later shows its timer
    /** house3d: the auto-off timers counting down now: Map(item id -> { left, total, how }). */
    setTimers(active) {
      const touched = new Set([...timers.keys(), ...active.keys()]);
      timers = active;
      for (const id of touched) tiles.get(id)?.update();
      if (ui.sheet?.kind === 'light' && (touched.has(ui.sheet.id) || timerSources.has(ui.sheet.id))) sheetView?.update();
    },
    /** The model went to another floor by itself (a room or a device on it was picked). */
    levelShown,
    viewMoved(moved) { viewReset.classList.toggle('show', moved); },
    showTooltip,
    openSheet,
    closeSheet,
    /** house3d: one step back from a sheet (see goBack); false when no sheet is open. */
    back: goBack,
    selectRoom,
    toggleLight,
    get room() { return ui.room; },
    /** house3d: the TV system a plan item is part of, or null. */
    systemOf(id) { return av.systemOf.get(id) || null; },
    setNotch(x) { card.style.setProperty('--notch-x', `${x}px`); },
    setAgentLive(live) { aiBadge.hidden = !live; },
    /** The stage and the controls moved (a Duo folded or opened): the controls settle in place. */
    relayout() {
      card.classList.remove('relayout');
      void card.offsetWidth; // restarts the animation
      card.classList.add('relayout');
      clearTimeout(card.relayoutTimer);
      card.relayoutTimer = setTimeout(() => card.classList.remove('relayout'), 600);
    },
    /** `ai`: something an AI assistant did (who, what), instead of an error. */
    /** house3d: chips for Home Assistant groups. hooks: { toggle(group, on), show(group, on) } */
    setGroups(groups, hooks) {
      groupUpdaters.length = 0;
      groupHooks = hooks;
      groupsById = new Map(groups.map((g) => [g.id, g]));
      groupsRow.replaceChildren(...groups.map((g) => {
        const dot = h('span.group-dot', { style: { background: g.color } });
        const count = h('span.group-n');
        let hold = 0;
        let held = false;
        let downAt = 0;
        const b = h('button.group', {
          title: `${g.name}: ${g.members.length} devices · tap to switch, press and hold for brightness and colour`,
          onclick: (e) => {
            const long = e.detail !== 0 && downAt && performance.now() - downAt >= 450; // detail 0: a key, not a press
            downAt = 0;
            if (held) { held = false; return; }
            // house3d: a busy 3D view can run the hold timer late: a press held that long still opens the sheet
            if (long) { clearTimeout(hold); haptic('medium'); openSheet({ kind: 'group', id: g.id }); return; }
            haptic('medium');
            const on = !g.members.some((m) => state.lights[m]?.on);
            switchGroup(g, on);
            hooks.show(g, true); setTimeout(() => hooks.show(g, false), 1600);
          },
          onpointerdown: () => { held = false; downAt = performance.now(); hold = setTimeout(() => { held = true; haptic('medium'); openSheet({ kind: 'group', id: g.id }); }, 450); },
          onpointerup: () => clearTimeout(hold),
          onpointercancel: () => { clearTimeout(hold); downAt = 0; },
          onpointerenter: () => hooks.show(g, true),
          onpointerleave: () => { clearTimeout(hold); if (ui.sheet?.id !== g.id) hooks.show(g, false); },
          oncontextmenu: (e) => e.preventDefault(),
        }, dot, h('span.group-name', g.name), count);
        groupUpdaters.push(() => {
          const n = g.members.filter((m) => state.lights[m]?.on).length;
          b.classList.toggle('on', n > 0);
          count.textContent = `${n}/${g.members.length}`;
        });
        return b;
      }));
      groupsRow.style.display = groups.length ? '' : 'none';
      update();
    },
    confirmPower,
    setKioskIcon(on) { fullBtn.replaceChildren(icon(on ? 'minimize' : 'maximize', 17)); },
    /** house3d: a ring of the devices near a touch; `run(target)` gets the one picked. */
    choose(targets, at, run, { onHover = () => {} } = {}) {
      const box = card.getBoundingClientRect();
      const cx = at.x - box.left, cy = at.y - box.top;
      const n = targets.length;
      const R = n <= 2 ? 62 : n <= 4 ? 74 : 88;
      const close = () => { ringEl.classList.add('hidden'); ringEl.replaceChildren(); onHover(null); };
      const items = targets.slice(0, 8).map((t, i) => {
        const cfg = t.kind === 'ac' ? store.acCfg.get(t.id) : store.lightCfg.get(t.id);
        const a = -Math.PI / 2 + (i * 2 * Math.PI) / Math.min(n, 8);
        const on = t.kind === 'ac' ? state.acs[t.id]?.on : state.lights[t.id]?.on;
        const name = (cfg?.name || t.id).length > 16 ? `${(cfg?.name || t.id).slice(0, 15)}…` : cfg?.name || t.id;
        return h(`button.ring-item${on ? '.on' : ''}`, {
          style: { left: `${cx + Math.cos(a) * R}px`, top: `${cy + Math.sin(a) * R}px` },
          onclick: (e) => { e.stopPropagation(); close(); run(t); },
          onpointerenter: () => onHover(t),
          onpointerleave: () => onHover(null),
        }, h('span.ring-icon', icon(t.kind === 'ac' ? (cfg?.type === 'thermostat' ? 'thermo' : 'ac') : cfg?.type || 'bulb', 17)), h('span.ring-name', name));
      });
      ringEl.replaceChildren(h('div.ring-dot', { style: { left: `${cx}px`, top: `${cy}px` } }), ...items);
      ringEl.classList.remove('hidden');
      ringEl.onpointerdown = (e) => { if (e.target === ringEl) close(); };
      haptic('medium');
    },
    toast,
    anchorMenu: clip,
  };
}
