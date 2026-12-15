// Light fixtures: a small model, the real three.js light(s) it drives and the
// animation that eases both towards the device state.
import * as THREE from 'three';
import { box, cyl, mat, at } from './kit.js';
import { makeTimerBadge } from './timer.js';
import { QUALITY } from './quality.js';

const STOPS = [
  [2200, new THREE.Color('#ff9438')],
  [3000, new THREE.Color('#ffbd7a')],
  [4200, new THREE.Color('#ffe2c2')],
  [6500, new THREE.Color('#dfe9ff')],
];

export function tempToColor(kelvin, out = new THREE.Color()) {
  const k = Math.min(6500, Math.max(2200, kelvin));
  for (let i = 0; i < STOPS.length - 1; i++) {
    const [k0, c0] = STOPS[i];
    const [k1, c1] = STOPS[i + 1];
    if (k <= k1) return out.copy(c0).lerp(c1, (k - k0) / (k1 - k0));
  }
  return out.copy(STOPS[STOPS.length - 1][1]);
}

export function lightColor(state, out = new THREE.Color()) {
  return state.color ? out.set(state.color) : tempToColor(state.temp, out);
}

const DARK = '#23262e';

function glowMaterial() {
  return new THREE.MeshStandardMaterial({ color: '#8d8f96', roughness: 0.6, emissive: '#000000', emissiveIntensity: 1 });
}

function spot(intensity, y) {
  const light = new THREE.SpotLight(0xffffff, 0, 0, 1.2, 0.75, 2);
  light.position.set(0, y, 0);
  light.target.position.set(0, y - 1, 0);
  light.castShadow = true;
  light.shadow.mapSize.set(1024, 1024);
  light.shadow.camera.near = 0.15;
  light.shadow.camera.far = 9;
  light.shadow.bias = -0.0006;
  light.shadow.normalBias = 0.03;
  light.shadow.radius = 5;
  light.userData.max = intensity;
  light.userData.canShadow = true;
  return light;
}

function point(intensity, y, { shadow = true, distance = 0, x = 0, z = 0 } = {}) {
  const light = new THREE.PointLight(0xffffff, 0, distance, 2);
  light.position.set(x, y, z);
  if (shadow) {
    light.castShadow = true;
    light.shadow.mapSize.set(512, 512);
    light.shadow.camera.near = 0.08;
    light.shadow.camera.far = 9;
    light.shadow.bias = -0.003;
    light.shadow.normalBias = 0.03;
    light.shadow.radius = 4;
  }
  light.userData.max = intensity;
  light.userData.canShadow = light.castShadow;
  return light;
}

// Each fixture: { parts: Mesh[], glow: Mesh[] (emissive when on), lights: Light[], hit: [w, h, d, y] }
const fixtures = {
  ceiling(cfg, H) {
    const y = cfg.y ?? H - 0.14;
    return {
      parts: [at(cyl(0.012, 0.012, H - y - 0.05, mat(DARK), 8), 0, y + 0.05, 0)],
      glow: [at(cyl(0.27, 0.27, 0.055, glowMaterial(), 40), 0, y, 0)],
      lights: [spot(cfg.intensity ?? 20, y - 0.02)],
      hit: [0.75, 0.5, 0.75, y],
    };
  },

  pendant(cfg, H) {
    const y = cfg.y ?? 1.8;
    const globe = new THREE.Mesh(new THREE.SphereGeometry(0.17, 32, 20), glowMaterial());
    globe.position.set(0, y, 0);
    return {
      parts: [
        at(cyl(0.006, 0.006, H - y - 0.15, mat(DARK), 6), 0, y + 0.15, 0),
        at(cyl(0.04, 0.05, 0.05, mat(DARK, { rough: 0.4, metal: 0.6 }), 16), 0, y + 0.14, 0),
      ],
      glow: [globe],
      lights: [spot(cfg.intensity ?? 9, y - 0.05)],
      hit: [0.6, 0.7, 0.6, y],
    };
  },

  spots(cfg, H) {
    const y = cfg.y ?? H - 0.16;
    const glow = [-0.32, 0, 0.32].map((x) => at(cyl(0.055, 0.045, 0.1, glowMaterial(), 20), x, y - 0.05, 0)); // hang from the bar
    return {
      parts: [at(box(0.95, 0.03, 0.05, mat(DARK, { rough: 0.5 }), { r: 0.01 }), 0, y + 0.05, 0)],
      glow,
      lights: [spot(cfg.intensity ?? 20, y - 0.08)],
      hit: [1.1, 0.45, 0.5, y],
    };
  },

  floor(cfg) {
    const shade = cyl(0.14, 0.19, 0.3, glowMaterial(), 32);
    return {
      parts: [
        at(cyl(0.15, 0.16, 0.025, mat(DARK, { rough: 0.4, metal: 0.5 })), 0, 0, 0),
        at(cyl(0.011, 0.011, 1.3, mat(DARK, { rough: 0.4, metal: 0.5 }), 8), 0, 0.02, 0),
      ],
      glow: [at(shade, 0, 1.28, 0)],
      lights: [point(cfg.intensity ?? 3.4, 1.46)],
      hit: [0.6, 1.7, 0.6, 0.85],
    };
  },

  table(cfg) {
    const y = cfg.y ?? 0.5;
    return {
      parts: [
        at(cyl(0.065, 0.075, 0.02, mat(DARK, { rough: 0.4, metal: 0.5 })), 0, y, 0),
        at(cyl(0.01, 0.01, 0.18, mat(DARK, { rough: 0.4, metal: 0.5 }), 8), 0, y + 0.02, 0),
      ],
      glow: [at(cyl(0.085, 0.125, 0.17, glowMaterial(), 28), 0, y + 0.18, 0)],
      lights: [point(cfg.intensity ?? 1.5, y + 0.3)],
      hit: [0.5, 0.6, 0.5, y + 0.2],
    };
  },

  strip(cfg) {
    const y = cfg.y ?? 1;
    const length = cfg.length ?? 1;
    // house3d: "legs" (m) bends the strip into an inverted U (a TV backlight strip: top bar plus two legs
    // hanging down from its ends); "z" (m) moves it along the facing axis (negative = behind, e.g. a TV's back).
    const legs = Math.max(0, cfg.legs ?? 0);
    const z = cfg.z ?? 0;
    const lz = legs ? z - 0.08 : 0.05; // a U lights the wall behind it
    // house3d: per-LED colours (full quality only, see LightUnit.setPixels): cfg.leds = { legA, top, legB, skip }
    // LEDs counted up leg A (-x), across the top, down leg B; `skip` = positions with no data (a dead pad).
    const perLed = Boolean(legs && cfg.leds && !QUALITY.low);
    const n = perLed ? 3 : Math.max(1, Math.round(length / 1.0));
    const total = length + 2 * legs;
    const lights = [];
    // house3d: low power: one light for the whole strip. Three (top + legs) pushed the living room past the
    // light budget's slots with the TV and two lamps on: every pixel then shaded every light (the Tab S3 slowed).
    const lean = QUALITY.low;
    for (let i = 0; i < (lean ? 1 : n); i++) {
      const x = lean ? 0 : -length / 2 + (length / n) * (i + 0.5);
      lights.push(point(lean ? (cfg.intensity ?? 1.6) : ((cfg.intensity ?? 1.6) * length / total) / n, lean ? y - legs / 3 : y,
        { shadow: false, distance: 3.2, x, z: lz }));
    }
    const glow = [at(box(length, 0.022, 0.022, glowMaterial(), { r: 0.008 }), 0, y - 0.011, z)];
    if (legs) {
      for (const s of [-1, 1]) {
        if (!lean) lights.push(point((cfg.intensity ?? 1.6) * legs / total, y - legs / 2, { shadow: false, distance: 2.6, x: s * length / 2, z: lz }));
        glow.push(at(box(0.022, legs, 0.022, glowMaterial(), { r: 0.008 }), s * (length / 2 - 0.011), y - legs, z));
      }
    }
    let pixels = null;
    let pixelGroups = null;
    if (perLed) {
      const { legA = 0, top = 0, legB = 0, skip = [] } = cfg.leds;
      const at2 = [];
      for (let p = 0; p < legA + top + legB; p++) {
        if (skip.includes(p)) continue;
        if (p < legA) at2.push([-length / 2 + 0.011, y - legs + (legs * (p + 0.5)) / legA]);
        else if (p < legA + top) at2.push([-length / 2 + (length * (p - legA + 0.5)) / top, y]);
        else at2.push([length / 2 - 0.011, y - (legs * (p - legA - top + 0.5)) / legB]);
      }
      pixels = new THREE.InstancedMesh(new THREE.BoxGeometry(0.014, 0.014, 0.01),
        new THREE.MeshBasicMaterial({ color: '#ffffff', toneMapped: false }), at2.length);
      const m4 = new THREE.Matrix4();
      const black = new THREE.Color(0, 0, 0);
      at2.forEach(([px, py], i) => { pixels.setMatrixAt(i, m4.makeTranslation(px, py, z - 0.016)); pixels.setColorAt(i, black); });
      pixels.visible = false;
      // each point light takes the mean of the LEDs nearest to it
      pixelGroups = lights.map(() => []);
      at2.forEach(([px, py], i) => {
        let best = 0;
        let bd = Infinity;
        lights.forEach((l, j) => { const d = (l.position.x - px) ** 2 + (l.position.y - py) ** 2; if (d < bd) { bd = d; best = j; } });
        pixelGroups[best].push(i);
      });
    }
    return {
      parts: [],
      glow,
      lights,
      pixels,
      pixelGroups,
      hit: [length + 0.2, Math.max(0.4, legs + 0.2), 0.4, y - legs / 2],
    };
  },

  // ---------- house3d: wall plates ----------
  // A plate stands on its wall's centre line, facing into the room (+z, turned by `rot`).
  switch(cfg) {
    const y = cfg.y ?? 1.2; // the plate's centre (boxes stand on their base, hence the - h/2)
    return {
      parts: [at(box(0.085, 0.125, 0.012, mat('#ecebe6', { rough: 0.5 }), { r: 0.006 }), 0, y - 0.0625, 0.11)],
      glow: [at(box(0.032, 0.062, 0.014, glowMaterial(), { r: 0.004 }), 0, y - 0.031, 0.12)],
      lights: [],
      hit: [0.32, 0.34, 0.32, y],
    };
  },

  outlet(cfg) {
    const y = cfg.y ?? 0.3;
    const socket = mat('#3a3d44', { rough: 0.6 });
    return {
      parts: [
        at(box(0.075, 0.12, 0.012, mat('#ecebe6', { rough: 0.5 }), { r: 0.006 }), 0, y - 0.06, 0.11), // centred on y
        at(box(0.03, 0.028, 0.004, socket, { r: 0.003 }), 0, y + 0.014, 0.118), // sockets centred at y ± 0.028
        at(box(0.03, 0.028, 0.004, socket, { r: 0.003 }), 0, y - 0.042, 0.118),
      ],
      glow: [at(box(0.012, 0.012, 0.006, glowMaterial(), { r: 0.002 }), 0.026, y + 0.042, 0.12)],
      lights: [],
      hit: [0.3, 0.32, 0.3, y],
    };
  },

  // ---------- house3d: dumb devices ----------
  ceilingFan(cfg, H) {
    const y = cfg.y ?? H - 0.42;
    const metal = mat('#9aa0a8', { rough: 0.35, metal: 0.7 });
    const blades = new THREE.Group();
    for (let i = 0; i < 4; i++) {
      const b = at(box(0.62, 0.012, 0.13, mat('#d8d4cc', { rough: 0.7 }), { r: 0.01 }), 0.42, 0, 0);
      const arm = new THREE.Group();
      arm.add(b);
      arm.rotation.y = (i * Math.PI) / 2;
      blades.add(arm);
    }
    blades.position.y = y + 0.08;
    return {
      parts: [
        at(cyl(0.012, 0.012, H - y - 0.12, metal, 8), 0, y + 0.12, 0),
        at(cyl(0.11, 0.13, 0.1, metal, 24), 0, y + 0.04, 0),
        blades,
      ],
      // the light kit's dome hangs right under the motor (its rim at the motor's bottom, y + 0.04)
      glow: cfg.hasLight === false ? [] : [at(new THREE.Mesh(new THREE.SphereGeometry(0.1, 24, 12, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2), glowMaterial()), 0, y + 0.04, 0)],
      lights: cfg.hasLight === false ? [] : [point(cfg.intensity ?? 6, y - 0.1)],
      spin: blades,
      hit: [1.2, 0.5, 1.2, y + 0.05],
    };
  },

  // house3d: a small floor / table fan (the round Honeywell kind): a grilled drum in a U-bracket
  // on a low base, facing +z; the blades turn while it is on. Stands on furniture under it too.
  floorFan(cfg) {
    const y0 = cfg.y ?? 0;
    const C = y0 + 0.2;   // the drum's centre
    const R = 0.16;       // its radius
    const black = mat('#1c1e22', { rough: 0.55 });
    const grille = mat('#2c3036', { rough: 0.45, metal: 0.3 });
    const centred = (geo, m, x, y, z) => { const o = new THREE.Mesh(geo, m); o.position.set(x, y, z); return o; };
    const ring = (r, tube, z, m = grille) => centred(new THREE.TorusGeometry(r, tube, 6, 48), m, 0, C, z);
    const shroud = centred(new THREE.CylinderGeometry(R, R, 0.11, 48, 1, true), black, 0, C, 0);
    shroud.rotation.x = Math.PI / 2;
    shroud.material = black.clone();
    shroud.material.side = THREE.DoubleSide;
    const spokes = (z) => Array.from({ length: 8 }, (_, i) => {
      const s = centred(new THREE.CylinderGeometry(0.0025, 0.0025, R * 2 - 0.01, 4), grille, 0, C, z);
      s.rotation.z = (i * Math.PI) / 8;
      return s;
    });
    const motor = centred(new THREE.CylinderGeometry(0.065, 0.075, 0.07, 28), black, 0, C, -0.085);
    motor.rotation.x = Math.PI / 2;
    const badge = centred(new THREE.CylinderGeometry(0.035, 0.035, 0.008, 24), mat('#3a3e46', { rough: 0.4, metal: 0.4 }), 0, C, 0.06);
    badge.rotation.x = Math.PI / 2;
    const blades = new THREE.Group();
    for (let i = 0; i < 3; i++) {
      const arm = new THREE.Group();
      arm.add(at(box(0.12, 0.075, 0.006, mat('#2a2d33', { rough: 0.5 }), { r: 0.003 }), 0.075, -0.0375, 0)); // centred on the hub
      arm.rotation.z = (i * Math.PI * 2) / 3;
      blades.add(arm);
    }
    blades.position.set(0, C, 0.012);
    const arm = (x) => at(box(0.022, C - y0 + 0.01, 0.035, black, { r: 0.008 }), x, y0 + 0.02, 0);
    const pivot = (x) => { const p = centred(new THREE.CylinderGeometry(0.026, 0.026, 0.02, 20), grille, x, C, 0); p.rotation.z = Math.PI / 2; return p; };
    return {
      parts: [
        at(box(0.38, 0.035, 0.2, black, { r: 0.016 }), 0, y0, -0.01),                         // base
        at(cyl(0.022, 0.022, 0.014, grille, 20), 0.12, y0 + 0.035, 0.05),                      // speed knob
        arm(-R - 0.014), arm(R + 0.014), pivot(-R - 0.03), pivot(R + 0.03),
        shroud, motor, badge, blades,
        ring(R, 0.008, 0.055), ring(0.12, 0.003, 0.055), ring(0.085, 0.003, 0.055), ring(0.05, 0.003, 0.055), ...spokes(0.055), // front grille
        ring(R, 0.008, -0.055), ring(0.11, 0.003, -0.055), ...spokes(-0.055),                                                // back grille
      ],
      glow: [],
      lights: [],
      spin: blades,
      spinAxis: 'z',
      hit: [0.45, 0.45, 0.35, C],
    };
  },

  fan(cfg) {
    const dark = mat(DARK, { rough: 0.5, metal: 0.3 });
    const blades = new THREE.Group();
    for (let i = 0; i < 3; i++) {
      const arm = new THREE.Group();
      arm.add(at(box(0.16, 0.06, 0.01, mat('#cfd4da', { rough: 0.5 })), 0.09, -0.03, 0)); // centred on the hub
      arm.rotation.z = (i * Math.PI * 2) / 3;
      blades.add(arm);
    }
    blades.position.set(0, 1.05, 0.08);
    return {
      parts: [
        at(cyl(0.16, 0.18, 0.03, dark, 24), 0, 0, 0),
        at(cyl(0.015, 0.015, 0.97, dark, 8), 0, 0.03, 0), // up to the motor
        at(cyl(0.07, 0.07, 0.12, dark, 20), 0, 1.0, 0),
        at(new THREE.Mesh(new THREE.TorusGeometry(0.2, 0.008, 6, 40), dark), 0, 1.05, 0.09),
        blades,
      ],
      glow: [at(box(0.02, 0.02, 0.01, glowMaterial()), 0, 0.98, 0.07)],
      lights: [],
      spin: blades,
      spinAxis: 'z',
      hit: [0.6, 1.3, 0.6, 0.65],
    };
  },

  tv(cfg) {
    const y = cfg.y ?? 0.95;
    const w = cfg.length ?? 1.25;
    const screen = new THREE.MeshStandardMaterial({ color: '#0b0d12', roughness: 0.3, emissive: '#000000', emissiveIntensity: 1 });
    return {
      parts: [
        at(box(w + 0.03, w * 0.58, 0.04, mat('#15171c', { rough: 0.4 }), { r: 0.01 }), 0, y - w * 0.29, 0),
        ...(cfg.surface ? [at(box(0.3, 0.02, 0.18, mat('#15171c', { rough: 0.4 }), { r: 0.006 }), 0, y - w * 0.29 - 0.03, 0.02),
          at(box(0.06, 0.03, 0.03, mat('#15171c', { rough: 0.4 })), 0, y - w * 0.29 - 0.03, 0)] : []),
      ],
      glow: [at(box(w, w * 0.55, 0.01, screen, { r: 0.004 }), 0, y - w * 0.275, 0.022)],
      glowScale: 0.3,
      // house3d: low power: the screen glows but lights nothing (a light costs every pixel on the Tab S3)
      lights: QUALITY.low ? [] : [point(cfg.intensity ?? 1.2, y, { shadow: false, distance: 3, z: 0.4 })],
      hit: [w + 0.2, w * 0.65, 0.4, y],
    };
  },

  soundbar(cfg) {
    const y = cfg.y ?? 0.55;
    const w = cfg.length ?? 1.2;
    return {
      parts: [
        at(box(w, 0.065, 0.12, mat('#16181d', { rough: 0.55 }), { r: 0.025 }), 0, y - 0.0325, 0),
        at(box(w - 0.04, 0.045, 0.004, mat('#23262d', { rough: 0.9 }), { r: 0.01 }), 0, y - 0.022, 0.061),
      ],
      glow: [at(box(0.05, 0.008, 0.004, glowMaterial(), { r: 0.002 }), w * 0.3, y - 0.014, 0.064)],
      lights: [],
      hit: [w + 0.2, 0.35, 0.4, y + 0.03],
    };
  },

  speaker(cfg) {
    const y = cfg.y ?? 0.9;
    const dark = mat('#1a1c21', { rough: 0.6 });
    // on a floor stand, unless it sits on furniture (then the box stands on the top)
    const stand = cfg.surface ? [] : [at(cyl(0.11, 0.12, 0.02, dark, 20), 0, 0, 0), at(cyl(0.012, 0.012, y - 0.1, dark, 8), 0, 0.02, 0)];
    return {
      parts: [
        ...stand,
        at(box(0.14, 0.2, 0.13, dark, { r: 0.015 }), 0, y - 0.1, 0),
        // front: a woofer and a tweeter on the +z face
        at(cyl(0.045, 0.045, 0.006, mat('#4a4f5a', { rough: 0.8 }), 24).rotateX(Math.PI / 2), 0, y - 0.03, 0.066),
        at(cyl(0.018, 0.018, 0.006, mat('#5a606c', { rough: 0.5 }), 16).rotateX(Math.PI / 2), 0, y + 0.045, 0.066),
      ],
      glow: [at(box(0.012, 0.012, 0.004, glowMaterial()), 0.045, y + 0.08, 0.066)],
      lights: [],
      hit: [0.4, y + 0.3, 0.4, (y + 0.3) / 2],
    };
  },

  // house3d: front-loading washer and dryer (front = +z). The drum turns and the window glows while running.
  washer(cfg) { return laundry(cfg, '#9cc8ff'); },
  // a fridge as a device (furniture 'fridge' is decoration only): link or power it like any device
  fridge() {
    const body = mat('#c5c9d0', { rough: 0.35, metal: 0.5 });
    const handle = mat('#70747c', { metal: 0.7, rough: 0.3 });
    return {
      parts: [
        at(box(0.7, 1.92, 0.68, body, { r: 0.025 }), 0, 0, 0),
        at(box(0.66, 0.008, 0.005, mat('#7c8088'), { r: 0 }), 0, 1.25, 0.34),
        at(box(0.02, 0.5, 0.03, handle, { r: 0.008 }), -0.26, 1.34, 0.35),
        at(box(0.02, 0.4, 0.03, handle, { r: 0.008 }), -0.26, 0.76, 0.35),
      ],
      glow: [at(box(0.06, 0.02, 0.006, glowMaterial(), { r: 0.003 }), 0.2, 1.55, 0.343)],
      lights: [],
      hit: [0.85, 2.0, 0.85, 0.96],
    };
  },
  dryer(cfg) { return laundry(cfg, '#ffc48a'); },

  // house3d: a presence sensor (a small radar module); its LED lights while someone is there
  presence(cfg) {
    const y = cfg.y ?? 1.0;
    return {
      parts: [at(box(0.07, 0.05, 0.025, mat('#e9ebee', { rough: 0.5 }), { r: 0.008 }), 0, y - 0.025, 0)],
      glow: [at(box(0.012, 0.012, 0.004, glowMaterial(), { r: 0.002 }), 0.02, y + 0.008, 0.014)],
      lights: [],
      hit: [0.35, 0.35, 0.35, y],
    };
  },

  // house3d: an e-bike, front wheel towards +z. A device like any other: link it to the smart plug
  // its charger is on (or set poweredBy); while that is on, the battery's charge LEDs glow.
  bike() {
    const frame = mat('#2b3038', { rough: 0.35, metal: 0.6 });
    const black = mat('#15171b', { rough: 0.8 });
    const chrome = mat('#aeb3bb', { rough: 0.3, metal: 0.8 });
    const R = 0.33, AY = 0.36, AZ = 0.57;   // wheel radius, axle height, half wheelbase
    // a tube between two points of the bike's side (y, z), x = 0
    const tube = (a, b, r = 0.022, m = frame) => {
      const A = new THREE.Vector3(0, a[0], a[1]), B = new THREE.Vector3(0, b[0], b[1]);
      const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, A.distanceTo(B), 12), m);
      mesh.position.copy(A).add(B).multiplyScalar(0.5);
      mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), B.clone().sub(A).normalize());
      return mesh;
    };
    const wheel = (z) => {
      const parts = [];
      const tyre = new THREE.Mesh(new THREE.TorusGeometry(R, 0.03, 10, 48), black);
      const rim = new THREE.Mesh(new THREE.TorusGeometry(R - 0.035, 0.011, 8, 48), chrome);
      for (const m of [tyre, rim]) { m.rotation.y = Math.PI / 2; m.position.set(0, AY, z); parts.push(m); }
      for (let i = 0; i < 8; i++) {        // spokes
        const s = new THREE.Mesh(new THREE.CylinderGeometry(0.003, 0.003, (R - 0.04) * 2, 4), chrome);
        s.rotation.x = (i * Math.PI) / 8;
        s.position.set(0, AY, z);
        parts.push(s);
      }
      const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.1, 16), chrome);
      hub.rotation.z = Math.PI / 2;
      hub.position.set(0, AY, z);
      parts.push(hub);
      return parts;
    };
    const BB = [0.3, -0.05], ST = [0.8, -0.2], HT = [0.9, 0.4], HB = [0.7, 0.46];
    const motor = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.075, 0.07, 24), mat('#3a3f48', { rough: 0.5, metal: 0.4 }));
    motor.rotation.z = Math.PI / 2;
    motor.position.set(0, AY, -AZ);
    const ring = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.008, 28), chrome); // chainring
    ring.rotation.z = Math.PI / 2;
    ring.position.set(0.05, BB[0], BB[1]);
    const crank = tube([BB[0] + 0.16, BB[1] + 0.03], [BB[0] - 0.16, BB[1] - 0.03], 0.012, chrome);
    crank.position.x = 0.07;
    // the battery sits on the down tube; its LED strip is the glow (charging)
    const dir = Math.atan2(HB[1] - BB[1], HB[0] - BB[0]);      // the down tube's angle from +y in the y-z plane
    const mid = [(BB[0] + HB[0]) / 2, (BB[1] + HB[1]) / 2];
    const up = [Math.sin(dir) * 0.06, -Math.cos(dir) * 0.06]; // off the tube, on its upper side
    const battery = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.4, 0.085), mat('#1d2026', { rough: 0.45 }));
    battery.rotation.x = dir;
    battery.position.set(0, mid[0] + up[0] * 0.9, mid[1] + up[1] * 0.9);
    const leds = new THREE.Mesh(new THREE.BoxGeometry(0.094, 0.16, 0.012), glowMaterial());
    leds.rotation.x = dir;
    leds.position.set(0, mid[0] + up[0] * 1.55, mid[1] + up[1] * 1.55);
    const saddle = at(box(0.15, 0.05, 0.26, black, { r: 0.02 }), 0, 0.93, -0.28);
    const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 0.62, 12), black);
    bar.rotation.z = Math.PI / 2;
    bar.position.set(0, 1.02, 0.34);
    return {
      parts: [
        ...wheel(-AZ), ...wheel(AZ), motor, ring, crank, battery, saddle, bar,
        tube(BB, HB, 0.03), tube(BB, ST, 0.024), tube(ST, HT, 0.022), tube(HB, HT, 0.03), // down, seat, top, head tubes
        tube(BB, [AY, -AZ], 0.015), tube([ST[0] - 0.03, ST[1] - 0.01], [AY, -AZ], 0.014),  // chain and seat stays
        tube(HB, [AY, AZ], 0.018), tube(ST, [0.93, -0.25], 0.014, chrome),                 // fork, seat post
        tube(HT, [1.02, 0.34], 0.016),                                                     // stem
      ],
      glow: [leds],
      lights: [],
      hit: [0.7, 1.1, 1.85, 0.55],
    };
  },

  appliance(cfg) {
    const s = cfg.length ?? 0.4;
    const y = cfg.y ?? 0;
    return {
      parts: [at(box(s, s, s, mat('#c9ccd2', { rough: 0.6 }), { r: 0.03 }), 0, y, 0)],
      glow: [at(box(0.03, 0.03, 0.006, glowMaterial()), s * 0.3, y + s * 0.8, s / 2 + 0.003)],
      lights: [],
      hit: [s + 0.2, s + 0.2, s + 0.2, y + s / 2],
    };
  },
};

function laundry(cfg, tint) {
  const W = 0.6, H = 0.85, D = 0.6;
  const white = mat('#eef0f2', { rough: 0.45 });
  const chrome = mat('#b9bec7', { rough: 0.25, metal: 0.8 });
  const dark = mat('#2a2e36', { rough: 0.5 });
  const drum = new THREE.Group();
  // the door window glows (a glow mesh of its own: glow meshes are re-parented by LightUnit)
  const glass = new THREE.MeshStandardMaterial({ color: '#1b2230', roughness: 0.15, emissive: tint, emissiveIntensity: 0 });
  const windowDisc = at(new THREE.Mesh(new THREE.CircleGeometry(0.14, 32), glass), 0, 0.4, D / 2 + 0.01);
  for (let i = 0; i < 3; i++) {          // paddles in front of it, so the turning shows
    const paddle = at(box(0.025, 0.1, 0.01, mat('#c9ced6', { rough: 0.4 }), { r: 0.004 }), 0, 0.03, 0.006);
    const arm = new THREE.Group();
    arm.add(paddle);
    arm.rotation.z = (i * Math.PI * 2) / 3;
    drum.add(arm);
  }
  drum.position.set(0, 0.4, D / 2 + 0.012);
  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.17, 0.022, 10, 40), chrome);
  ring.position.set(0, 0.4, D / 2 + 0.012);
  return {
    parts: [
      at(box(W, H, D, white, { r: 0.03 }), 0, 0, 0),
      at(box(W - 0.04, 0.1, 0.01, dark, { r: 0.006 }), 0, H - 0.13, D / 2 + 0.002),          // control panel
      at(cyl(0.03, 0.03, 0.02, chrome, 20).rotateX(Math.PI / 2), W * 0.3, H - 0.08, D / 2 + 0.012), // dial
      ring, drum,
    ],
    glow: [windowDisc, at(box(0.03, 0.012, 0.006, glowMaterial(), { r: 0.002 }), -W * 0.32, H - 0.086, D / 2 + 0.01)], // centred on the panel, like the dial
    lights: [],
    spin: drum,
    spinAxis: 'z',
    hit: [W + 0.15, H + 0.1, D + 0.15, H / 2],
  };
}

// The halo that marks a plate when the device it powers is tapped (seen through walls).
let ringTexture = null;
function ringMap() {
  if (ringTexture) return ringTexture;
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  g.strokeStyle = '#ffffff';
  g.lineWidth = 10;
  g.beginPath(); g.arc(64, 64, 50, 0, Math.PI * 2); g.stroke();
  g.globalAlpha = 0.35; g.lineWidth = 22;
  g.beginPath(); g.arc(64, 64, 50, 0, Math.PI * 2); g.stroke();
  ringTexture = new THREE.CanvasTexture(c);
  ringTexture.userData.shared = true; // every world's halos use it: a world's dispose leaves it alone
  return ringTexture;
}

const tmp = new THREE.Color();
const PLATE_FACE = { switch: 0.14, outlet: 0.14 }; // halo sits just in front of a wall plate

export class LightUnit {
  constructor(cfg, H) {
    this.cfg = cfg;
    this.id = cfg.id;
    const f = fixtures[cfg.type](cfg, H);

    this.group = new THREE.Group();
    this.group.position.set(cfg.pos[0], 0, cfg.pos[1]);
    this.group.rotation.y = THREE.MathUtils.degToRad(cfg.rot || 0);

    this.model = new THREE.Group();
    this.pivotY = f.hit[3];
    this.model.position.y = this.pivotY;
    for (const m of [...f.parts, ...f.glow]) {
      m.position.y -= this.pivotY;
      m.castShadow = false;
      m.receiveShadow = false;
      this.model.add(m);
    }
    this.group.add(this.model);

    this.glow = f.glow.map((m) => m.material);
    // house3d: tags for the render batcher (world.js may merge a unit's static meshes): an Object3D
    // that moves after construction is a scope of its own; a material that changes is kept as it is.
    this.model.userData.anim = true;                    // hover and the tap pulse scale it (write())
    if (f.spin) f.spin.userData.anim = true;            // fan blades, the washer / dryer drum
    for (const m of this.glow) m.userData.live = true;  // emissive and colour follow the state
    this.lights = f.lights;
    this.spin = f.spin || null;           // fan blades: turn while powered
    // ceiling fan pull-strings: powered by its switch, only what is pulled on runs
    this.spinOn = cfg.fanString !== 'off';
    this.lightOn = !(cfg.type === 'ceilingFan' && cfg.lightString === 'off');
    this.glowScale = f.glowScale ?? 1;    // a screen glows softer than a lamp
    this.spinAxis = f.spinAxis || 'y';
    this.flash = 0;                       // seconds of highlight left
    this.ring = new THREE.Sprite(new THREE.SpriteMaterial({ map: ringMap(), color: '#59a8ff', transparent: true, opacity: 0, depthTest: false }));
    this.ring.renderOrder = 10;
    this.ring.visible = false;
    this.ring.position.set(0, f.hit[3], PLATE_FACE[cfg.type] ?? 0);
    this.badgeAt = [f.hit[3] + f.hit[1] / 2 + 0.12, PLATE_FACE[cfg.type] ?? 0]; // house3d: over its top
    this.badge = null;  // house3d: auto-off countdown (made on first use)
    this.timerLeft = 0;
    this.group.add(this.ring);
    for (const l of this.lights) {
      this.group.add(l);
      if (l.target) this.group.add(l.target);
    }

    const [hw, hh, hd, hy] = f.hit;
    this.hit = new THREE.Mesh(new THREE.BoxGeometry(hw, hh, hd), new THREE.MeshBasicMaterial());
    this.hit.position.y = hy;
    this.hit.visible = false;
    this.hit.userData = { kind: 'light', id: cfg.id };
    this.group.add(this.hit);

    this.level = 0;        // eased 0..1 output
    this.goal = 0;
    this.color = new THREE.Color('#ffbd7a');
    this.goalColor = this.color.clone();
    this.hover = 0;
    this.hoverGoal = 0;
    this.pulse = 0;
    this.delay = 0;
    // house3d: live per-LED colours of a strip (setPixels); its own scope, so the batcher leaves it alone
    this.pixels = f.pixels || null;
    if (this.pixels) {
      this.pixels.position.y = -this.pivotY;
      this.pixels.userData.anim = true;
      this.pixels.material.userData.live = true;
      this.model.add(this.pixels);
      this.pixGroups = f.pixelGroups;
      this.pixCur = new Float32Array(this.pixels.count * 3);
      this.pixGoal = new Float32Array(this.pixels.count * 3);
      this.pixLive = false;
      this.pixMoving = false;
    }
    this.write();
  }

  /**
   * house3d: a strip's live colours, "RRGGBB" per LED in data order (WLED's live view), or null to go back
   * to its one colour. LED values are linear light: the hue is kept and dim LEDs are lifted (square root of
   * the level) so a dark scene still reads. Returns true if the picture changes.
   */
  setPixels(hex) {
    if (!this.pixels) return false;
    if (!hex) {
      const was = this.pixLive;
      this.pixLive = false;
      if (was) this.write();
      return was;
    }
    const n = Math.min(this.pixels.count, Math.floor(hex.length / 6));
    for (let i = 0; i < n; i++) {
      const r = parseInt(hex.substr(6 * i, 2), 16) || 0;
      const g = parseInt(hex.substr(6 * i + 2, 2), 16) || 0;
      const b = parseInt(hex.substr(6 * i + 4, 2), 16) || 0;
      const mx = Math.max(r, g, b);
      const k = mx ? Math.sqrt(mx / 255) / mx : 0;
      this.pixGoal[3 * i] = r * k;
      this.pixGoal[3 * i + 1] = g * k;
      this.pixGoal[3 * i + 2] = b * k;
    }
    if (!this.pixLive) this.pixCur.set(this.pixGoal);
    this.pixLive = true;
    this.pixMoving = true;
    this.write();
    return true;
  }

  // Anchor used for tooltips.
  anchor(out) {
    return out.set(0, this.pivotY + 0.25, 0).applyMatrix4(this.group.matrixWorld);
  }

  apply(state, { instant = false, delay = 0 } = {}) {
    const dimmable = this.cfg.capabilities.includes('brightness');
    this.goal = state.on ? (dimmable ? state.brightness : 1) : 0;
    lightColor(state, this.goalColor);
    this.delay = delay;
    if (instant) {
      this.level = this.goal;
      this.color.copy(this.goalColor);
      this.write();
    } else if (this.level < 0.01) {
      this.color.copy(this.goalColor); // nothing visible yet: no need to fade the hue
    }
  }

  bump() { this.pulse = 1; }

  /** house3d: an auto-off countdown { left, total } (seconds), or null. Returns true if the picture changed. */
  setTimer(t) {
    if (!t) {
      if (!this.badge?.sprite.visible) return false;
      this.badge.sprite.visible = false;
      return true;
    }
    if (!this.badge) {
      this.badge = makeTimerBadge();
      this.badge.sprite.position.set(0, this.badgeAt[0], this.badgeAt[1]);
      this.group.add(this.badge.sprite);
    }
    this.timerLeft = t.left;
    const shown = !this.badge.sprite.visible;
    this.badge.sprite.visible = true;
    return this.badge.set(t) || shown;
  }

  /** Marks this fixture for a few seconds (a halo, visible through walls). */
  highlight(seconds = 4) { this.flash = seconds; this.ring.visible = true; }

  update(dt) {
    let extra = false;
    if (this.flash > 0) {
      this.flash = Math.max(0, this.flash - dt);
      const t = this.flash;
      const k = Math.min(1, t / 0.4); // fade out at the end
      this.ring.material.opacity = k * (0.55 + 0.45 * Math.sin(t * 9));
      this.ring.scale.setScalar(0.55 + 0.12 * Math.sin(t * 9));
      if (t === 0) this.ring.visible = false;
      extra = true;
    }
    // house3d: the last minute of an auto-off countdown: the badge beats
    if (this.badge?.sprite.visible && this.timerLeft < 60) {
      this.timerClock = (this.timerClock || 0) + dt;
      this.badge.sprite.scale.setScalar(0.024 * (1 + 0.08 * Math.sin(this.timerClock * 6)));
      extra = true;
    } else if (this.badge) this.badge.sprite.scale.setScalar(0.024);
    if (this.spin && this.spinOn && this.level > 0.02) {
      this.spin.rotation[this.spinAxis] += dt * 9 * this.level;
      extra = true;
    }
    return this.step(dt) || extra;
  }

  step(dt) {
    if (this.delay > 0) { this.delay -= dt; return true; }
    // house3d: live LED colours ease towards each new reading (they come every few seconds)
    let px = false;
    if (this.pixels && this.pixLive && this.pixMoving) {
      const kp = 1 - Math.exp(-dt * 3);
      let d = 0;
      for (let i = 0; i < this.pixCur.length; i++) {
        const v = this.pixGoal[i] - this.pixCur[i];
        this.pixCur[i] += v * kp;
        d += Math.abs(v);
      }
      if (d < 0.004 * this.pixCur.length) { this.pixCur.set(this.pixGoal); this.pixMoving = false; }
      px = true;
    }
    const k = 1 - Math.exp(-dt * (this.goal > this.level ? 7 : 5));
    const dl = this.goal - this.level;
    const dh = this.hoverGoal - this.hover;
    const dc = Math.abs(this.color.r - this.goalColor.r) + Math.abs(this.color.g - this.goalColor.g)
      + Math.abs(this.color.b - this.goalColor.b);
    const moving = Math.abs(dl) > 0.002 || Math.abs(dh) > 0.004 || dc > 0.004 || this.pulse > 0.004;
    if (!moving) {
      if (this.level !== this.goal || this.hover !== this.hoverGoal || this.pulse !== 0) {
        this.level = this.goal; this.hover = this.hoverGoal; this.pulse = 0;
        this.color.copy(this.goalColor);
        this.write();
        return true;
      }
      if (px) this.write();
      return px;
    }
    this.level += dl * k;
    this.hover += dh * (1 - Math.exp(-dt * 14));
    this.pulse *= Math.exp(-dt * 7);
    this.color.lerp(this.goalColor, 1 - Math.exp(-dt * 6));
    this.write();
    return true;
  }

  write() {
    const out = this.lightOn ? Math.pow(this.level, 1.5) : 0;
    for (const l of this.lights) {
      l.intensity = l.userData.max * out;
      l.color.copy(this.color);
    }
    // Lamp bodies stay faintly readable when off and hot enough to bloom when on.
    const e = this.level > 0.001 && this.lightOn ? (0.8 + 1.7 * Math.pow(this.level, 0.7)) * this.glowScale : 0;
    for (const m of this.glow) {
      m.emissive.copy(this.color);
      m.emissiveIntensity = e + this.hover * 0.5;
      if (this.level < 0.001) m.emissive.copy(tmp.set('#5b6b93'));
      m.color.copy(tmp.set('#8d8f96')).lerp(this.color, this.lightOn ? Math.min(1, this.level * 2) : 0);
    }
    if (this.pixels) this.writePixels(out, e);
    const s = 1 + this.hover * 0.14 + Math.sin(this.pulse * Math.PI) * 0.22;
    this.model.scale.setScalar(s);
  }

  // house3d: live LED colours -> the LED dots, each point light (its nearest LEDs' mean, dimmed with them)
  // and the strip body (the overall mean). Without live colours the dots hide and write() above stands.
  writePixels(out, e) {
    const live = this.pixLive && this.lightOn && this.level > 0.001;
    this.pixels.visible = live;
    if (!live) return;
    const c = this.pixCur;
    const s = 1.8 * Math.pow(this.level, 0.7); // over 1: the dots bloom
    for (let i = 0; i < this.pixels.count; i++) this.pixels.setColorAt(i, tmp.setRGB(c[3 * i] * s, c[3 * i + 1] * s, c[3 * i + 2] * s));
    this.pixels.instanceColor.needsUpdate = true;
    let ar = 0, ag = 0, ab = 0;
    this.lights.forEach((l, j) => {
      const idx = this.pixGroups[j];
      let r = 0, g = 0, b = 0;
      for (const i of idx) { r += c[3 * i]; g += c[3 * i + 1]; b += c[3 * i + 2]; }
      ar += r; ag += g; ab += b;
      const mx = Math.max(r, g, b);
      if (!idx.length || mx <= 0) { l.intensity = 0; return; }
      l.color.setRGB(r / mx, g / mx, b / mx);
      l.intensity = l.userData.max * out * Math.min(1, mx / idx.length);
    });
    const amx = Math.max(ar, ag, ab);
    for (const m of this.glow) {
      if (amx > 0) m.emissive.setRGB(ar / amx, ag / amx, ab / amx); else m.emissive.setRGB(0, 0, 0);
      m.emissiveIntensity = e * Math.min(1, amx / this.pixels.count) + this.hover * 0.5;
      m.color.copy(m.emissive);
    }
  }
}
