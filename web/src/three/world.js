// The 3D stage: renderer, camera rig, picking and the per-frame animation loop.
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { buildHouse } from './house.js';
import { buildFurniture } from './furniture.js';
import { LightUnit } from './lights.js';
import { makeClimateUnit } from './ac.js';
import { buildZones } from './zones.js';
import { createPresence } from './presence.js';
import { batchStatic } from './batch.js';
import { isSharedMaterial } from './kit.js';
import { LiteBloom } from './glow.js';
import { applyShaderPatches, shaderPatchesApplied, fastShaderState } from './shaderpatch.js';
import { gfx } from '../prefs.js';

export const STAGE_BG = '#0a0e1a';

const rad = THREE.MathUtils.degToRad;
const clamp = THREE.MathUtils.clamp;
const EL_MIN = 6;          // almost level with the floor
const EL_MAX = 89;         // straight down, short of where "up" stops meaning anything
const ZOOM_MIN = 0.3;      // closest
const ZOOM_MAX = 1.2;
const PAN_MARGIN = 1;      // metres the view's centre may go past the edge of the floor
const PAN_TILT_MIN = 0.35; // keeps a two-finger drag sane when looking almost along the floor

export function createWorld(canvas, config, store, { onHover, onPick, onHold = null, onAmbiguous = null, onLevel = () => {}, onView = () => {}, level: firstLevel, background = STAGE_BG, renderer: shared = null, graphics = null }) {
  // house3d: graphics settings for this device (prefs.js: from its GPU, changeable in the Display
  // panel). Antialias (MSAA on the canvas, cheap on tiled mobile GPUs) is fixed at creation.
  // house3d: `graphics` overrides this device's settings for one world (the editor's preview).
  const G = { ...gfx(), ...graphics };
  // house3d: low power: cheaper light/shadow shaders (three/shaderpatch.js). Global to the page
  // and fixed once programs exist, so changing it needs a reload.
  // lightCull: same image, every preset. fastShaders: one-tap lamp shadows, low power only.
  applyShaderPatches({ lightCull: Boolean(G.lightCull), oneTapLampShadows: Boolean(G.fastShaders) });
  const shadersAtBoot = shaderPatchesApplied();
  // house3d: `renderer` is a previous world's on the same canvas (the editor rebuilds its preview
  // on every edit): its GL context and compiled shader programs are reused, so a rebuild does not
  // recompile every shader (the bulk of a rebuild on a phone). See dispose({ keepRenderer }).
  const renderer = shared || new THREE.WebGLRenderer({ canvas, antialias: G.antialias, alpha: false, powerPreference: 'high-performance' });
  // Every canvas listener goes when the world does (a reused canvas must not keep the old one alive).
  const listening = new AbortController();
  const listen = (type, fn, opts = {}) => canvas.addEventListener(type, fn, { ...opts, signal: listening.signal });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, G.pixelRatio));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false; // the model is static: shadow maps are rendered once

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(background);

  const camera = new THREE.PerspectiveCamera(24, 1, 0.5, 120);

  const { minX, minZ, maxX, maxZ } = config.bounds;
  const center = new THREE.Vector3((minX + maxX) / 2, 0, (minZ + maxZ) / 2);
  const span = Math.max(maxX - minX, maxZ - minZ);
  // A home on several floors shows one at a time, with the floors under it: `level` is it.
  const levelById = new Map(config.levels.map((l) => [l.id, l]));
  let level = levelById.get(firstLevel) || config.levels[0];

  const baseAz = config.camera.azimuth;
  const baseEl = config.camera.elevation;

  /* ---------- content ---------- */

  const batches = []; // house3d: static merges (G.batch), freed on dispose
  let sunLight = null; // house3d: the sun (set once it exists; assignShadows runs earlier)
  let shadowFrames = 3; // shadow maps are rendered again for this many frames
  let wallsMoved = false; // the lamps' shadow maps are out of date
  const floors = new Map(); // level id -> { group, house }
  const zoneMeshes = new Map(); // house3d: "level|group id" -> zone mesh
  let sunPlaced = null;
  const ZONE_IDLE = 0.15;
  for (const l of config.levels) {
    const group = new THREE.Group();
    group.position.y = l.elevation;
    const house = buildHouse(config, l);
    const furniture = buildFurniture(config.furniture.filter((f) => f.level === l.id));
    group.add(house.group, furniture);
    scene.add(group);
    floors.set(l.id, { group, house });
    // house3d: low power (G.batch): what never changes after build is merged into a few meshes
    // (three/batch.js): ~920 draw calls a frame became ~200 on the Tab S3. Each wall side that
    // sinks for the camera stays its own scope; the floors stay (hidden) as picking targets.
    if (G.batch) {
      batches.push(batchStatic(house.group, { isScope: (o) => o.parent === house.group && o.isGroup }));
      batches.push(batchStatic(furniture));
    }
  }
  // The invisible shadow blockers (sun roof, full-height walls) only matter while a shadow map is
  // drawn; merged, they are shown just for those frames (see draw()).
  const blockers = batches.flatMap((b) => b.made.filter((m) => m.userData.blocker));
  for (const m of blockers) m.visible = false;

  const lights = new Map();
  const presence = createPresence(config, (lid) => floors.get(lid)?.group); // people seen by presence sensors
  // A lamp's shadows only change when the walls do, and they are the costly ones: six faces a
  // lamp. They are drawn on request, the moon's whenever any shadow map is.
  const lampShadows = [];
  const lampShadowLights = []; // house3d: the lights behind lampShadows (budgetLights reassigns them)
  for (const cfg of config.lights) {
    const unit = new LightUnit(cfg, levelById.get(cfg.level).wallHeight);
    lights.set(cfg.id, unit);
    floors.get(cfg.level).group.add(unit.group);
    for (const l of unit.lights) {
      if (l.userData.canShadow) { l.shadow.autoUpdate = false; lampShadows.push(l.shadow); lampShadowLights.push(l); }
    }
  }

  // Every shadow-casting lamp costs the shader a texture sampler, and WebGL caps how many
  // one program may use (16 on Apple GPUs — and the moonlight takes one of them too). Past
  // the cap the program no longer links, three.js logs `useProgram: program not valid` on
  // every draw and the whole stage renders black. The bundled demo plans have 11 lamps, so
  // this only shows up on a real floor plan. Give the most important lamps the shadow slots
  // and let the rest light the room without casting.
  const SHADOW_PRIORITY = { ceiling: 0, pendant: 1, floor: 2, spots: 3, table: 4, strip: 9 };
  const canShadow = (unit) => unit.lights.some((l) => l.userData.canShadow);
  // Low power: lamps light but cast no shadows (every point-light shadow is a cube map sampled for
  // every pixel of every frame). Otherwise up to 8, one sampler slot left for the sun.
  const shadowCapMax = Math.max(1, Math.min(8, renderer.capabilities.maxTextures - 7));
  // house3d: G.lampShadowCap limits the slots further (low power: 2, each a cube map lookup per pixel).
  const shadowCapNow = () => (G.lampShadows ? Math.max(0, Math.min(shadowCapMax, G.lampShadowCap ?? shadowCapMax)) : 0);
  const isLit = (unit) => unit.lights.some((l) => l.intensity > 0);
  // Only the floor on show lights its rooms, so the slots go to its lamps. With a light budget
  // (low power) the few slots go to lamps that are on first; the count stays the same either way,
  // so reassigning them never recompiles a shader (see budgetLights()).
  // house3d: G.shadowMix false (low power): never mix a lamp's cube shadow (point light) with a 2D
  // shadow (sun, spot lamp) in one shader. On the Tab S3 (Adreno 530, Chrome 103 WebView) that mix
  // makes the driver reject every lit draw with GL_INVALID_OPERATION in some shader layouts (the
  // stage goes black; every binding checked valid), while point-only and spot+sun always worked.
  // So by day (the sun casting) only spot lamps cast; at night only lamps of one kind, the kind of
  // the most important lit lamp. Returns the light type lamps may cast with, or null for any.
  function lampShadowType(ranked) {
    if (G.shadowMix !== false) return null;
    if (sunLight?.castShadow) return 'SpotLight';
    for (const u of ranked) { const l = u.lights.find((x) => x.userData.canShadow); if (l) return l.type; }
    return null;
  }
  const canShadowAs = (unit, type) => unit.lights.some((l) => l.userData.canShadow && (!type || l.type === type));
  function assignShadows() {
    const ranked = [...lights.values()].filter((u) => u.cfg.level === level.id).sort((a, b) =>
      (G.lightBudget ? isLit(b) - isLit(a) : 0) || (SHADOW_PRIORITY[a.cfg.type] ?? 9) - (SHADOW_PRIORITY[b.cfg.type] ?? 9));
    const only = lampShadowType(ranked);
    // One lamp per room first, so every room keeps some depth, then fill up to the cap.
    const shadowOrder = [];
    const seenRooms = new Set();
    for (const unit of ranked) {
      if (shadowOrder.length >= shadowCapNow()) break;
      if (canShadowAs(unit, only) && !seenRooms.has(unit.cfg.room)) { shadowOrder.push(unit); seenRooms.add(unit.cfg.room); }
    }
    for (const unit of ranked) {
      if (shadowOrder.length >= shadowCapNow()) break;
      if (canShadowAs(unit, only) && !shadowOrder.includes(unit)) shadowOrder.push(unit);
    }
    for (const unit of lights.values()) {
      const keep = shadowOrder.includes(unit);
      for (const l of unit.lights) if (l.userData.canShadow) l.castShadow = keep && (!only || l.type === only);
    }
  }

  const acs = new Map();
  for (const cfg of config.acs) {
    const unit = makeClimateUnit(cfg);
    acs.set(cfg.id, unit);
    floors.get(cfg.level).group.add(unit.group);
  }
  // house3d: low power: lamps, devices and ACs are batched inside themselves too (they were 164
  // of the ~200 draw calls left). lights.js/ac.js tag what moves (userData.anim: the hover-scaled
  // model, fan blades, flaps, airflow) and what changes colour (material.userData.live: glows,
  // screens, LEDs); merges never cross an animated node and keep live materials as they are.
  if (G.batch) {
    const isScope = (o) => o.userData?.anim === true;
    for (const unit of [...lights.values(), ...acs.values()]) batches.push(batchStatic(unit.group, { isScope }));
  }
  let hitTargets = [];

  // The floors above the one on show are lifted off; the ones under it stay, unlit, as its base.
  function showLevel() {
    for (const [id, { group }] of floors) group.visible = levelById.get(id).elevation <= level.elevation;
    for (const unit of [...lights.values(), ...acs.values()]) unit.group.visible = unit.cfg.level === level.id;
    hitTargets = [
      ...[...lights.values()].filter((u) => u.group.visible).map((u) => u.hit),
      ...[...acs.values()].filter((u) => u.group.visible).map((u) => u.hit),
      ...floors.get(level.id).house.floors,
    ];
    assignShadows();
    moon.target.position.set(center.x, level.elevation, center.z);
    sunPlaced?.(); // house3d: the sun follows the floor on show (set once the sun exists)
    shadowFrames = 3;
  }

  // The moon goes round with the camera, steep and from the viewer's side, so the faces we
  // look at stay readable. Its shadows catch up when the camera comes to rest.
  function placeMoon(az) {
    const a = rad(baseAz);
    const x = Math.sin(a) * 3.2 + 1.5;
    const z = Math.cos(a) * 3.2 - 1.5;
    const turn = rad(az - baseAz);
    const c = Math.cos(turn);
    const s = Math.sin(turn);
    moon.position.set(center.x + x * c + z * s, level.elevation + 10, center.z + z * c - x * s);
  }

  // Night-time ambience: enough to read the model with every lamp off.
  const sky = new THREE.HemisphereLight(0x8ea6ff, 0x0b0e17, 0.42);
  scene.add(sky);
  const moon = new THREE.DirectionalLight(0xa9c0ff, 0.6);
  // house3d: no moon shadows: the sun's hidden roof would put every room in the moon's shadow
  moon.castShadow = false;
  moon.shadow.mapSize.set(2048, 2048);
  const sc = moon.shadow.camera;
  sc.left = sc.bottom = -span * 0.85;
  sc.right = sc.top = span * 0.85;
  sc.near = 1;
  sc.far = 30;
  showLevel();
  moon.shadow.bias = -0.0008;
  moon.shadow.normalBias = 0.04;
  moon.shadow.radius = 4;
  scene.add(moon, moon.target);

  // house3d: the sun, from Home Assistant's sun.sun, turned to the plan by its true north.
  const NORTH = rad(config.north || 0);                      // plan up -> true north, clockwise
  const northDir = new THREE.Vector3(Math.sin(NORTH), 0, -Math.cos(NORTH));
  const eastDir = new THREE.Vector3(Math.cos(NORTH), 0, Math.sin(NORTH));
  const sun = new THREE.DirectionalLight(0xffe7c2, 0);
  sun.castShadow = true;
  sunLight = sun;
  sun.shadow.mapSize.setScalar(G.sunDetail);
  Object.assign(sun.shadow.camera, { left: -span * 0.85, bottom: -span * 0.85, right: span * 0.85, top: span * 0.85, near: 1, far: 40 });
  sun.shadow.bias = -0.0008;
  sun.shadow.normalBias = 0.04;
  sun.shadow.radius = 3;
  scene.add(sun, sun.target);

  // Bounced daylight: rooms with windows get a soft fill, more when the sun faces their windows
  // (a cheap stand-in for global illumination; the sun's own beam only enters through glass).
  const roomWindows = new Map(); // room id -> [{ nx, nz, area }]
  for (const o of config.openings) {
    if (o.type !== 'window') continue;
    const alongX = o.from[1] === o.to[1];
    const len = Math.abs(alongX ? o.to[0] - o.from[0] : o.to[1] - o.from[1]);
    const mid = [(o.from[0] + o.to[0]) / 2, (o.from[1] + o.to[1]) / 2];
    const inside = (x, z) => config.roomParts.find((r) => r.level === o.level && x > r.x && x < r.x + r.w && z > r.z && z < r.z + r.d);
    for (const sgn of [1, -1]) {
      const nx = alongX ? 0 : sgn, nz = alongX ? sgn : 0;      // try both sides of the wall
      const r = inside(mid[0] - nx * 0.15, mid[1] - nz * 0.15); // the room is behind the outward normal
      if (!r || inside(mid[0] + nx * 0.15, mid[1] + nz * 0.15)) continue; // an inner wall: no daylight
      if (!roomWindows.has(r.id)) roomWindows.set(r.id, []);
      roomWindows.get(r.id).push({ nx, nz, area: len * Math.max(0.3, (o.head ?? 2.1) - (o.sill ?? 0.85)), level: o.level,
        mid, len, sill: o.sill ?? 0.85, head: o.head ?? 2.1 });
    }
  }
  const fills = [];
  for (const [id, wins] of roomWindows) {
    const parts = config.roomParts.filter((r) => r.id === id);
    const x0 = Math.min(...parts.map((r) => r.x)), x1 = Math.max(...parts.map((r) => r.x + r.w));
    const z0 = Math.min(...parts.map((r) => r.z)), z1 = Math.max(...parts.map((r) => r.z + r.d));
    const lvl = levelById.get(parts[0].level);
    const light = new THREE.PointLight(0xfff1dc, 0, Math.max(x1 - x0, z1 - z0) * 1.3, 1.4);
    light.position.set((x0 + x1) / 2, lvl.elevation + lvl.wallHeight * 0.75, (z0 + z1) / 2);
    scene.add(light);
    fills.push({ light, wins, level: lvl.id });
  }
  // Daylight through each window: a soft, wide, shadowless beam from the glass onto the floor in
  // front of it. Sky light always (by day); much more, and warm, when the sun faces the window.
  const windowBeams = [];
  for (const wins of roomWindows.values()) {
    for (const w of wins) {
      const lvl = levelById.get(w.level);
      const y = lvl.elevation + (w.sill + w.head) / 2;
      const beam = new THREE.SpotLight(0xdfeaff, 0, 7, 1.05, 1, 1.6);
      beam.position.set(w.mid[0] + w.nx * 0.25, y, w.mid[1] + w.nz * 0.25);
      beam.target.position.set(w.mid[0] - w.nx * 2.4, lvl.elevation, w.mid[1] - w.nz * 2.4);
      beam.castShadow = false;
      beam.visible = G.windowLight; // hidden lights cost nothing in the shaders
      scene.add(beam, beam.target);
      windowBeams.push({ beam, w, level: lvl.id });
    }
  }
  const glow = (color, text = null) => {
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const g = c.getContext('2d');
    if (text) {
      g.fillStyle = 'rgba(10,14,24,.75)'; g.beginPath(); g.arc(64, 64, 46, 0, Math.PI * 2); g.fill();
      g.fillStyle = color; g.font = 'bold 64px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(text, 64, 68);
    } else {
      const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
      grad.addColorStop(0, color); grad.addColorStop(0.25, color); grad.addColorStop(1, 'rgba(255,200,120,0)');
      g.fillStyle = grad; g.fillRect(0, 0, 128, 128);
    }
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    return t;
  };
  const sunDisc = new THREE.Sprite(new THREE.SpriteMaterial({ map: glow('#fff1c9'), transparent: true, depthWrite: false, toneMapped: false }));
  sunDisc.scale.setScalar(span * 0.16);
  sunDisc.visible = false;
  scene.add(sunDisc);
  // an "N" on the base, on the true-north side of the model
  const northMark = new THREE.Sprite(new THREE.SpriteMaterial({ map: glow('#ff6b5a', 'N'), transparent: true, depthWrite: false }));
  northMark.scale.setScalar(0.9);
  scene.add(northMark);
  let sunState = null;
  function placeSun() {
    const base = new THREE.Vector3(center.x, level.elevation, center.z);
    northMark.position.copy(base).addScaledVector(northDir, span * 0.5 + 0.45).setY(level.elevation + 0.35);
    const el = sunState ? rad(sunState.elevation) : -1;
    const up = Math.max(0, Math.sin(el));
    const day = Math.min(1, Math.max(0, sunState ? sunState.elevation / 25 : 0));   // 0 at the horizon, 1 from 25°
    const az = sunState ? rad(sunState.azimuth) : 0;
    const dir = northDir.clone().multiplyScalar(Math.cos(az)).addScaledVector(eastDir, Math.sin(az))
      .multiplyScalar(Math.cos(el)).setY(Math.sin(el)).normalize();
    sun.position.copy(base).addScaledVector(dir, 18);
    sun.target.position.copy(base);
    sun.intensity = up > 0 ? 0.6 + 2.6 * day : 0;
    // bounced daylight in rooms with windows: some from the sky always, more from sun on the glass
    for (const f of fills) {
      let sky = 0, direct = 0;
      for (const w of f.wins) {
        sky += w.area;
        direct += w.area * Math.max(0, w.nx * dir.x + w.nz * dir.z);
      }
      f.light.intensity = up > 0 && f.level === level.id ? day * (0.2 * sky + 0.8 * direct) : 0;
      f.light.color.set('#dfe9ff').lerp(new THREE.Color('#ffe2b8'), Math.min(1, direct / Math.max(sky, 0.01)));
    }
    sun.color.set('#ff9a52').lerp(new THREE.Color('#fff3dc'), day);
    moon.intensity = 0.6 * (1 - day);
    sky.intensity = 0.42 + 0.3 * day; // daylight comes in through the windows, not from everywhere
    for (const { beam, w, level: lid } of windowBeams) {
      const facing = Math.max(0, w.nx * dir.x + w.nz * dir.z) * Math.cos(el);
      beam.intensity = up > 0 && lid === level.id ? day * w.area * (2.2 + 9 * facing) : 0;
      beam.color.set('#dfeaff').lerp(new THREE.Color('#ffd7a0'), Math.min(1, facing * 1.5));
    }
    for (const f of floors.values()) {
      const g = f.house.glass;
      if (!g) continue;
      g.emissive.set('#3d5fae').lerp(new THREE.Color('#e6f0ff'), day);
      g.emissiveIntensity = 0.5 + 1.1 * day;
      g.opacity = 0.22 + 0.25 * day;
    }
    sky.color.set('#8ea6ff').lerp(new THREE.Color('#bcd4ff'), day);
    sunDisc.visible = up > 0;
    sunDisc.position.copy(base).addScaledVector(dir, span * 1.15);
    sunDisc.material.color.set('#ffb36b').lerp(new THREE.Color('#ffffff'), day);
  }
  placeSun();
  sunPlaced = placeSun;

  /* ---------- post-processing ---------- */

  // Glow = bloom post-processing (into a 4x MSAA half-float target). Without it the renderer
  // tone-maps and converts to sRGB itself, straight onto the canvas. Built only when wanted.
  let target = null;
  let composer = null;
  // EffectComposer.dispose() frees only its own two targets, not its passes': the bloom pass kept
  // 11 render targets alive in the same GL context every time the composer went.
  function dropComposer() {
    if (!composer) return;
    for (const pass of composer.passes) pass.dispose?.();
    composer.dispose();
    target?.dispose();
    composer = null;
    target = null;
  }
  function ensureComposer() {
    if (composer) return;
    target = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: 4 });
    composer = new EffectComposer(renderer, target);
    composer.addPass(new RenderPass(scene, camera));
    composer.addPass(new UnrealBloomPass(new THREE.Vector2(4, 4), 0.34, 0.5, 1.0));
    composer.addPass(new OutputPass());
    composer.setPixelRatio(renderer.getPixelRatio());
    if (width && height) composer.setSize(width, height);
  }
  // house3d: low power glow (G.glowLite): the same bloom at a fraction of the cost (three/glow.js).
  let bloom = null;
  const bufferSize = new THREE.Vector2();
  function ensureBloom() {
    if (bloom) return;
    bloom = new LiteBloom(renderer, { samples: G.glowSamples ?? 0 });
    renderer.getDrawingBufferSize(bufferSize);
    bloom.setSize(bufferSize.x, bufferSize.y);
  }

  // house3d: low power light budget (G.lightBudget). three.js shades every visible light in every
  // pixel, even at intensity 0, and on the Tab S3 the 11 lamps that were off cost a quarter of the
  // frame. Lights that are off leave the scene; to keep a lamp switching on or off from recompiling
  // every material, a fixed number of slots per light type stays in the shaders, idle lights
  // filling the ones no lit light needs. More lit lights than slots grows the slots (once).
  const LIGHT_SLOTS = { PointLight: 3, SpotLight: 2 };
  const slotCount = { PointLight: 0, SpotLight: 0 };
  const beamSet = new Set(windowBeams.map((b) => b.beam));
  let localLights = null;
  let budgeted = false;
  let litKey = '';
  const shownInScene = (o) => { for (let p = o.parent; p; p = p.parent) if (!p.visible) return false; return true; };
  function budgetLights() {
    if (!localLights) {
      localLights = [];
      scene.traverse((o) => { if (o.isPointLight || o.isSpotLight) localLights.push(o); });
    }
    if (!G.lightBudget) {
      if (budgeted) {
        for (const l of localLights) l.visible = beamSet.has(l) ? G.windowLight : true;
        budgeted = false;
      }
      return;
    }
    budgeted = true;
    // Shadow slots follow the lamps that are on: reassign when that set changes.
    if (G.shadowMix === false && sunLight) {
      // no sun shadow at night (nothing to cast, and it frees lamps of either kind to cast)
      const want = Boolean(G.sunShadows) && sunLight.intensity > 0;
      if (sunLight.castShadow !== want) { sunLight.castShadow = want; renderer.shadowMap.needsUpdate = true; }
    }
    if (G.lampShadows) {
      const key = [...lights.values()].filter((u) => u.cfg.level === level.id && isLit(u)).map((u) => u.cfg.id).join(',')
        + `|sun:${Boolean(sunLight?.castShadow)}`;
      if (key !== litKey) {
        litKey = key;
        const before = new Map(lampShadowLights.map((l) => [l, l.castShadow]));
        assignShadows();
        let changed = false;
        for (const [l, was] of before) if (l.castShadow !== was) { l.shadow.needsUpdate = true; changed = true; }
        if (changed) renderer.shadowMap.needsUpdate = true;
      }
    }
    for (const type of ['PointLight', 'SpotLight']) {
      const lit = [];
      const idle = [];
      for (const l of localLights) {
        if (l.type !== type) continue;
        if (beamSet.has(l) && !G.windowLight) { l.visible = false; continue; }
        if (!shownInScene(l)) continue; // another floor: not in the shaders anyway
        (l.intensity > 0 || l.castShadow ? lit : idle).push(l);
      }
      slotCount[type] = Math.max(slotCount[type], LIGHT_SLOTS[type], lit.length);
      let free = slotCount[type] - lit.length;
      for (const l of lit) l.visible = true;
      for (const l of idle) { l.visible = free > 0; free--; }
    }
  }

  let benchCpu = null; // house3d: world.bench() collects the CPU time of each draw here
  let benchDrawn = []; // …and when each draw started
  const benchInfo = { calls: 0, tris: 0 };
  // house3d: GPU health check. On the Tab S3 (3.8 GB RAM shared with the GPU) a second WebGL app
  // running at the same time (Chrome with the test harness) once left every frame failing with
  // GL_INVALID_OPERATION and the stage black, while a lamp's cube shadow met a 2D shadow. So every
  // ~2 s while drawing, ask GL for errors; on the 2nd failing check in a row free and rebuild the
  // shadow maps (that is what recovered it); on the 4th, lamps stop casting shadows for this session
  // (graphics.fault says so) rather than leave the panel black.
  const glCtx = renderer.getContext();
  let glCheckAt = 0;
  let glBad = 0;
  let glFault = null;
  function rebuildShadowMaps() {
    scene.traverse((o) => {
      if (o.isLight && o.shadow?.map) { o.shadow.map.dispose(); o.shadow.map = null; o.shadow.needsUpdate = true; }
    });
    renderer.shadowMap.needsUpdate = true;
    shadowFrames = 3;
  }
  function checkGpu(now) {
    if (now < glCheckAt) return;
    glCheckAt = now + 2000;
    const err = glCtx.getError();
    for (let i = 0; i < 8 && glCtx.getError() !== glCtx.NO_ERROR; i++) { /* drain the other flags */ }
    if (err !== glCtx.INVALID_OPERATION && err !== glCtx.OUT_OF_MEMORY) { glBad = 0; return; }
    glBad++;
    if (glBad === 2) {
      console.warn(`[house3d] GL error ${err} on every frame: freeing and rebuilding the shadow maps`);
      if (G.glowLite && composer) dropComposer();
      rebuildShadowMaps();
    } else if (glBad === 4 && G.lampShadows) {
      glFault = `lamp shadows off for this session (GL error ${err})`;
      console.warn(`[house3d] ${glFault}`);
      G.lampShadows = false;
      litKey = '';
      assignShadows();
      rebuildShadowMaps();
    }
  }

  const draw = (dt) => {
    const t0 = benchCpu ? performance.now() : 0;
    if (benchCpu) benchDrawn.push(t0);
    if (benchCpu) renderer.info.reset();
    drawFrame(dt);
    checkGpu(performance.now());
    if (benchCpu) {
      benchCpu.push(performance.now() - t0);
      benchInfo.calls = renderer.info.render.calls;
      benchInfo.tris = renderer.info.render.triangles;
    }
  };
  const drawFrame = (dt) => {
    budgetLights();
    // The merged shadow blockers are drawn only into shadow maps (colorWrite off): show them for
    // the frames that redraw a shadow map, so the other frames skip them.
    const shadowPass = blockers.length > 0 && renderer.shadowMap.needsUpdate;
    if (shadowPass) for (const m of blockers) m.visible = true;
    if (!G.glow) renderer.render(scene, camera);
    else if (G.glowLite) { ensureBloom(); bloom.render(scene, camera); }
    else { ensureComposer(); composer.render(dt); } // made on the first glowing frame (after the size is known)
    if (shadowPass) for (const m of blockers) m.visible = false;
  };

  /* ---------- camera rig ---------- */

  let rigPx = 0; // house3d: on-screen camera movement of the last frame (CSS px), see updateRig
  const rig = {
    az: baseAz, el: baseEl, dist: 30, target: center.clone(),
    goal: { az: baseAz, el: baseEl, dist: 30, target: center.clone() },
    zoom: 1, focus: null,
    pan: new THREE.Vector3(), // the view's centre, moved off what it is framing
    framed: center.clone(),   // the centre of what it is framing
  };
  // Where the person has put the camera: a room is framed from this angle, and leaving a room
  // or a device goes back to this whole view.
  const home = { az: baseAz, el: baseEl, zoom: 1, pan: new THREE.Vector3() };
  // The same direction as `az`, the fewest degrees from `from`, so a full turn is not unwound.
  const nearestAz = (az, from) => from + ((((az - from) % 360) + 540) % 360) - 180;
  let width = 1;
  let height = 1;
  let topInset = 0;    // pixels at the top covered by the header
  let bottomInset = 0; // pixels at the bottom covered by the panel

  const v = new THREE.Vector3();
  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  const fwd = new THREE.Vector3();

  function basis(az, el) {
    const a = rad(az);
    const e = rad(el);
    fwd.set(-Math.sin(a) * Math.cos(e), -Math.sin(e), -Math.cos(a) * Math.cos(e));
    right.set(Math.cos(a), 0, -Math.sin(a));
    up.crossVectors(right, fwd);
  }

  // Smallest distance at which `box` fits the usable part of the viewport.
  function fitDistance(box, az, el, fill) {
    basis(az, el);
    const c = box.getCenter(new THREE.Vector3());
    const usableH = Math.max(0.3, (height - topInset - bottomInset) / height);
    const tanV = Math.tan(rad(camera.fov / 2)) * fill * usableH;
    const tanH = Math.tan(rad(camera.fov / 2)) * camera.aspect * fill;
    let dist = 0;
    for (let i = 0; i < 8; i++) {
      v.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).sub(c);
      const depth = v.dot(fwd);
      dist = Math.max(dist, Math.abs(v.dot(right)) / tanH - depth, Math.abs(v.dot(up)) / tanV - depth);
    }
    return { dist, center: c };
  }

  function frameGoal() {
    const f = rig.focus;
    let box;
    let fill = 0.96;
    const y = level.elevation;
    const H = level.wallHeight;
    if (f?.kind === 'room') {
      const r = config.rooms.find((x) => x.id === f.id);
      box = new THREE.Box3(new THREE.Vector3(r.x, y, r.z), new THREE.Vector3(r.x + r.w, y + H * 0.75, r.z + r.d));
      fill = 0.84;
    } else if (f?.kind === 'ac') {
      const unit = acs.get(f.id);
      const p = unit.group.getWorldPosition(new THREE.Vector3());
      const out = new THREE.Vector3(0, 0, 1).applyQuaternion(unit.group.quaternion);
      box = new THREE.Box3().setFromCenterAndSize(
        new THREE.Vector3(p.x + out.x * 1.3, y + 1.25, p.z + out.z * 1.3), new THREE.Vector3(3.6, 2.6, 3.6));
      fill = 0.92;
    } else {
      const b = level.bounds;
      box = new THREE.Box3(new THREE.Vector3(b.minX, y, b.minZ), new THREE.Vector3(b.maxX, y + H * 0.8, b.maxZ));
    }
    const { dist, center: c } = fitDistance(box, rig.goal.az, rig.goal.el, fill);
    rig.goal.dist = dist * rig.zoom;
    rig.framed.copy(c);
    const b = level.bounds;
    rig.goal.target.copy(c).add(rig.pan);
    rig.goal.target.x = clamp(rig.goal.target.x, b.minX - PAN_MARGIN, b.maxX + PAN_MARGIN);
    rig.goal.target.z = clamp(rig.goal.target.z, b.minZ - PAN_MARGIN, b.maxZ + PAN_MARGIN);
    rig.pan.subVectors(rig.goal.target, c);
  }

  // Where on the floor a point `px, py` pixels off the view's centre lies, relative to that centre.
  function floorOffset(px, py, dist) {
    const a = rad(rig.goal.az);
    const scale = (2 * dist * Math.tan(rad(camera.fov / 2))) / height;
    const away = (-py * scale) / Math.max(PAN_TILT_MIN, Math.sin(rad(rig.goal.el)));
    return {
      x: Math.cos(a) * px * scale - Math.sin(a) * away,
      z: -Math.sin(a) * px * scale - Math.cos(a) * away,
    };
  }

  // Tells the page whether the camera is somewhere it can be sent back from.
  let viewMoved = false;
  function reportView() {
    const off = Math.abs(nearestAz(rig.goal.az, baseAz) - baseAz) > 1 || Math.abs(rig.goal.el - baseEl) > 1
      || Math.abs(rig.zoom - 1) > 0.01 || rig.pan.lengthSq() > 0.01;
    if (off !== viewMoved) { viewMoved = off; onView(off); }
  }

  // The person moved the camera: remember it, so it is still there after a room or a device.
  function userMoved() {
    if (rig.focus?.kind !== 'ac') { home.az = rig.goal.az; home.el = rig.goal.el; }
    if (!rig.focus) { home.zoom = rig.zoom; home.pan.copy(rig.pan); }
    reportView();
  }

  function updateRig(dt, instant = false) {
    // Two fingers move the model with them, so it stays under them; the rest glides.
    const held = pinch || magnify || performance.now() < wheelUntil;
    const k = instant ? 1 : 1 - Math.exp(-dt * (held ? 28 : 5.5));
    const g = rig.goal;
    const delta = Math.abs(g.az - rig.az) + Math.abs(g.el - rig.el) + Math.abs(g.dist - rig.dist) * 2
      + rig.target.distanceTo(g.target) * 4;
    // house3d: how far the model moves on screen this frame, in CSS pixels (turn + tilt of a point
    // half the model's span from the centre, zoom, pan). Dynamic resolution redraws sharp as soon
    // as this drops below half a pixel: the last second of a glide is too slow to see.
    const focal = height / (2 * Math.tan(rad(camera.fov) / 2));
    const half = span * 0.5;
    rigPx = (rad(Math.abs(g.az - rig.az) + Math.abs(g.el - rig.el)) * k * half / rig.dist
      + (Math.abs(g.dist - rig.dist) * k / rig.dist) * (half / rig.dist)
      + (rig.target.distanceTo(g.target) * k) / rig.dist) * focal;
    rig.az += (g.az - rig.az) * k;
    rig.el += (g.el - rig.el) * k;
    rig.dist += (g.dist - rig.dist) * k;
    rig.target.lerp(g.target, k);
    basis(rig.az, rig.el);
    camera.position.copy(rig.target).addScaledVector(fwd, -rig.dist);
    camera.up.set(0, 1, 0);
    camera.lookAt(rig.target);
    const a = rad(rig.az);
    for (const { house } of floors.values()) house.view(Math.sin(a), Math.cos(a));
    placeMoon(rig.az);
    return delta > 0.002;
  }

  // The outer walls follow the camera. The shadows wait for it to stop, so turning never stutters.
  function updateWalls(dt) {
    let active = false;
    for (const { house } of floors.values()) {
      const state = house.update(dt);
      if (state) active = true;
      if (state === 'stopped') wallsMoved = true;
    }
    return active;
  }

  /* ---------- state sync ---------- */

  function syncAll(opts = {}) {
    let i = 0;
    for (const [id, unit] of lights) {
      unit.apply(store.state.lights[id], { ...opts, delay: opts.stagger ? 0.25 + i++ * 0.06 : 0 });
    }
    for (const [id, unit] of acs) unit.apply(store.state.acs[id], opts);
    wake();
  }

  const unsubscribe = store.on((change) => {
    if (change.type === 'tick') return;
    if (change.type === 'light') lights.get(change.id).apply(store.state.lights[change.id]);
    else if (change.type === 'ac') acs.get(change.id).apply(store.state.acs[change.id]);
    else syncAll();
    wake();
  });

  /* ---------- picking ---------- */

  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let hovered = null;
  let drag = null;

  // house3d: `zones`: an HA group's floor zone under the pointer counts too (hover, press and hold),
  // as { kind: 'group', id, x, y }; the smallest group wins where zones overlap (it is drawn on top).
  function pick(ev, { zones = false } = {}) {
    const r = canvas.getBoundingClientRect();
    ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObjects(hitTargets, false);
    // Devices win over the floor they stand on, and over zones.
    const device = hits.find((h) => h.object.userData.kind !== 'room');
    if (device) return device.object.userData;
    if (zones) {
      const mine = [...zoneMeshes].filter(([k]) => k.startsWith(`${level.id}|`)).map(([, m]) => m);
      let best = null;
      for (const h of raycaster.intersectObjects(mine, false)) {
        const d = h.object.userData;
        if (!d.mask || !h.uv) continue;
        const x = Math.min(d.W - 1, Math.floor(h.uv.x * d.W));
        const y = Math.min(d.H - 1, Math.floor((1 - h.uv.y) * d.H));
        if (d.mask[x + y * d.W] && (!best || h.object.renderOrder > best.renderOrder)) best = h.object;
      }
      if (best) return { kind: 'group', id: best.userData.id, x: ev.clientX - r.left, y: ev.clientY - r.top };
    }
    return hits.length ? hits[0].object.userData : null;
  }

  // house3d: every device under or close to a touch, nearest first. Several = ask which one.
  const NEAR_PX = 36;
  function candidates(ev) {
    const r = canvas.getBoundingClientRect();
    const px = ev.clientX - r.left, py = ev.clientY - r.top;
    ndc.set((px / r.width) * 2 - 1, -(py / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const out = new Map();
    for (const hit of raycaster.intersectObjects(hitTargets, false)) {
      const t = hit.object.userData;
      if (t.kind !== 'room') out.set(`${t.kind}|${t.id}`, { kind: t.kind, id: t.id, d: 0 });
    }
    for (const u of [...lights.values(), ...acs.values()]) {
      if (!u.group.visible) continue;
      u.anchor(v).project(camera);
      if (v.z > 1) continue;
      const d = Math.hypot((v.x * 0.5 + 0.5) * width - px, (-v.y * 0.5 + 0.5) * height - py);
      const t = u.hit.userData;
      const k = `${t.kind}|${t.id}`;
      if (d < NEAR_PX && (!out.has(k) || out.get(k).d > d)) out.set(k, { kind: t.kind, id: t.id, d });
    }
    return [...out.values()].sort((a, b) => a.d - b.d);
  }

  function unitOf(t) {
    return t?.kind === 'light' ? lights.get(t.id) : t?.kind === 'ac' ? acs.get(t.id) : null;
  }

  function screenAnchor(t) {
    const unit = unitOf(t);
    if (!unit) return null;
    unit.anchor(v).project(camera);
    return { x: (v.x * 0.5 + 0.5) * width, y: (-v.y * 0.5 + 0.5) * height };
  }

  // house3d: a hovered zone brightens like a hovered group chip does
  function zoneGlow(id, on) {
    for (const [k, m] of zoneMeshes) if (k.endsWith(`|${id}`)) m.userData.goal = on ? 1 : ZONE_IDLE;
  }

  function setHover(t) {
    const same = hovered?.kind === t?.kind && hovered?.id === t?.id;
    if (same) return;
    const prev = unitOf(hovered);
    if (prev) prev.hoverGoal = 0;
    if (hovered?.kind === 'group') zoneGlow(hovered.id, false); // house3d
    hovered = t && t.kind !== 'room' ? t : null;
    const next = unitOf(hovered);
    if (next) next.hoverGoal = 1;
    if (hovered?.kind === 'group') zoneGlow(hovered.id, true);
    canvas.style.cursor = hovered ? 'pointer' : drag?.moved ? 'grabbing' : 'grab';
    onHover(hovered ? { ...hovered, ...screenAnchor(hovered) } : null);
    wake();
  }

  // Two fingers move the model and pinch to zoom, keeping what is under them under them.
  // A mouse moves it the same way, with the right or middle button or Shift held.
  const fingers = new Map();
  let pinch = null;
  let magnify = null;  // a trackpad's pinch
  let wheelMode = null;
  let wheelAt = 0;
  let wheelUntil = 0;
  const pair = () => {
    const [a, b = a] = fingers.values();
    return [a, b];
  };
  const spread = () => {
    const [a, b] = pair();
    return Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
  };
  // A point of the window, in pixels off the centre of the view.
  const offCentre = (x, y) => {
    const r = canvas.getBoundingClientRect();
    return { x: x - r.left - width / 2, y: y - r.top - height / 2 - (topInset - bottomInset) / 2 };
  };
  const between = () => {
    const [a, b] = pair();
    return offCentre((a.x + b.x) / 2, (a.y + b.y) / 2);
  };
  // The spot on the floor at a point off the centre, and moving the view to put it back there.
  const spotAt = (m) => {
    const off = floorOffset(m.x, m.y, rig.goal.dist);
    return { x: rig.goal.target.x + off.x, z: rig.goal.target.z + off.z };
  };
  function holdSpot(spot, m) {
    const off = floorOffset(m.x, m.y, rig.goal.dist);
    rig.pan.set(spot.x - off.x - rig.framed.x, 0, spot.z - off.z - rig.framed.z);
    frameGoal();
    userMoved();
    wake();
  }
  function zoomTo(zoom, spot, m) {
    rig.zoom = clamp(zoom, ZOOM_MIN, ZOOM_MAX);
    frameGoal();
    holdSpot(spot, m);
  }
  function startPinch() {
    pinch = { fingers: Math.min(2, fingers.size), spread: spread(), zoom: rig.zoom, spot: spotAt(between()) };
  }
  const movePinch = () => zoomTo(pinch.zoom * pinch.spread / spread(), pinch.spot, between());

  listen('pointerdown', (ev) => {
    canvas.setPointerCapture(ev.pointerId);
    fingers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    const mouseMoves = ev.pointerType === 'mouse' && (ev.button === 1 || ev.button === 2 || ev.shiftKey);
    if (fingers.size === 2 || mouseMoves) {
      startPinch();
      drag = null;
      setHover(null);
      if (mouseMoves) canvas.style.cursor = 'grabbing';
      return;
    }
    if (fingers.size > 2) return;
    // house3d: a finger wobbles a few pixels while held still, so touch needs more travel than a mouse
    // before the press becomes a turn of the view (and stops being a hold)
    drag = { x: ev.clientX, y: ev.clientY, az: rig.goal.az, el: rig.goal.el, moved: false,
      slop: ev.pointerType === 'mouse' ? 5 : 16, at: performance.now() };
    // house3d: pressing and holding a lamp or a device opens its controls instead of switching it
    const under = onHold ? pick(ev, { zones: true }) : null; // house3d: a group's zone too
    const many = onAmbiguous ? candidates(ev) : [];
    if ((under && under.kind !== 'room') || many.length > 1) {
      const d = drag;
      const at = { x: ev.clientX, y: ev.clientY };
      d.doHold = () => {
        if (d.held || d.moved) return;
        d.held = true;
        if (many.length > 1) onAmbiguous(many, at, 'hold');
        else { unitOf(under)?.bump?.(); onHold(under); }
        wake();
      };
      d.hold = setTimeout(() => { if (drag === d) d.doHold(); }, 450);
    }
  });
  listen('pointermove', (ev) => {
    if (fingers.has(ev.pointerId)) fingers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (pinch) {
      if (fingers.size >= pinch.fingers) movePinch();
      return;
    }
    if (drag) {
      if (drag.held) return; // the hold opened something: the rest of this press doesn't turn the view
      if (!drag.moved && Math.hypot(ev.clientX - drag.x, ev.clientY - drag.y) > drag.slop) {
        drag.moved = true; clearTimeout(drag.hold); setHover(null); canvas.style.cursor = 'grabbing';
        drag.x = ev.clientX; drag.y = ev.clientY; // turn from here, so the view doesn't jump by the slop
      }
      const dx = ev.clientX - drag.x;
      const dy = ev.clientY - drag.y;
      if (drag.moved) {
        rig.goal.az = drag.az - dx * 0.35;
        rig.goal.el = clamp(drag.el + dy * 0.3, EL_MIN, EL_MAX);
        frameGoal();
        userMoved();
        wake();
      }
      return;
    }
    setHover(pick(ev, { zones: true }));
  });
  const release = (ev) => {
    fingers.delete(ev.pointerId);
    if (pinch) { // lifting after a pinch picks nothing
      if (!fingers.size) { pinch = null; canvas.style.cursor = 'grab'; }
      else if (fingers.size >= 2) startPinch();
      return;
    }
    if (!drag) return;
    // house3d: a busy frame can deliver the release before the hold timer runs: a press held long
    // enough without moving is still a hold
    if (drag.doHold && !drag.moved && !drag.held && performance.now() - drag.at >= 450) drag.doHold();
    const wasDrag = drag.moved || drag.held; // a hold already did its thing
    clearTimeout(drag.hold);
    drag = null;
    canvas.style.cursor = 'grab';
    if (wasDrag) return;
    if (onAmbiguous) {
      const many = candidates(ev);
      if (many.length > 1) { onAmbiguous(many, { x: ev.clientX, y: ev.clientY }, 'tap'); wake(); return; }
    }
    const t = pick(ev);
    if (!t) { onPick(null); return; }
    if (t.kind === 'light') lights.get(t.id).bump();
    onPick(t);
    wake();
  };
  listen('pointerup', release);
  listen('pointercancel', (ev) => {
    fingers.delete(ev.pointerId);
    if (!fingers.size) { pinch = null; canvas.style.cursor = 'grab'; }
    else if (pinch && fingers.size >= 2) startPinch();
    if (drag) clearTimeout(drag.hold);
    drag = null;
  });
  listen('contextmenu', (ev) => ev.preventDefault());
  listen('pointerleave', () => { if (!drag) setHover(null); });
  // Two fingers on a trackpad move the model. A mouse wheel, which clicks by whole notches,
  // zooms, and so does ⌘ / Ctrl with either. One burst of scrolling is all one or the other.
  listen('wheel', (ev) => {
    ev.preventDefault();
    const held = ev.ctrlKey || ev.metaKey;
    const notch = ev.deltaMode === 1 || (ev.deltaX === 0 && ev.wheelDeltaY !== 0 && ev.wheelDeltaY % 120 === 0);
    if (ev.timeStamp - wheelAt > 160) wheelMode = notch ? 'zoom' : 'pan';
    wheelAt = ev.timeStamp;
    wheelUntil = performance.now() + 200;
    const unit = ev.deltaMode === 1 ? 16 : 1;
    if (held || wheelMode === 'zoom') {
      const m = offCentre(ev.clientX, ev.clientY);
      zoomTo(rig.zoom * Math.exp(ev.deltaY * unit * (held ? 0.0075 : 0.0015)), spotAt(m), m);
      return;
    }
    const off = floorOffset(ev.deltaX * unit, ev.deltaY * unit, rig.goal.dist);
    rig.pan.x += off.x;
    rig.pan.z += off.z;
    frameGoal();
    userMoved();
    wake();
  }, { passive: false });
  // A pinch on a trackpad (Safari's and WKWebView's own events; a finger pinch never gets here).
  listen('gesturestart', (ev) => {
    if (fingers.size) return;
    ev.preventDefault();
    const m = offCentre(ev.clientX, ev.clientY);
    magnify = { zoom: rig.zoom, spot: spotAt(m), m };
  });
  listen('gesturechange', (ev) => {
    if (!magnify) return;
    ev.preventDefault();
    zoomTo(magnify.zoom / ev.scale, magnify.spot, magnify.m);
  });
  listen('gestureend', () => { magnify = null; });
  canvas.style.cursor = 'grab';

  /* ---------- loop ---------- */

  let raf = 0;
  let last = 0;
  let awake = 0;       // frames still owed after the last change
  let running = false;
  let shadowAz = baseAz; // where the moon was when its shadows were last drawn

  function wake(frames = 2) {
    awake = Math.max(awake, frames);
    if (running && !raf) { last = performance.now(); capLast = 0; raf = requestAnimationFrame(frame); }
  }

  // house3d: frame-rate cap (G.maxFps, 0 = none; Display: "Lock to 60 fps"). On a 120 Hz screen
  // the stage would otherwise redraw 120 times a second while anything moves; an accumulator
  // skips refreshes so it averages maxFps on any refresh rate (90 Hz: two of every three).
  let capAcc = 0;
  let capLast = 0;
  function capSkips(now) {
    if (!(G.maxFps > 0)) return false;
    const iv = 1000 / G.maxFps;
    capAcc += capLast ? now - capLast : iv; // first frame after idle: draw at once
    capLast = now;
    if (capAcc < iv - 1.5) return true;     // 1.5 ms of slack for vsync jitter
    capAcc = Math.min(capAcc - iv, iv);     // carry the remainder, never a burst
    return false;
  }

  // house3d: dynamic resolution (G.motionPixelRatio). While the camera moves (turn, pan, zoom,
  // drag) the stage draws at motionPixelRatio so it stays smooth; once it has been still for a
  // moment it draws again at pixelRatio, as sharp as the screen allows. Lamps fading or fans
  // spinning with the camera still are drawn sharp. Without motionPixelRatio: always pixelRatio.
  const STILL_AFTER = 0.08; // seconds of (sub-pixel) stillness before the sharp redraw
  const STILL_PX = 0.5;     // camera movement per frame, in CSS px, that counts as still
  const prStill = () => Math.min(window.devicePixelRatio || 1, G.pixelRatio);
  const prMotion = () => (G.motionPixelRatio > 0 ? Math.min(prStill(), G.motionPixelRatio) : prStill());
  let stillFor = STILL_AFTER; // seconds the camera has been still
  let appliedPR = 0;
  function applyPixelRatio(pr, force = false, keepPrev = false) {
    if (!force && pr === appliedPR) return false;
    appliedPR = pr;
    renderer.setPixelRatio(pr);
    renderer.setSize(width, height, false);
    composer?.setPixelRatio(pr);
    composer?.setSize(width, height);
    if (bloom) { renderer.getDrawingBufferSize(bufferSize); bloom.setSize(bufferSize.x, bufferSize.y, keepPrev); }
    return true;
  }

  function frame(now) {
    raf = 0;
    if (capSkips(now)) { if (running) raf = requestAnimationFrame(frame); return; }
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    let active = updateRig(dt);
    // house3d: dynamic resolution: pick this frame's pixel ratio from how long the camera has been
    // still (moving less than STILL_PX a frame; a finger on the screen counts as moving).
    stillFor = (active && rigPx >= STILL_PX) || drag ? 0 : stillFor + dt;
    const wantPR = stillFor < STILL_AFTER ? prMotion() : prStill();
    // Sharpening (soft -> sharp) crossfades over G.sharpFade ms (lean glow path only); a new
    // movement switches back at once.
    const sharpen = wantPR > appliedPR && appliedPR > 0 && G.sharpFade > 0 && Boolean(bloom) && G.glow && G.glowLite;
    if (applyPixelRatio(wantPR, false, sharpen)) {
      active = true; // redraw at the new resolution
      if (sharpen) bloom.startFade(G.sharpFade);
    }
    if (bloom?.fading) active = true; // keep drawing until the crossfade is done
    active = updateWalls(dt) || active;
    for (const unit of lights.values()) active = unit.update(dt) || active;
    for (const unit of acs.values()) active = unit.update(dt) || active;
    active = presence.update(dt) || active;
    for (const m of zoneMeshes.values()) {
      const o = m.material.opacity;
      const g = m.userData.goal;
      if (Math.abs(o - g) > 0.005) { m.material.opacity = o + (g - o) * (1 - Math.exp(-dt * 8)); active = true; }
      else if (o !== g) { m.material.opacity = g; active = true; }
    }
    if (shadowFrames > 0 || (!active && (wallsMoved || Math.abs(rig.az - shadowAz) > 1))) {
      if (shadowFrames > 0 || wallsMoved) for (const shadow of lampShadows) shadow.needsUpdate = true;
      renderer.shadowMap.needsUpdate = true;
      shadowFrames = Math.max(0, shadowFrames - 1);
      wallsMoved = false;
      shadowAz = rig.az;
      active = true;
    }
    if (active || awake > 0) {
      draw(dt);
      awake = Math.max(0, awake - 1);
      if (hovered && active) onHover({ ...hovered, ...screenAnchor(hovered) });
    }
    // Keep ticking (without drawing) until the sharp redraw after the camera stops is due.
    if (running && (active || awake > 0 || appliedPR !== prStill())) raf = requestAnimationFrame(frame);
  }

  function resize() {
    const r = canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    width = r.width;
    height = r.height;
    applyPixelRatio(stillFor < STILL_AFTER ? prMotion() : prStill(), true);
    camera.aspect = width / height;
    // Centre the model between header and panel by shifting the projection window.
    camera.setViewOffset(width, height, 0, -(topInset - bottomInset) / 2, width, height);
    camera.updateProjectionMatrix();
    frameGoal();
    wake(3);
  }

  const world = {
    lights,
    acs,
    zoneMeshes, // house3d: for inspecting the group zones from the console
    get viewAngle() { return { az: rig.goal.az, el: rig.goal.el }; }, // house3d: read by the touch tests
    camera, // house3d: the touch tests find a lamp on screen with it

    setInsets(top, bottom) { topInset = top; bottomInset = bottom; resize(); },
    resize,

    get level() { return level.id; },

    // Shows another floor of the home (and the ones under it).
    setLevel(id) {
      const next = levelById.get(id);
      if (!next || next === level) return;
      level = next;
      showLevel();
      if (rig.focus && levelOf(rig.focus) !== level.id) rig.focus = null;
      placeMoon(rig.az);
      frameGoal();
      userMoved();
      wake(4);
      onLevel(level.id);
    },

    focus(next) {
      const on = next && levelOf(next);
      if (on && on !== level.id) world.setLevel(on);
      rig.focus = next;
      rig.zoom = next ? 1 : home.zoom;
      if (next) rig.pan.set(0, 0, 0);
      else rig.pan.copy(home.pan);
      rig.goal.az = nearestAz(next?.kind === 'ac' ? acView(acs.get(next.id).cfg) : home.az, rig.goal.az);
      rig.goal.el = next?.kind === 'ac' ? 30 : home.el;
      frameGoal();
      reportView();
      wake();
    },

    // house3d: auto-off countdowns: Map(item id -> { left, total }); items not in it show none
    setTimers(map) {
      let changed = false;
      for (const [id, unit] of lights) changed = unit.setTimer(map.get(id) || null) || changed;
      if (changed) wake(2);
    },

    // house3d: a strip's live LED colours ("RRGGBB" per LED) or null (livepixels.js)
    setPixels(id, hex) {
      if (lights.get(id)?.setPixels(hex)) wake(2);
    },

    // house3d: a presence sensor's live state { present, moving, distance (m), inBed }
    setPresence(id, s) {
      presence.set(id, s);
      lights.get(id)?.apply({ on: Boolean(s?.present || s?.inBed), brightness: 1, temp: 6500, color: '#7fd4ff' });
      wake(3);
    },

    // house3d: change graphics live (Display panel). Returns true if a reload is needed
    // (antialias, batch: both fixed when the stage is built).
    setGraphics(patch) {
      const batchWas = G.batch;
      Object.assign(G, patch);
      if ('pixelRatio' in patch || 'motionPixelRatio' in patch) resize();
      if (('glow' in patch || 'glowLite' in patch) && G.glow) { if (G.glowLite) ensureBloom(); else ensureComposer(); }
      if ('glowSamples' in patch && bloom) { bloom.dispose(); bloom = null; }
      // the lean glow never needs UnrealBloom's buffers (tens of MB of GPU memory): free them
      if (G.glowLite && composer) dropComposer();
      if ('shadowMix' in patch && G.shadowMix !== false) sun.castShadow = G.sunShadows;
      if ('lampShadows' in patch || 'lampShadowCap' in patch || 'lightBudget' in patch || 'shadowMix' in patch) {
        litKey = '';
        assignShadows();
        for (const sh of lampShadows) sh.needsUpdate = true;
      }
      if ('sunShadows' in patch) sun.castShadow = G.sunShadows;
      if ('sunDetail' in patch) {
        sun.shadow.mapSize.setScalar(G.sunDetail);
        sun.shadow.map?.dispose();
        sun.shadow.map = null;
      }
      if ('windowLight' in patch) for (const { beam } of windowBeams) beam.visible = G.windowLight;
      shadowFrames = 3;
      renderer.shadowMap.needsUpdate = true;
      wake(4);
      return ('antialias' in patch && patch.antialias !== renderer.getContextAttributes()?.antialias)
        || ('batch' in patch && Boolean(patch.batch) !== Boolean(batchWas))
        || ('fastShaders' in patch && Boolean(patch.fastShaders) !== shadersAtBoot.oneTapLampShadows)
        || ('lightCull' in patch && Boolean(patch.lightCull) !== shadersAtBoot.lightCull);
    },
    get graphics() { return { ...G, drawnPixelRatio: renderer.getPixelRatio(), size: [Math.round(width), Math.round(height)], fault: glFault }; },

    // Frames per second while the camera turns for `seconds` (the stage only draws while moving).
    measure(seconds = 3) {
      return new Promise((resolve) => {
        const az0 = rig.goal.az;
        let frames = 0;
        const t0 = performance.now();
        const step = (now) => {
          frames++;
          rig.goal.az = az0 + ((now - t0) / 1000) * 40;
          frameGoal();
          wake(2);
          if (now - t0 < seconds * 1000) requestAnimationFrame(step);
          else { rig.goal.az = az0; frameGoal(); wake(3); resolve(Math.round((frames / (now - t0)) * 10000) / 10); }
        };
        requestAnimationFrame(step);
      });
    },

    // house3d: a frame-time benchmark: orbits like measure() for `seconds` and reports the frame
    // intervals (median/p90/p99 ms), the CPU time of each draw and what one frame draws.
    bench(seconds = 4) {
      return new Promise((resolve) => {
        const az0 = rig.goal.az;
        const iv = [];
        let last = 0;
        benchCpu = [];
        benchDrawn = [];
        renderer.info.autoReset = false;
        const t0 = performance.now();
        const q = (a, p) => {
          const s = [...a].sort((x, y) => x - y);
          return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))] * 10) / 10 : null;
        };
        const step = (now) => {
          if (last) iv.push(now - last);
          last = now;
          rig.goal.az = az0 + ((now - t0) / 1000) * 40;
          frameGoal();
          wake(2);
          if (now - t0 < seconds * 1000) { requestAnimationFrame(step); return; }
          const cpu = benchCpu;
          const drawnAt = benchDrawn;
          const gaps = drawnAt.slice(1).map((t, i) => t - drawnAt[i]);
          benchCpu = null;
          renderer.info.autoReset = true;
          rig.goal.az = az0;
          frameGoal();
          wake(3);
          resolve({
            // frames actually drawn (a maxFps cap skips refreshes), and the time between them
            fps: Math.round((drawnAt.length / ((now - t0) / 1000)) * 10) / 10,
            frameMed: q(gaps, 0.5), frameP90: q(gaps, 0.9), frameP99: q(gaps, 0.99),
            maxFps: G.maxFps || 0,
            cpuMed: q(cpu, 0.5), cpuP90: q(cpu, 0.9),
            calls: benchInfo.calls, tris: benchInfo.tris, programs: renderer.info.programs?.length,
            lights: localLights?.filter((l) => l.visible && shownInScene(l)).length ?? null,
            fastShaders: { ...fastShaderState },
            renderPixelRatio: appliedPR, // what the frames above were drawn at (motion ratio while turning)
            graphics: world.graphics,
          });
        };
        requestAnimationFrame(step);
      });
    },

    // house3d: Home Assistant's sun.sun ({ azimuth, elevation } in degrees), or null.
    setSun(s) {
      sunState = s && Number.isFinite(s.azimuth) && Number.isFinite(s.elevation) ? s : null;
      placeSun();
      shadowFrames = 2;
      wake(3);
    },

    // house3d: Home Assistant groups as rounded floor zones (faint; bright while highlighted).
    setGroups(groups) {
      for (const z of zoneMeshes.values()) { z.parent?.remove(z); z.material.map?.dispose(); z.material.dispose(); z.geometry.dispose(); }
      zoneMeshes.clear();
      for (const l of config.levels) {
        const { group, meshes } = buildZones(config, groups, l);
        floors.get(l.id).group.add(group);
        for (const [id, m] of meshes) { m.userData.goal = ZONE_IDLE; m.material.opacity = ZONE_IDLE; zoneMeshes.set(`${l.id}|${id}`, m); }
      }
      wake(3);
    },
    showGroup(id, on) {
      for (const [k, m] of zoneMeshes) if (k.endsWith(`|${id}`)) m.userData.goal = on ? 1 : ZONE_IDLE;
      wake();
    },

    // house3d: marks a fixture (the wall plate behind a dumb device) for a few seconds.
    highlight(id, seconds) {
      const unit = lights.get(id);
      if (!unit) return false;
      if (unit.cfg.level !== level.id) world.setLevel(unit.cfg.level);
      unit.highlight(seconds);
      wake();
      return true;
    },

    // Back to the plan's own view, of whatever is in focus.
    resetView() {
      home.az = baseAz;
      home.el = baseEl;
      home.zoom = 1;
      home.pan.set(0, 0, 0);
      rig.zoom = 1;
      rig.pan.set(0, 0, 0);
      rig.goal.az = nearestAz(rig.focus?.kind === 'ac' ? acView(acs.get(rig.focus.id).cfg) : baseAz, rig.goal.az);
      rig.goal.el = rig.focus?.kind === 'ac' ? 30 : baseEl;
      frameGoal();
      reportView();
      wake();
    },

    // Camera sweep + staggered light-up, played whenever the panel appears.
    intro() {
      syncAll({ instant: true });
      for (const unit of lights.values()) { unit.level = 0; unit.write(); }
      for (const unit of acs.values()) unit.power = 0;
      syncAll({ stagger: true });
      frameGoal();
      rig.az = rig.goal.az - 16;
      rig.el = rig.goal.el + 9;
      rig.dist = rig.goal.dist * 1.28;
      rig.target.copy(rig.goal.target);
      wake(4);
    },

    setRunning(on) {
      running = on;
      if (on) wake(4);
      else if (raf) { cancelAnimationFrame(raf); raf = 0; }
    },

    // keepRenderer: the renderer goes on to a new world (see `renderer` above), so this frees what
    // the scene holds on the GPU instead of dropping the whole context. Call it after the new world
    // has drawn once: the programs both share then stay compiled.
    renderer,
    dispose({ keepRenderer = false } = {}) {
      unsubscribe();
      listening.abort();
      running = false;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      dropComposer();
      target?.dispose();
      bloom?.dispose();
      for (const b of batches) b.dispose();
      if (!keepRenderer) {
        renderer.dispose();
        renderer.forceContextLoss();
        return;
      }
      const done = new Set();
      const free = (x) => { if (x && !done.has(x)) { done.add(x); x.dispose(); } };
      scene.traverse((o) => {
        free(o.geometry);
        for (const m of [].concat(o.material || [])) {
          if (isSharedMaterial(m)) continue; // kit.js's cache, used by the next world too
          for (const v of Object.values(m)) if (v?.isTexture && !v.userData.shared) free(v);
          free(m);
        }
        if (o.isLight && o.shadow?.map) o.shadow.dispose();
      });
      if (scene.environment?.isTexture) free(scene.environment);
      if (scene.background?.isTexture) free(scene.background);
    },

    // Jump every running animation to its end state (used by tests and screenshots).
    settle(seconds = 6) {
      for (let t = 0; t < seconds; t += 0.05) {
        updateRig(0.05);
        updateWalls(0.05);
        for (const unit of lights.values()) unit.update(0.05);
        for (const unit of acs.values()) unit.update(0.05);
      }
      for (const shadow of lampShadows) shadow.needsUpdate = true;
      renderer.shadowMap.needsUpdate = true;
      draw(0);
    },
  };

  // Looking at an AC slightly from the side shows its airflow better.
  const acView = (cfg) => baseAz + (WALL_SIDE[cfg.wall] ?? 0);

  // The floor a room, a lamp or an AC is on.
  function levelOf(t) {
    if (t.kind === 'room') return config.rooms.find((r) => r.id === t.id)?.level;
    return (t.kind === 'ac' ? acs : lights).get(t.id)?.cfg.level;
  }

  syncAll({ instant: true });
  resize();
  updateRig(0, true);
  return world;
}

const WALL_SIDE = { north: -14, west: 14, south: 0, east: 0 };
