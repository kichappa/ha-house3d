// house3d: the TV system's sheet (one power button, what to watch, the remote) and the TV setup page
// (which boxes there are and which HDMI input each is plugged into). Wiring is drawn top to bottom:
// the boxes with nothing plugged into them on top, the TV at the bottom. Tap a box's plug (the dot
// under it), then the input it goes into; tap a cable to unplug it.

import { h, clamp } from './dom.js';
import { icon } from './icons.js';
import { haptic } from '../bridge.js';
import { AV_KINDS, AV_POWER, AV_PANEL, loadRawConfig } from '../config.js';
import { getHass, entityState, saveStoredPlan, serviceCall } from '../ha.js';
import { deviceOn, powerPath, entityCanPowerOff, sourceOfPort, sources, selectSource, systemOnAction, systemOffAction,
  ownSources, ownSourceChoices, sourceName, selectOwnSource } from '../av.js';

const POWER_LABEL = { auto: 'Automatic', entity: 'Home Assistant', cec: 'HDMI-CEC', none: 'Leave it on' };
const SVG = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}) => {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};

/** ctx: { store, config, toast, openSheet, closeSheet, menuPicker, mediaSheet, roomName, confirmEl } */
export function createAvUi(ctx) {
  const { store, config, toast } = ctx;
  const info = ctx.info || toast; // news (not an error)
  const systemsById = new Map((config.systems || []).map((s) => [s.id, s]));
  const systemOf = new Map();
  for (const s of config.systems || []) for (const it of s.items) systemOf.set(it, s);
  const lightOf = new Map(); // lamps that go with a TV (its LED strip, a backlight)
  for (const s of config.systems || []) for (const id of s.lights || []) lightOf.set(id, s);
  const err = (what) => (e) => toast(`${what}: ${e?.message || e?.code || e}`);

  // ---------- power ----------

  function ask(title, detail, okLabel, run) {
    const el = ctx.confirmEl;
    const close = () => { el.classList.add('hidden'); el.replaceChildren(); };
    el.replaceChildren(h('div.confirm-box',
      h('div.confirm-title', title),
      detail ? h('div.confirm-detail', detail) : null,
      h('div.confirm-actions',
        h('button.pill', { onclick: close }, 'Cancel'),
        h('button.pill.primary', { onclick: () => { close(); run(); } }, okLabel))));
    el.classList.remove('hidden');
    const opened = performance.now();
    el.onclick = (e) => { if (e.target === el && performance.now() - opened > 450) close(); };
  }

  /** Everything the off button reaches, by name, for the question before it: worded like Close out's
   *  ("Turns off …. Leaves … on."), the lamps that go with the TV included. */
  function offList(sys) {
    const names = sys.devices.filter((d) => powerPath(d) !== 'none').map((d) => d.name);
    const lit = (sys.lights || []).filter((id) => store.state.lights[id]?.on).map((id) => store.lightCfg.get(id).name);
    const kept = sys.devices.filter((d) => powerPath(d) === 'none').map((d) => d.name);
    const off = [...names, ...lit];
    return [off.length ? `Turns off ${off.join(', ')}.` : '', kept.length ? `Leaves ${kept.join(', ')} on.` : ''].filter(Boolean).join(' ') || null;
  }

  // the TV's lights go off with it (the HA follower automations do the same when the TV goes off)
  const lightsOff = (sys) => { for (const id of sys.lights || []) if (store.state.lights[id]?.on) store.setLight(id, { on: false }); };

  function power(sys, on = !store.state.systems[sys.id]?.on) {
    ask(`Turn ${sys.name} ${on ? 'on' : 'off'}?`, on ? null : offList(sys), on ? 'Turn on' : 'Turn off', () => {
      haptic('medium');
      if (!on) lightsOff(sys);
      (on ? systemOnAction(sys) : systemOffAction(sys)).then((note) => note && info(note)).catch(err(sys.name));
    });
  }

  /** Close out: the systems it found on, switched off without asking again. */
  function closeOut(ids) {
    for (const id of ids) {
      const sys = systemsById.get(id);
      if (sys) systemOffAction(sys).catch(err(sys.name));
    }
  }

  // ---------- the tile ----------

  function tile(sys, { isPhone, roomLabel }) {
    const cfg = { id: sys.id, name: sys.name, room: sys.room, type: 'tv' };
    const sub = h('div.tile-sub');
    const more = !isPhone
      ? h('button.tile-more', { 'aria-label': `${sys.name} controls`, onclick: (e) => { e.stopPropagation(); ctx.openSheet({ kind: 'system', id: sys.id }); } }, icon('sliders', 15))
      : null;
    const el = h('div.tile.system', { role: 'button', tabindex: 0, 'aria-label': sys.name, vars: { '--c': '#7fb0ff' } },
      h('div.bubble', icon('tv', 19)), h('div.tile-text', h('div.tile-name', sys.name), sub), more, h('div.tile-level'));
    // tap: power (it asks); press and hold on a phone: the sheet
    // A busy 3D view can deliver the release before the hold timer runs: the press's length decides too.
    let hold = 0, held = false, downAt = 0, down = false;
    const openIt = () => { held = true; el.classList.remove('pressed'); haptic('medium'); ctx.openSheet({ kind: 'system', id: sys.id }); };
    // a tap: off, it asks to switch the system on; on, it opens the controls (off is the panel's power button)
    const tapped = () => { if (store.state.systems[sys.id]?.on) { haptic('light'); ctx.openSheet({ kind: 'system', id: sys.id }); } else power(sys, true); };
    el.addEventListener('pointerdown', (ev) => {
      if (ev.target.closest('.tile-more') || ev.button !== 0) return;
      held = false; down = true; downAt = performance.now();
      el.classList.add('pressed');
      hold = setTimeout(openIt, 420);
    });
    const end = (ev) => {
      clearTimeout(hold);
      el.classList.remove('pressed');
      if (!down) return;
      down = false;
      if (ev.type !== 'pointerup' || held || ev.target.closest('.tile-more')) return;
      if (performance.now() - downAt >= 420) openIt(); else tapped();
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('pointerleave', () => { clearTimeout(hold); down = false; el.classList.remove('pressed'); });
    el.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); tapped(); } });
    return {
      el, cfg, kind: 'system',
      update() {
        const st = store.state.systems[sys.id];
        el.classList.toggle('on', Boolean(st?.on));
        el.style.setProperty('--level', st?.on ? '1' : '0');
        const status = !st ? 'Off' : st.on ? (st.label ? `On · ${st.label}` : 'On') : 'Off';
        sub.textContent = roomLabel() ? `${status} · ${roomLabel()}` : status;
      },
    };
  }

  // ---------- the sheet ----------

  function systemSheet(sid) {
    const sys = systemsById.get(sid);
    const sub = h('div.sheet-sub');
    const powerBtn = h('button.round.power', { 'aria-label': 'Power', onclick: () => power(sys) }, icon('power', 21, 2.2));
    const setupBtn = h('button.round', { 'aria-label': 'TV setup', title: 'TV setup: what is plugged into what', onclick: () => ctx.openSheet({ kind: 'avsetup', id: sid }) }, icon('cable', 17));
    const head = h('div.sheet-head',
      h('button.round', { 'aria-label': 'Back', onclick: ctx.closeSheet }, icon('back', 19, 2.2)),
      h('div.sheet-title', h('div.sheet-name', sys.name), sub), setupBtn, powerBtn);
    // the remote, volume and backlight of the item that has them (the Onn's, on the TV in 3D)
    // volume always goes to the system's sound device (a soundbar or receiver with a media player), whatever
    // the remote belongs to; without a remote item, the sound device's own controls stand in
    const items = sys.items.map((id) => store.lightCfg.get(id)).filter(Boolean);
    const audio = sys.devices.find((d) => d.kind === 'audio' && (d.entity || '').startsWith('media_player.'));
    const isPlayer = (c) => (c?.link?.id || '').startsWith('media_player.');
    const main = items.find((c) => c.remote || c.volumeScript) || (audio?.item && isPlayer(store.lightCfg.get(audio.item)) ? store.lightCfg.get(audio.item) : null)
      || items.find(isPlayer);
    const inner = main ? ctx.mediaSheet(main.id, { volumeEntity: audio && audio.item !== main.id ? audio.entity : null }) : null;
    const chips = new Map();
    const srcRow = h('div.av-sources', sources(sys).map((d) => {
      const b = h('button.av-src', { onclick: () => {
        haptic('light');
        selectSource(sys, d.id).then((note) => { if (note) info(note); }).catch(err(d.name));
      } }, icon(AV_KINDS[d.kind]?.icon || 'cable', 17), h('span', d.name));
      chips.set(d.id, b);
      return b;
    }), sys.devices.filter((d) => d.entity && d.inputs).flatMap((d) => ownSources(d).map((src) => {
      // a soundbar's own source (Bluetooth for music): picked here like a box
      const id = `${d.id}:${src}`;
      const b = h('button.av-src', { onclick: () => {
        haptic('light');
        selectOwnSource(sys, d.id, src).catch(err(d.name));
      } }, icon(/^(bt|bluetooth)$/i.test(src) ? 'bluetooth' : 'audio', 17), h('span', sourceName(src)));
      chips.set(id, b);
      return b;
    })));
    const rows = new Map();
    const devList = h('div.av-devices', sys.devices.map((d) => {
      const state = h('span.av-dev-state');
      const item = d.item && d.item !== main?.id && (store.lightCfg.get(d.item)?.link?.id || '').startsWith('media_player.') ? d.item : null;
      // its sheet carries the name it has here (not the 3D item's), and back comes back here
      const row = h(`button.av-dev${item ? '.link' : ''}`, { disabled: !item, onclick: () => item && ctx.openSheet({ kind: 'light', id: item, name: d.name, back: { kind: 'system', id: sid } }) },
        h('span.av-dev-icon', icon(AV_KINDS[d.kind]?.icon || 'cable', 16)), h('span.av-dev-name', d.name), state, item ? icon('next', 15) : null);
      rows.set(d.id, state);
      return row;
    }));
    const lamps = (sys.lights || []).map((id) => lightRow(id, sid));
    // sections in the order the TV setup page sets (remote first unless changed there)
    const p = inner?.parts || {};
    const sections = {
      remote: [...(p.remote || []), ...(p.volume || [])],
      watch: chips.size ? [h('div.field-label', h('span', 'Watch')), srcRow] : [],
      lights: lamps.length ? [h('div.field-label', h('span', 'Lights'), h('span.field-hint', 'tap a name for colours')), h('div.av-lights', lamps.map((r) => r.el))] : [],
      playback: p.playback || [],
      picture: p.picture || [],
      inputs: p.inputs || [],
      devices: [h('div.field-label', h('span', 'In this system'), h('span.field-hint', '› opens its own settings')), devList, ...(p.note || [])],
    };
    const order = sys.panel || AV_PANEL.map(([id]) => id);
    const nodes = [head, ...order.filter((id) => !(sys.panelHidden || []).includes(id)).flatMap((id) => sections[id] || [])].filter(Boolean);
    return {
      nodes, live: true,
      update() {
        const st = store.state.systems[sid];
        powerBtn.classList.toggle('on', Boolean(st?.on));
        sub.replaceChildren(ctx.roomName.get(sys.room), ' · ', h('b', st?.on ? 'On' : 'Off'), st?.on && st.label ? ` · ${st.label}` : '');
        for (const [id, b] of chips) b.classList.toggle('on', Boolean(st?.on && st.source === id));
        for (const d of sys.devices) {
          const on = deviceOn(d);
          rows.get(d.id).textContent = on === true ? 'On' : on === false ? 'Off' : d.entity ? 'Offline' : st?.on && st.source === d.id ? 'In use' : 'No link';
        }
        inner?.update();
        for (const r of lamps) r.update();
      },
    };
  }

  /** A lamp that goes with the TV, in the TV's panel: power, brightness, and its "follow the picture" switch. */
  function lightRow(id, sid) {
    const cfg = store.lightCfg.get(id);
    const st = () => store.state.lights[id];
    const dimmable = cfg.capabilities.includes('brightness');
    const state = h('small');
    // switched as its tile switches it (asks first when its plan says so: confirm / confirmOff)
    const toggle = () => (ctx.toggleLight ? ctx.toggleLight(id) : (haptic('light'), store.toggleLight(id)));
    const powerBtn = h('button.round.av-light-power', { 'aria-label': `${cfg.name} on or off`, onclick: toggle }, icon('power', 16, 2.2));
    let dragging = 0;
    const slider = dimmable && ctx.createSlider ? ctx.createSlider({ min: 5, max: 100, value: Math.round((st().brightness || 0.8) * 100), gradient: ctx.DIM_GRADIENT, detent: 5,
      onInput: (v) => { dragging = Date.now(); store.setLight(id, { on: true, brightness: v / 100 }); } }) : null;
    const followBtn = cfg.follow ? h('button.disp-toggle.follow', {
      onclick: () => { haptic('tick'); followBtn.classList.toggle('on'); serviceCall('input_boolean', 'toggle', {}, cfg.follow).catch(err(cfg.name)); },
    }, h('span.disp-knob'), h('span', h('b', cfg.followLabel || 'Follow the TV picture'), h('small', cfg.followHint || 'its colour comes from the TV picture'))) : null;
    const el = h('div.av-light',
      h('div.av-light-head',
        h('button.av-light-name', { onclick: () => ctx.openSheet({ kind: 'light', id, back: sid ? { kind: 'system', id: sid } : null }) }, h('span.av-dev-icon', icon(cfg.type, 16)), h('span', h('b', cfg.name), state)),
        powerBtn),
      slider?.el, followBtn);
    return {
      el,
      update() {
        const s = st();
        powerBtn.classList.toggle('on', s.on);
        el.classList.toggle('on', s.on);
        state.textContent = !s.on ? 'Off' : dimmable ? `${Math.round(s.brightness * 100)}%` : 'On';
        if (slider && Date.now() - dragging > 1500) slider.set(Math.round((s.on ? s.brightness : s.brightness || 0.05) * 100));
        if (followBtn) followBtn.classList.toggle('on', entityState(cfg.follow)?.state === 'on');
      },
    };
  }

  // ---------- the setup page ----------

  const uid = (list, base) => { let i = 1; while (list.some((d) => d.id === `${base}${i > 1 ? i : ''}`)) i++; return `${base}${i > 1 ? i : ''}`; };

  // only entities a person would pick: not hidden, not a device's config/diagnostic switches ("Auto-update enabled")
  function entityChoices(domains) {
    const hass = getHass();
    if (!hass) return [];
    return Object.entries(hass.states).filter(([eid]) => domains.includes(eid.split('.')[0])
      && !hass.entities?.[eid]?.hidden && !hass.entities?.[eid]?.entity_category && !eid.startsWith('media_player.browser_mod_'))
      .map(([eid, s]) => [eid, `${s.attributes?.friendly_name || eid}`])
      .sort((a, b) => a[1].localeCompare(b[1]));
  }
  // a TV, soundbar, streamer or console links to its media player; a computer or anything else may be a smart plug
  const entityDomains = (kind) => (['pc', 'other'].includes(kind) ? ['media_player', 'switch'] : ['media_player']);

  /** A new system for a room ("new:<room id>"), started from the TV and soundbar items already in it. */
  function blankSystem(room) {
    let id = `tv_${room}`.replace(/[^a-z0-9_]/gi, '_');
    for (let i = 2; systemsById.has(id); i++) id = `tv_${room}_${i}`;
    const here = config.lights.filter((l) => l.room === room && !systemOf.has(l.id));
    const devices = [];
    for (const l of here.filter((x) => x.type === 'tv')) devices.push({ id: uid(devices, 'tv'), name: l.name, kind: 'display', inputs: 4, power: 'cec', item: l.id });
    for (const l of here.filter((x) => x.type === 'soundbar')) {
      devices.push({ id: uid(devices, 'soundbar'), name: l.name, kind: 'audio', inputs: 2, power: 'auto', item: l.id,
        entity: (l.link?.id || '').startsWith('media_player.') ? l.link.id : null });
    }
    const items = [...devices.map((d) => d.item), ...here.filter((l) => l.type === 'speaker' && devices.some((d) => d.item === l.poweredBy)).map((l) => l.id)];
    return { id, name: 'TV', room, items, devices, links: [], defaultSource: null };
  }

  function setupSheet(sid) {
    const base = systemsById.get(sid);
    const draft = structuredClone(base || (sid.startsWith('new:') ? blankSystem(sid.slice(4)) : { id: sid, name: 'TV', room: null, items: [], devices: [], links: [], defaultSource: null }));
    let armed = null; // a device whose plug is in hand
    let open = null;  // the device being edited
    let dirty = false;
    const admin = Boolean(getHass()?.user?.is_admin);
    const byId = () => new Map(draft.devices.map((d) => [d.id, d]));
    const changed = () => { dirty = true; render(); };

    const saveBtn = h('button.pill.primary', { disabled: !admin, onclick: () => save() }, 'Save');
    const head = h('div.sheet-head',
      h('button.round', { 'aria-label': 'Back', onclick: () => leave() }, icon('back', 19, 2.2)),
      h('div.sheet-title', h('div.sheet-name', 'TV setup'), h('div.sheet-sub', [ctx.roomName.get(draft.room), 'what is plugged into what'].filter(Boolean).join(' · '))),
      saveBtn);
    const back = () => (base ? ctx.openSheet({ kind: 'system', id: sid }) : ctx.closeSheet());
    // also what Escape and the edge swipe do (the panel's goBack): unsaved wiring is never dropped unasked
    const leave = () => (dirty ? ask('Leave without saving?', 'Your wiring changes are not saved yet.', 'Leave', back) : back());
    const nameIn = h('input.av-input', { value: draft.name, 'aria-label': 'System name', oninput: (e) => { draft.name = e.target.value || 'TV'; dirty = true; } });
    const hint = h('div.av-hint');
    const diagram = h('div.av-diagram');
    const list = h('div.av-list');
    const lightsBox = h('div.disp-seg.av-pick-lights');
    const panelBox = h('div.av-panel-order');
    draft.panel = draft.panel?.length ? [...draft.panel] : AV_PANEL.map(([id]) => id);
    draft.panelHidden = [...(draft.panelHidden || [])];
    const nodes = [head,
      h('div.field-label', h('span', 'Name')), nameIn,
      h('div.field-label', h('span', 'Wiring'), h('span.field-hint', 'plug: tap the dot under a box, then an input')), hint, diagram,
      h('div.field-label', h('span', 'Devices'), h('span.field-hint', 'tap one to change it')), list,
      h('button.av-add', { onclick: () => {
        const id = uid(draft.devices, 'device');
        draft.devices.push({ id, name: 'New device', kind: 'other', inputs: 0, power: 'auto' });
        open = id; changed();
      } }, icon('plus', 16, 2.4), h('span', 'Add a device')),
      h('div.field-label', h('span', 'Lights with the TV'), h('span.field-hint', 'in its panel, off with it')), lightsBox,
      h('div.field-label', h('span', 'Panel order'), h('span.field-hint', 'top to bottom; the eye shows or hides')), panelBox,
      admin ? null : h('p.timer-note', 'Only a Home Assistant admin can save changes here.')].filter(Boolean);

    async function save() {
      saveBtn.disabled = true;
      try {
        const raw = structuredClone(await loadRawConfig()); // the plan as saved now: only the systems change
        const out = { id: draft.id, name: draft.name, room: draft.room, items: draft.items, lights: draft.lights || [], defaultSource: draft.defaultSource,
          panel: draft.panel, panelHidden: draft.panelHidden,
          devices: draft.devices.map(({ state, ...d }) => ({ ...d, ...(state === false ? { state: false } : {}) })), links: draft.links };
        raw.systems = [...(raw.systems || []).filter((s) => s.id !== draft.id), out];
        await saveStoredPlan(raw);
        dirty = false;
        info('TV setup saved · reloading');
        setTimeout(() => location.reload(), 700);
      } catch (e) {
        saveBtn.disabled = false;
        err('Save')(e);
      }
    }

    function plug(to, port) {
      if (!armed || armed === to) return;
      draft.links = draft.links.filter((l) => l.from !== armed && !(l.to === to && l.port === port));
      draft.links.push({ from: armed, to, port });
      haptic('medium');
      info(`${byId().get(armed).name} plugged into ${byId().get(to).name} HDMI ${port}`);
      armed = null;
      changed();
    }

    // Rows by depth (cables to the end of the chain: the TV at the bottom, the boxes nothing is plugged
    // into on top; boxes on no chain sit apart in a dashed row above). Each device has one cable out, into
    // the row below, so ordering every row by where its cable lands (which box, then which input), from
    // the bottom up, leaves no two cables crossing; each box then sits over its input where there is room.
    const BOX_H = 54, ROW_GAP = 62, PORT_W = 34, GAP = 12;
    const boxW = (d, W) => Math.min(W - 8, Math.max(96, d.inputs * (PORT_W + 6) + 18, Math.ceil(46 + d.name.length * 7.4 + (d.entity ? 14 : 0))));
    const portX = (p, d, port) => { const span = d.inputs * (PORT_W + 6) - 6; return p.x + (p.w - span) / 2 + (port - 1) * (PORT_W + 6) + PORT_W / 2; };

    function layout(W) {
      const devs = byId();
      const outOf = (id) => draft.links.find((l) => l.from === id);
      const depth = new Map();
      for (const d of draft.devices) {
        let n = 0, at = d.id; const seen = new Set();
        while (outOf(at) && !seen.has(at)) { seen.add(at); at = outOf(at).to; n++; }
        depth.set(d.id, devs.get(at)?.kind === 'display' || draft.links.some((l) => l.to === at) || n ? n : -1);
      }
      const maxD = Math.max(0, ...depth.values());
      const rows = [];
      for (let dd = 0; dd <= maxD; dd++) rows.push(draft.devices.filter((d) => depth.get(d.id) === dd));
      const loose = draft.devices.filter((d) => depth.get(d.id) === -1);
      // order, bottom up
      for (let dd = 1; dd <= maxD; dd++) {
        const below = rows[dd - 1].map((d) => d.id);
        const key = (d) => { const l = outOf(d.id); return below.indexOf(l.to) * 100 + l.port; };
        rows[dd].sort((a, b) => key(a) - key(b));
      }
      // place, bottom up: the bottom row centred, every other box as near over its input as it fits
      const pos = new Map();
      const place = (row, want) => {
        const ws = row.map((d) => boxW(d, W));
        const xs = [];
        row.forEach((d, i) => { xs[i] = Math.max(want(d, ws[i]), i ? xs[i - 1] + ws[i - 1] + GAP : 4); });
        const over = xs.length ? xs[xs.length - 1] + ws[ws.length - 1] - (W - 4) : 0;
        if (over > 0) { const shift = Math.min(over, xs[0] - 4); for (let i = 0; i < xs.length; i++) xs[i] -= shift; }
        row.forEach((d, i) => pos.set(d.id, { x: xs[i], w: ws[i] }));
      };
      const centred = (row) => {
        const total = row.reduce((a, d) => a + boxW(d, W), 0) + (row.length - 1) * GAP;
        let x = Math.max(4, (W - total) / 2);
        return (d, w) => { const at = x; x += w + GAP; return at; };
      };
      if (rows[0].length) place(rows[0], centred(rows[0]));
      for (let dd = 1; dd <= maxD; dd++) {
        place(rows[dd], (d, w) => { const l = outOf(d.id); const sp = pos.get(l.to); return portX(sp, devs.get(l.to), l.port) - w / 2; });
      }
      if (loose.length) place(loose, centred(loose));
      // rows top to bottom: loose, deepest ... the TV
      const order = [...(loose.length ? [loose] : []), ...rows.slice().reverse().filter((r) => r.length)];
      let y = 30;
      for (const row of order) { for (const d of row) pos.get(d.id).y = y; y += BOX_H + ROW_GAP; }
      return { pos, loose: new Set(loose.map((d) => d.id)), H: y - ROW_GAP + 26 };
    }

    function renderDiagram() {
      const W = Math.max(280, diagram.clientWidth || 340);
      const { pos, loose, H } = layout(W);
      const box = h('div.av-canvas', { style: { height: `${H}px`, width: `${Math.max(W, ...[...pos.values()].map((p) => p.x + p.w + 4))}px` } });
      const wires = svg('svg', { class: 'av-wires', width: '100%', height: H });
      const portAt = (id, port) => { const p = pos.get(id); return [portX(p, byId().get(id), port), p.y - 2]; };
      for (const l of draft.links) {
        const a = pos.get(l.from); if (!a || !pos.get(l.to)) continue;
        const [x1, y1] = [a.x + a.w / 2, a.y + BOX_H + 8];
        const [x2, y2] = portAt(l.to, l.port);
        const dy = Math.max(30, (y2 - y1) / 2);
        const d = `M${x1},${y1} C${x1},${y1 + dy} ${x2},${y2 - dy} ${x2},${y2}`;
        const hit = svg('path', { d, class: 'av-wire-hit' });
        hit.addEventListener('click', () => {
          haptic('tick');
          const from = byId().get(l.from)?.name, to = byId().get(l.to)?.name;
          draft.links = draft.links.filter((x) => x !== l);
          info(`Unplugged ${from} from ${to} HDMI ${l.port}`);
          changed();
        });
        wires.append(svg('path', { d, class: 'av-wire' }), hit);
      }
      box.append(wires);
      for (const d of draft.devices) {
        const p = pos.get(d.id);
        const on = deviceOn(d);
        const el = h(`div.av-box${d.kind === 'display' ? '.display' : ''}${armed === d.id ? '.armed' : ''}${loose.has(d.id) ? '.loose' : ''}${open === d.id ? '.open' : ''}`,
          { style: { left: `${p.x}px`, top: `${p.y}px`, width: `${p.w}px`, height: `${BOX_H}px` },
            onclick: () => { open = open === d.id ? null : d.id; render(); } },
          h('span.av-box-icon', icon(AV_KINDS[d.kind]?.icon || 'cable', 16)),
          h('span.av-box-name', d.name),
          on != null ? h(`i.av-led${on ? '.on' : ''}`) : null);
        box.append(el);
        // inputs along the top edge
        for (let port = 1; port <= d.inputs; port++) {
          const [cx, cy] = portAt(d.id, port);
          const used = draft.links.find((l) => l.to === d.id && l.port === port);
          box.append(h(`button.av-port${used ? '.used' : ''}${armed && armed !== d.id ? '.target' : ''}`, {
            style: { left: `${cx - PORT_W / 2}px`, top: `${cy - 13}px`, width: `${PORT_W}px` }, 'aria-label': `${d.name} HDMI ${port}`,
            title: `HDMI ${port}${sourceOfPort(d, port) ? ` · ${sourceOfPort(d, port)}` : ''}`,
            onclick: (e) => { e.stopPropagation(); if (armed) plug(d.id, port); else if (used) info(`${byId().get(used.from)?.name} is in HDMI ${port}`); else info('Tap the dot under a box first, then this input'); },
          }, String(port)));
        }
        // its plug, under it (a TV at the end of the chain has none worth drawing)
        if (d.kind !== 'display') {
          box.append(h(`button.av-out${armed === d.id ? '.armed' : ''}`, {
            style: { left: `${p.x + p.w / 2 - 13}px`, top: `${p.y + BOX_H - 4}px` }, 'aria-label': `Plug ${d.name} in`,
            onclick: (e) => { e.stopPropagation(); haptic('tick'); armed = armed === d.id ? null : d.id; render(); },
          }));
        }
      }
      diagram.replaceChildren(box);
      hint.textContent = armed ? `Now tap the HDMI input ${byId().get(armed).name} is plugged into (or its dot again to cancel)` : '';
      hint.hidden = !armed;
    }

    function chipRow(options, cur, pick) {
      return h('div.disp-seg', options.map(([v, label]) => h(`button.pill${v === cur ? '.on' : ''}`, { onclick: () => { haptic('tick'); pick(v); } }, label)));
    }

    function editor(d) {
      const set = (patch) => { Object.assign(d, patch); changed(); };
      const ents = entityChoices(entityDomains(d.kind));
      if (d.entity && !ents.some(([e]) => e === d.entity)) ents.unshift([d.entity, entityState(d.entity)?.attributes?.friendly_name || d.entity]);
      const entPick = ctx.menuPicker('Home Assistant entity', (v) => set({ entity: v || null }));
      entPick.set([['', 'None (no smart link)'], ...ents], d.entity || '');
      const adbPick = ctx.menuPicker('ADB entity', (v) => set({ adb: v || null }));
      adbPick.set([['', 'None'], ...entityChoices(['media_player']).filter(([e]) => getHass()?.entities?.[e]?.platform === 'androidtv')], d.adb || '');
      const itemPick = ctx.menuPicker('Shown in 3D as', (v) => {
        draft.items = draft.items.filter((x) => x !== d.item);
        set({ item: v || null });
        if (v && !draft.items.includes(v)) draft.items.push(v);
      });
      itemPick.set([['', 'Not in 3D'], ...config.lights.filter((l) => l.room === draft.room && (l.device || l.type === 'tv')).map((l) => [l.id, l.name])], d.item || '');
      const auto = d.power === 'auto' ? ` · here: ${POWER_LABEL[powerPath(d)]}` : '';
      const srcList = entityState(d.entity)?.attributes?.source_list;
      const portRows = d.inputs && Array.isArray(srcList) ? Array.from({ length: d.inputs }, (_, i) => {
        const p = ctx.menuPicker(`HDMI ${i + 1} input name`, (v) => { d.sources = { ...(d.sources || {}) }; if (v) d.sources[i + 1] = v; else delete d.sources[i + 1]; changed(); });
        p.set([['', `Automatic${sourceOfPort({ ...d, sources: {} }, i + 1) ? ` (${sourceOfPort({ ...d, sources: {} }, i + 1)})` : ''}`], ...srcList.map((x) => [x, x])], d.sources?.[i + 1] || '');
        return h('div.av-field', h('span', `HDMI ${i + 1}`), p.el);
      }) : [];
      const isSource = !d.inputs;
      return h('div.av-edit',
        // typing renames in place: rebuilding the form here would swallow the next tap
        h('div.av-field', h('span', 'Name'), h('input.av-input', { value: d.name, oninput: (e) => {
          d.name = e.target.value || d.id; dirty = true;
          const title = list.querySelector('.av-row.open b');
          if (title) title.textContent = d.name;
          renderDiagram();
        } })),
        h('div.av-field', h('span', 'What it is'), chipRow(Object.entries(AV_KINDS).map(([k, v]) => [k, v.name]), d.kind, (k) => set({ kind: k, inputs: d.inputs || AV_KINDS[k].inputs }))),
        h('div.av-field', h('span', 'HDMI inputs'), h('div.av-stepper',
          h('button.round', { 'aria-label': 'Fewer', onclick: () => { const n = clamp(d.inputs - 1, 0, 8); draft.links = draft.links.filter((l) => !(l.to === d.id && l.port > n)); set({ inputs: n }); } }, icon('minus', 15, 2.2)),
          h('b', String(d.inputs)),
          h('button.round', { 'aria-label': 'More', onclick: () => set({ inputs: clamp(d.inputs + 1, 0, 8) }) }, icon('plus', 15, 2.2)))),
        h('div.av-field', h('span', 'Home Assistant'), entPick.el),
        ...portRows,
        d.inputs && d.entity && ownSourceChoices(d).length ? h('div.av-field', h('span', 'Its own sources under Watch'),
          h('div.disp-seg', ownSourceChoices(d).map((src) => {
            const on = ownSources(d).includes(src);
            return h(`button.pill${on ? '.on' : ''}`, { onclick: () => {
              haptic('tick');
              const cur = ownSources(d);
              d.ownSources = on ? cur.filter((x) => x !== src) : [...cur, src];
              changed();
            } }, sourceName(src));
          }))) : null,
        h('div.av-field', h('span', `Turned off with the system${auto}`), chipRow(AV_POWER.map((k) => [k, POWER_LABEL[k]]), d.power || 'auto', (k) => set({ power: k }))),
        h('p.timer-note', d.entity && !entityCanPowerOff(d.entity) && (d.power || 'auto') !== 'none'
          ? 'Its Home Assistant link cannot switch it off, so the HDMI-CEC standby from the hub does.'
          : 'HDMI-CEC: the standby signal the hub sends to everything on the HDMI chain when it goes to sleep. Leave it on: for a PC that also serves things (it may still sleep if it obeys HDMI-CEC).'),
        isSource ? h('div.av-field', h('span', 'Sends HDMI-CEC standby to all (hub)'),
          chipRow([[true, 'Yes, over ADB'], [false, 'No']], d.hub === true, (v) => set({ hub: v }))) : null,
        d.hub ? h('div.av-field', h('span', 'ADB link (Android TV integration)'), adbPick.el) : null,
        isSource ? h('div.av-field', h('span', 'When the system is switched on'),
          chipRow([[true, 'Start with this'], [false, 'No']], draft.defaultSource === d.id, (v) => { draft.defaultSource = v ? d.id : draft.defaultSource === d.id ? null : draft.defaultSource; changed(); })) : null,
        h('div.av-field', h('span', 'Shown in 3D as'), itemPick.el),
        h('button.pill.av-remove', { onclick: () => ask(`Remove ${d.name}?`, 'Its cables go with it.', 'Remove', () => {
          draft.devices = draft.devices.filter((x) => x !== d);
          draft.links = draft.links.filter((l) => l.from !== d.id && l.to !== d.id);
          if (draft.defaultSource === d.id) draft.defaultSource = null;
          draft.items = draft.items.filter((x) => x !== d.item);
          open = null; changed();
        }) }, icon('trash', 14), 'Remove')); // the pill's gap spaces it (a leading space doubled it)
    }

    function renderList() {
      const devs = byId();
      list.replaceChildren(...draft.devices.map((d) => {
        const out = draft.links.find((l) => l.from === d.id);
        const where = out ? `into ${devs.get(out.to)?.name} HDMI ${out.port}` : d.kind === 'display' ? 'the screen' : 'not plugged in';
        const row = h(`button.av-row${open === d.id ? '.open' : ''}`, { onclick: () => { open = open === d.id ? null : d.id; render(); } },
          h('span.av-dev-icon', icon(AV_KINDS[d.kind]?.icon || 'cable', 16)),
          h('span.av-row-text', h('b', d.name), h('small', `${AV_KINDS[d.kind]?.name} · ${where}`)),
          icon(open === d.id ? 'up' : 'down', 15));
        return open === d.id ? h('div.av-row-wrap', row, editor(d)) : row;
      }));
    }

    function renderLights() {
      draft.lights ||= [];
      const lamps = config.lights.filter((l) => l.room === draft.room && !l.plate && !l.dumb && !l.device && !draft.items.includes(l.id));
      lightsBox.replaceChildren(...(lamps.length ? lamps.map((l) => h(`button.pill${draft.lights.includes(l.id) ? '.on' : ''}`, { onclick: () => {
        haptic('tick');
        draft.lights = draft.lights.includes(l.id) ? draft.lights.filter((x) => x !== l.id) : [...draft.lights, l.id];
        changed();
      } }, l.name)) : [h('span.av-none', 'No lights in this room yet')]));
    }

    function renderPanel() {
      const names = new Map(AV_PANEL);
      panelBox.replaceChildren(...draft.panel.map((id, i) => {
        const hidden = draft.panelHidden.includes(id);
        const move = (d) => { const j = i + d; [draft.panel[i], draft.panel[j]] = [draft.panel[j], draft.panel[i]]; haptic('tick'); changed(); };
        return h(`div.av-order-row${hidden ? '.hidden' : ''}`,
          h('span.av-order-n', String(i + 1)),
          h('span.av-order-name', names.get(id)),
          h('button.round', { 'aria-label': hidden ? 'Show' : 'Hide', title: hidden ? 'Hidden: tap to show' : 'Shown: tap to hide',
            onclick: () => { draft.panelHidden = hidden ? draft.panelHidden.filter((x) => x !== id) : [...draft.panelHidden, id]; haptic('tick'); changed(); } },
            icon(hidden ? 'eyeOff' : 'eye', 16)),
          h('button.round', { 'aria-label': 'Up', disabled: i === 0, onclick: () => move(-1) }, icon('up', 16, 2.2)),
          h('button.round', { 'aria-label': 'Down', disabled: i === draft.panel.length - 1, onclick: () => move(1) }, icon('down', 16, 2.2)));
      }));
    }

    function render() { renderDiagram(); renderList(); renderLights(); renderPanel(); }
    // the diagram needs the sheet's width: draw once it is on screen
    requestAnimationFrame(() => render());
    return { nodes, update() {}, live: false, rendered: render, back: leave };
  }

  /** For a TV or soundbar not in a system yet: a button that starts one. */
  function startButton(cfg) {
    if (systemOf.has(cfg.id) || !['tv', 'soundbar'].includes(cfg.type)) return null;
    return h('button.pill.av-start', { onclick: () => ctx.openSheet({ kind: 'avsetup', id: `new:${cfg.room}` }) },
      icon('cable', 14, 2.2), 'Set up as a TV system');
  }

  /** A media player's source by what is wired into it: "HDMI 2 · PS5", else a friendlier name ("Bluetooth"). */
  function inputLabel(entity, src) {
    for (const sys of config.systems || []) {
      const d = sys.devices.find((x) => x.entity === entity && x.inputs);
      if (!d) continue;
      for (let p = 1; p <= d.inputs; p++) {
        if (sourceOfPort(d, p) !== src) continue;
        const from = sys.links.find((l) => l.to === d.id && l.port === p);
        const name = from && sys.devices.find((x) => x.id === from.from)?.name;
        return name ? `HDMI ${p} · ${name}` : `HDMI ${p}`;
      }
    }
    return sourceName(src);
  }

  return { systemsById, systemOf, lightOf, tile, systemSheet, setupSheet, startButton, power, closeOut, inputLabel };
}
