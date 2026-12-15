// house3d: live per-LED colours for LED strips (full quality only). A strip light in the plan with
// "leds" (its layout) and "live" (a Home Assistant service that answers with WLED's live view, e.g.
// shell_command.tv_strip_live printing {"leds": "RRGGBB..."}) is asked every few seconds while the
// page shows and the strip is on; the 3D strip then shows those colours, eased. No answer for 20 s:
// back to its one colour. Nothing is stored in Home Assistant (a service response, not an entity).
import { getHass } from './ha.js';
import { QUALITY } from './three/quality.js';

export function watchLivePixels(config, world, store, { interval = 3000, stale = 20000 } = {}) {
  if (QUALITY.low) return;
  const strips = config.lights.filter((l) => l.type === 'strip' && l.leds && l.live && l.live.includes('.'));
  if (!strips.length) return;
  const seen = new Map(); // id -> time of the last good reading
  const drop = (id) => { if (seen.delete(id)) world.setPixels(id, null); };
  const ask = async (l) => {
    const hass = getHass();
    if (!hass?.connection) return;
    const [domain, service] = l.live.split('.');
    const r = await hass.connection.sendMessagePromise({ type: 'call_service', domain, service, service_data: {}, return_response: true });
    const out = JSON.parse(r?.response?.stdout || 'null');
    if (typeof out?.leds === 'string' && out.leds.length >= 6) {
      world.setPixels(l.id, out.leds);
      seen.set(l.id, Date.now());
    }
  };
  const tick = async () => {
    for (const l of strips) {
      if (document.hidden || !store.state.lights[l.id]?.on) { drop(l.id); continue; }
      try { await ask(l); } catch { /* HA busy or the strip unreachable: try again next time */ }
      if (Date.now() - (seen.get(l.id) ?? Infinity) > stale) drop(l.id);
    }
    setTimeout(tick, interval);
  };
  tick();
}
