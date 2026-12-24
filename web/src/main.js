import { loadRawConfig, normalize, isLinked } from './config.js';
import { createStore } from './store.js';
import { createWorld } from './three/world.js';
import { createPanel } from './ui/panel.js';
import { createAgent } from './agent/tools.js';
import { h, openMenu } from './ui/dom.js';
import { phoneLayout, sameLayout } from './ui/layout.js';
import { createPullUp } from './ui/pullup.js';
import { icon } from './ui/icons.js';
import { isNative, isPhone, post, incoming, haptic } from './bridge.js';
import { publishWidgets, runWidgetAction } from './widgets.js';
import { bindPlan, watch, resync, findGroups, setGroup, watchSun, watchPresence } from './ha.js';
import { ZONE_COLORS } from './three/zones.js';
import { initKiosk, toggleKiosk } from './kiosk.js';
import { layoutPin, applyUiPrefs } from './prefs.js';
applyUiPrefs(); // house3d: html.lowpower (flat controls over the 3D view) on low-power devices
import { initWake } from './wake.js';
import { watchTimers } from './timers.js';
import { watchLivePixels } from './livepixels.js';
import { watchSystems } from './av.js'; // house3d: TV systems

const DEMO_PLANS = [
  { id: 'home', name: 'Demo · Apartment' },
  { id: 'studio', name: 'Demo · Studio' },
  { id: 'house', name: 'Demo · House on two floors' },
  { id: '142-apartment', name: '142户型 · 三室两卫' },
];
const STAGE_INSETS = [62, 50]; // header above, panel overlap below

const app = document.getElementById('app');
if (isNative) document.documentElement.classList.add('native');
if (isPhone) document.documentElement.classList.add('ios');

// ?safeTop=62&safeBottom=34 stands in for a phone's safe areas when its layout is looked at in a browser.
for (const edge of ['top', 'bottom']) {
  const px = Number(new URLSearchParams(location.search).get(edge === 'top' ? 'safeTop' : 'safeBottom'));
  if (isPhone && px) document.documentElement.style.setProperty(`--safe-${edge}-preview`, `${px}px`);
}

// Height of the status bar / Dynamic Island on a phone; 0 everywhere else.
function safeAreaTop() {
  const probe = document.body.appendChild(h('div', { style: { position: 'fixed', paddingTop: 'var(--safe-top-preview, env(safe-area-inset-top, 0px))' } }));
  const top = parseFloat(getComputedStyle(probe).paddingTop) || 0;
  probe.remove();
  return top;
}

function openMode(mode, room) {
  const u = new URL(location.href);
  u.searchParams.set('mode', mode);
  if (room) u.searchParams.set('room', room);
  location.href = u.toString();
}

function openEditor() {
  const u = new URL(location.href);
  u.searchParams.set('mode', 'editor');
  location.href = u.toString();
}

function fatal(title, error) {
  console.error(error);
  app.replaceChildren(h('div.fatal', h('h1', title),
    'The floor plan could not be loaded. Fix the file and reload, or pick another plan from the menu bar icon.',
    h('code', String(error?.message || error))));
  post('ready', { error: String(error?.message || error) });
}

async function boot() {
  let config;
  let raw;
  try {
    raw = await loadRawConfig();
    config = normalize(structuredClone(raw));
  } catch (error) {
    fatal('Could not open this home', error);
    return;
  }

  const store = createStore(config);
  bindPlan(config);
  const linked = [...config.lights, ...config.acs].some(isLinked);
  // Never invent a starting state for real hardware: it reports its own.
  if (!store.restored && !linked) {
    // First launch: start with something worth looking at.
    const first = config.scenes.find((s) => s.id === 'cozy') || config.scenes[1] || config.scenes[0];
    if (first) store.applyScene(first.id);
    if (config.acs[0]) store.setAC(config.acs[0].id, { on: true, target: 23 });
  }

  let world;
  const panel = createPanel(app, config, store, {
    onFocus: (target) => world?.focus(target),
    onMenu: (anchor, reason) => {
      if (reason === 'escape') post('close');
      else if (reason === 'agent') post('openAgent');
      else if (reason === 'scan') openMode('scan', panel.room !== 'all' ? panel.room : null);
      else if (reason === 'kiosk') {
        const { on, ok } = toggleKiosk();
        panel.setKioskIcon(on);
        // house3d: only the failure is an error (red); on / off is news
        panel.toast(!ok ? 'Could not find Home Assistant’s bars here (open it from the House 3D dashboard)'
          : on ? 'Full screen on this device · tap again to leave' : 'Full screen off', null, ok ? 'info' : null);
      }
      else if (reason === 'layout') panel.openSheet({ kind: 'display' }); // layout, graphics, refresh
      else openEditor(); // house3d: the menu button opens the plan editor
    },
  });

  try {
    world = createWorld(panel.canvas, config, store, {
      level: savedLevel(config),
      onLevel(id) {
        panel.levelShown(id);
        try { localStorage.setItem(levelKey(config), id); } catch { /* private mode */ }
      },
      onHover: panel.showTooltip,
      onView: panel.viewMoved,
      onPick: (target) => handlePick(target),
      onAmbiguous: (targets, at, mode) => panel.choose(targets, at, (t) => (mode === 'hold' ? holdTarget(t) : handlePick(t)), {
        onHover: (t) => { if (t?.kind === 'light') world.highlight(t.id, 1.2); },
      }),
      // house3d: press and hold in 3D = the same detailed controls as holding a tile
      onHold: (target) => holdTarget(target),
    });
    function holdTarget(target) {
        if (target.kind === 'ac' || target.kind === 'group') { panel.openSheet({ kind: target.kind, id: target.id }); return; } // house3d: a zone = its group's sheet
        if (target.kind === 'light' && panel.systemOf(target.id)) { panel.openSheet({ kind: 'system', id: panel.systemOf(target.id).id }); return; } // house3d: TV system
        const cfg = store.lightCfg.get(target.id);
        if (cfg.dumb || (cfg.plate && !isLinked(cfg))) { handlePick(target); return; } // nothing to adjust: show its switch
        panel.openSheet({ kind: 'light', id: target.id });
    }
    function handlePick(target) {
        if (!target) return;
        if (target.kind === 'light') {
          const cfg = store.lightCfg.get(target.id);
          // house3d: the TV, soundbar or speakers of a TV system: the system's controls
          const sys = panel.systemOf(target.id);
          if (sys) { haptic('light'); panel.openSheet({ kind: 'system', id: sys.id }); return; }
          // house3d: a dumb device shows which wall plate powers it, instead of switching.
          if (cfg.dumb) {
            const src = cfg.poweredBy && store.lightCfg.get(cfg.poweredBy);
            if (src) world.highlight(src.id);
            panel.toast(src ? `${cfg.name} is powered by ${src.name}${isLinked(src) ? '' : ' (a plain switch)'}`
              : `${cfg.name}: no switch or outlet set for it yet (set it in the editor, under Powered by)`, null, 'info'); // house3d: not an error
            return;
          }
          if (cfg.plate && !isLinked(cfg)) {
            world.highlight(cfg.id, 2);
            const powers = config.lights.filter((l) => l.poweredBy === cfg.id).map((l) => l.name);
            panel.toast(`${cfg.name} is a plain switch${powers.length ? ` for ${powers.join(', ')}` : ''}`, null, 'info'); // house3d
            for (const l of config.lights) if (l.poweredBy === cfg.id) world.highlight(l.id, 2);
            return;
          }
          panel.confirmPower(cfg, !store.state.lights[target.id].on, () => {
            haptic('light');
            store.toggleLight(target.id);
            // Switching a plate shows what it powers.
            for (const l of config.lights) if (l.poweredBy === target.id) world.highlight(l.id, 2);
          });
        }
        else if (target.kind === 'ac') panel.openSheet(target);
        else if (target.kind === 'room') panel.selectRoom(target.id);
    }
  } catch (error) {
    fatal('3D view failed to start', error);
    return;
  }

  panel.attach(world);
  watchSystems(config, store); // house3d: TV systems: on while anything in them is on
  initKiosk(); // this device's full-screen choice

  // house3d: people seen by presence sensors
  watchPresence(config, (id, s) => world.setPresence(id, s));

  // house3d: LED strips with live colours (full quality only)
  watchLivePixels(config, world, store);

  // house3d: auto-off timers (a plug's own, a countdown number, an automation): tiles, sheets and
  // a badge in 3D. Two items on one entity (a bike and its charger's plug) get one badge, on the device.
  let badgeOf = new Map();
  watchTimers(config, {
    sources(src) {
      panel.setTimerSources(src);
      const byEntity = new Map();
      for (const [id, s] of src) byEntity.set(s.entity, [...(byEntity.get(s.entity) || []), id]);
      badgeOf = new Map();
      for (const ids of byEntity.values()) {
        const devices = ids.filter((id) => !config.lights.find((l) => l.id === id)?.plate);
        for (const id of devices.length ? devices : ids) badgeOf.set(id, true);
      }
    },
    tick(active) {
      panel.setTimers(active);
      world.setTimers(new Map([...active].filter(([id]) => badgeOf.has(id))));
    },
  });

  // house3d: sunlight from Home Assistant's sun.sun (?sun=azimuth,elevation tries a position)
  const sunQ = new URLSearchParams(location.search).get('sun');
  if (sunQ) { const [az, el] = sunQ.split(',').map(Number); world.setSun({ azimuth: az, elevation: el }); } else watchSun((s) => world.setSun(s));

  // house3d: Home Assistant groups -> rounded floor zones + chips (hover shows, tap switches).
  const groups = findGroups(config).map((g, i) => ({ ...g, color: ZONE_COLORS[i % ZONE_COLORS.length] }));
  if (groups.length) {
    world.setGroups(groups);
    panel.setGroups(groups, {
      toggle: (g, on) => setGroup(g.id, on).catch((e) => panel.toast(`${g.name}: ${e.message || e}`)),
      show: (g, on) => world.showGroup(g.id, on),
    });
  }

  // A phone stacks the stage over the controls; a wide or folded one (iPhone Duo) may put
  // them side by side or break them at the fold (ui/layout.js). The native app reports
  // the fold whenever the hinge moves.
  const root = document.documentElement;
  // ?fold=455,0,40,669 stands in for a half-folded iPhone Duo's fold (x,y,width,height) in a browser.
  const [fx, fy, fw, fh] = (new URLSearchParams(location.search).get('fold') || '').split(',').map(Number);
  let fold = window.__HOUSE_BOOT__?.fold || (fh ? { x: fx, y: fy, width: fw, height: fh } : null);
  let layout = null;
  let wasWide = innerWidth >= 600;
  // house3d: stacked, the controls pull up to the full height by their grip (ui/pullup.js).
  const card = panel.canvas.closest('.card');
  const pull = isPhone ? createPullUp({ root, card, header: card.querySelector('.top'), stage: card.querySelector('.stage'),
    panel: card.querySelector('.panel'), sheet: card.querySelector('.sheet') }) : null;
  function applyLayout() {
    if (!isPhone) return;
    const next = phoneLayout(innerWidth, innerHeight, fold, layoutPin());
    const wide = innerWidth >= 600;
    // Opening a Duo replays the sweep the panel plays when it appears.
    if (layout && wide && !wasWide) world.intro();
    wasWide = wide;
    if (sameLayout(layout, next)) return;
    const moved = layout && layout.kind !== next.kind;
    layout = next;
    pull?.setEnabled(next.kind === 'stack');
    root.classList.toggle('split', next.kind === 'split');
    root.classList.toggle('table', next.kind === 'table');
    for (const [name, px] of [['--split-start', next.start], ['--split-end', next.end]]) {
      if (px == null) root.style.removeProperty(name);
      else root.style.setProperty(name, `${Math.round(px)}px`);
    }
    if (moved) { panel.relayout(); applyInsets(); }
  }
  incoming.setFold = (rect) => { fold = rect || null; applyLayout(); };
  // house3d: the header's layout button pins side-by-side or stacked (remembered per browser).
  window.addEventListener('house3d:layout', applyLayout);
  window.addEventListener('resize', applyLayout);
  applyLayout();

  // On a phone the header sits lower (status bar) but is closer to the model; with the
  // stage to itself (beside the controls, or above the fold) nothing covers its foot.
  // The floor buttons of a home on several floors sit under the model: it moves up clear of them.
  const floorsInset = config.levels.length > 1 ? 44 : 0;
  function applyInsets() {
    if (isPhone) world.setInsets(50 + safeAreaTop(), (layout?.kind === 'stack' ? 36 : 0) + floorsInset);
    else world.setInsets(STAGE_INSETS[0], STAGE_INSETS[1] + floorsInset);
  }
  applyInsets();
  new ResizeObserver(() => (isPhone ? applyInsets() : world.resize())).observe(panel.canvas);

  const show = () => { world.setRunning(true); world.intro(); };
  const hide = () => { world.setRunning(false); };
  incoming.shown = show;
  incoming.hidden = () => { hide(); panel.closeSheet(); if (panel.room !== 'all') panel.selectRoom('all'); };
  incoming.setNotch = (x) => panel.setNotch(x);
  if (isPhone) {
    // Swiping in from the left edge goes back from a device sheet, as it does everywhere on iOS
    // (beside the 3D stage, from the sheet's own left edge).
    let edge = null;
    window.addEventListener('pointerdown', (ev) => {
      const left = layout?.kind === 'split' ? layout.end : 0;
      edge = ev.clientX >= left && ev.clientX - left < 28 ? { x: ev.clientX, y: ev.clientY } : null;
    }, true);
    window.addEventListener('pointerup', (ev) => {
      const swiped = edge && ev.clientX - edge.x > 56 && Math.abs(ev.clientY - edge.y) < 80;
      edge = null;
      if (swiped && panel.back()) haptic('light'); // house3d: one step back, like the sheet's back button
    }, true);
    window.addEventListener('pointercancel', () => { edge = null; }, true);
  }
  incoming.applyRemote = (update) => store.applyRemote(update);
  store.onSettled = resync; // a settled command: show what the device really did
  watch((update) => store.applyRemote(update)); // live Home Assistant state
  incoming.adopt = (state) => store.adopt(state);
  incoming.share = () => store.share();
  // Widgets and controls: what they changed while the app was away is run here, where it
  // reaches the devices; a widget's tap on a lamp or a scene opens that in the panel.
  incoming.widget = (actions) => {
    store.source = 'Widget';
    try {
      for (const action of [].concat(actions)) runWidgetAction(store, config, action);
    } finally {
      store.source = null;
    }
  };
  incoming.openDevice = (id) => {
    if (store.acCfg.has(id)) panel.openSheet({ kind: 'ac', id });
    else if (panel.systemOf(id)) panel.openSheet({ kind: 'system', id: panel.systemOf(id).id }); // house3d
    else if (store.lightCfg.has(id)) panel.openSheet({ kind: 'light', id });
    else if (config.rooms.some((r) => r.id === id)) { panel.closeSheet(); panel.selectRoom(id); }
  };
  // AI Access: an AI assistant's requests are run here, where the state of every device lives.
  const agent = createAgent({
    store, config, raw,
    render: (room) => renderShot(config, store, room),
    onAction: ({ client, summary }) => { if (summary) panel.toast(summary, client || 'AI'); },
  });
  incoming.agent = async (request) => {
    store.source = request.client || 'AI'; // the other views say who made the change
    try {
      return JSON.stringify(await agent.handle(request));
    } finally {
      store.source = null;
    }
  };
  incoming.agentLive = (live) => panel.setAgentLive(Boolean(live));
  panel.setAgentLive(Boolean(window.__HOUSE_BOOT__?.agentLive));
  // 'on', 'off' or 'needsApproval' (switched on, waiting to be allowed in System Settings).
  let openAtLogin = window.__HOUSE_BOOT__?.openAtLogin || 'off';
  incoming.openAtLogin = (state) => { openAtLogin = state; };

  store.onDeviceError = (id, message) => {
    const name = store.lightCfg.get(id)?.name || store.acCfg.get(id)?.name || id;
    panel.toast(`${name}: ${message}`);
    haptic('error');
  };
  // The loop pauses whenever the page is hidden; any sign of life resumes it.
  const resume = () => { if (!document.hidden) world.setRunning(true); };
  document.addEventListener('visibilitychange', () => (document.hidden ? hide() : resume()));
  for (const type of ['focus', 'pageshow', 'pointermove', 'pointerdown']) window.addEventListener(type, resume, { passive: true });

  function planMenu(anchor) {
    const current = window.__HOUSE_BOOT__?.plan ?? (new URLSearchParams(location.search).get('plan') || 'home');
    const items = DEMO_PLANS.map((p) => ({
      label: p.name,
      selected: p.id === current,
      icon: p.id === current ? icon('check', 16, 2.4) : null,
      action: () => {
        if (isNative) post('selectPlan', { plan: p.id });
        else location.search = `?plan=${p.id}`;
      },
    }));
    if (window.__HOUSE_BOOT__?.hasCustomPlan) {
      items.unshift({
        label: 'My home',
        selected: current === 'custom',
        icon: current === 'custom' ? icon('check', 16, 2.4) : null,
        action: () => post('selectPlan', { plan: 'custom' }),
      });
    }
    if (isNative) {
      items.push('-',
        { label: 'Edit home…', action: () => post('openEditor') },
        { label: 'AI access…', action: () => post('openAgent') },
        { label: 'Load floor plan…', action: () => post('loadPlan') },
        { label: 'Reveal plan file', action: () => post('revealPlan') },
        '-',
        {
          label: openAtLogin === 'needsApproval' ? 'Open at login — allow in Settings…' : 'Open at login',
          icon: openAtLogin === 'on' ? icon('check', 16, 2.4) : null,
          action: () => post('setOpenAtLogin', { on: openAtLogin !== 'on' }),
        },
        { label: 'Settings…', action: () => post('openSettings') },
        { label: 'Quit House Control', action: () => post('quit') });
    }
    openMenu(panel.anchorMenu, anchor, items);
  }

  // ⌘, opens the Mac's Settings window, as in every Mac app (the panel has no menu bar of its own).
  if (isNative && !isPhone) {
    window.addEventListener('keydown', (ev) => {
      if (ev.metaKey && ev.key === ',') { ev.preventDefault(); post('openSettings'); }
    });
  }

  const opened = window.__HOUSE_BOOT__?.openDevice || new URLSearchParams(location.search).get('device');
  if (store.acCfg.has(opened)) panel.openSheet({ kind: 'ac', id: opened });
  else if (panel.systemOf(opened)) panel.openSheet({ kind: 'system', id: panel.systemOf(opened).id }); // house3d
  else if (store.lightCfg.has(opened)) panel.openSheet({ kind: 'light', id: opened });

  if (!isNative) show();
  post('ready', { summary: store.summary() });
  if (isNative) publishWidgets(config, store);
  window.__house = { store, world, panel, config }; // handy in the dev console
}

// The floor a home on several floors was last looked at, kept per home.
const levelKey = (config) => `house.level:${config.name}`;
function savedLevel(config) {
  try { return localStorage.getItem(levelKey(config)); } catch { return null; }
}

// A still of the 3D model for an AI checking its own edit: a second, off-screen world
// rendered once and thrown away, so the panel's own view is left as it is.
async function renderShot(config, store, room) {
  const canvas = h('canvas', { style: { width: '100%', height: '100%', display: 'block' } });
  const holder = h('div', { style: { position: 'fixed', left: '-4000px', top: '0', width: '880px', height: '660px', pointerEvents: 'none' } }, canvas);
  document.body.append(holder);
  let shot;
  try {
    shot = createWorld(canvas, config, store, { onHover() {}, onPick() {} });
    shot.setInsets(0, 0);
    if (room) shot.focus({ kind: 'room', id: room });
    shot.settle(8);
    return canvas.toDataURL('image/jpeg', 0.86);
  } finally {
    shot?.dispose();
    holder.remove();
  }
}

initWake(); // Browser Mod's black screen: wake it from inside this frame, never act on the wake-up tap

// house3d: a Home Assistant refresh reloads this frame from its fixed address, so the editor's own address (and
// with it "you were in the plan editor") is gone: the tab's session storage remembers it for 30 minutes.
function editorAgain() {
  if (window.__HOUSE_BOOT__?.mode || new URLSearchParams(location.search).get('mode')) return false;
  let saved = '';
  try { saved = sessionStorage.getItem('house3d:nav') || ''; } catch { return false; }
  const q = new URLSearchParams(saved);
  if (q.get('mode') !== 'editor' || !(Date.now() / 1000 - Number(q.get('t') || 0) < 30 * 60)) return false;
  const u = new URL(location.href);
  u.searchParams.set('mode', 'editor');
  u.hash = saved;
  location.replace(u.toString());
  return true;
}
const mode = editorAgain() ? 'reload' : window.__HOUSE_BOOT__?.mode || new URLSearchParams(location.search).get('mode') || 'panel';
if (mode === 'reload') {
  // on its way to the editor
} else if (mode === 'editor') {
  document.documentElement.classList.add('mode-editor');
  import('./editor/editor.js').then((m) => m.bootEditor(app)).catch((e) => fatal('Editor failed to start', e));
} else if (mode === 'scan') {
  document.documentElement.classList.add('mode-scan');
  import('./scan/scan.js').then((m) => m.bootScan(app)).catch((e) => fatal('Scan page failed to start', e));
} else if (mode === 'agent') {
  import('./agent/console.js').then((m) => m.bootConsole(app)).catch((e) => fatal('AI Access failed to start', e));
} else if (mode === 'island') {
  document.documentElement.classList.add('mode-island');
  import('./island/island.js').then((m) => m.bootIsland(app)).catch((e) => console.error(e));
} else {
  boot();
}
