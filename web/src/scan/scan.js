// house3d: "Scan a room" — take or pick photos of a room on the phone (or any browser inside
// Home Assistant), upload them to HA's media folder and queue a scan job. A worker on the PC
// with the GPU (tools/pipeline/worker.py) turns them into a proposed plan update, which shows
// up here and in the editor for review.
import './scan.css';
import { h } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { loadRawConfig } from '../config.js';
import { getHass } from '../ha.js';

const JOBS = 'house3d-scans';            // hidden storage dashboard holding the job list
const MEDIA_DIR = 'house3d/scans';       // under HA's local media (/media)
const MAX_SIDE = 2400;                   // photos are shrunk to this before upload

const TIPS = [
  'Use the normal 1× lens, landscape, lights on.',
  'Stand in each corner and shoot toward the opposite corner.',
  'Walk along each wall, a photo every metre, each overlapping the last by half.',
  'One close photo of every lamp, switch, outlet and device.',
  '15–25 photos is plenty.',
];

async function readJobs(hass) {
  try {
    const cfg = await hass.callWS({ type: 'lovelace/config', url_path: JOBS });
    return { cfg, jobs: Array.isArray(cfg.jobs) ? cfg.jobs : [] };
  } catch {
    return { cfg: { views: [] }, jobs: [] };
  }
}

async function writeJobs(hass, update) {
  const { cfg, jobs } = await readJobs(hass);   // read-modify-write: the worker writes here too
  const next = update(jobs);
  await hass.callWS({ type: 'lovelace/config/save', url_path: JOBS, config: { ...cfg, views: [], jobs: next } });
  return next;
}

// A photo as a JPEG no bigger than MAX_SIDE (keeps uploads quick). HEIC that the browser cannot
// decode is sent as it is; the worker converts it.
async function shrink(file) {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const k = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k);
    c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.9));
    return { blob, name: file.name.replace(/\.[^.]+$/, '') + '.jpg' };
  } catch {
    return { blob: file, name: file.name };
  }
}

export async function bootScan(root) {
  const hass = getHass();
  const raw = await loadRawConfig().catch(() => null);
  const rooms = (raw?.rooms || []).filter((r) => !r.partOf && !r.hidden);
  const photos = []; // { file, url }
  let busy = false;

  const back = () => {
    const u = new URL(location.href);
    u.searchParams.delete('mode');
    location.href = u.toString();
  };

  const roomSel = h('select', rooms.map((r) => h('option', { value: r.id }, r.name || r.id)));
  const pre = new URLSearchParams(location.search).get('room');
  if (pre && rooms.some((r) => r.id === pre)) roomSel.value = pre;

  const camera = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
  const gallery = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true });
  const grid = h('div.scan-grid');
  const count = h('span.scan-count');
  const status = h('div.scan-status');
  const go = h('button.btn.primary.wide', { onclick: upload }, icon('check', 15, 2.4), 'Upload & build plan');
  const jobsBox = h('div.scan-jobs');

  function add(files) {
    for (const file of files) photos.push({ file, url: URL.createObjectURL(file) });
    render();
  }
  camera.addEventListener('change', () => { add(camera.files); camera.value = ''; });
  gallery.addEventListener('change', () => { add(gallery.files); gallery.value = ''; });

  function render() {
    grid.replaceChildren(...photos.map((p, i) => h('div.scan-thumb',
      h('img', { src: p.url, alt: '' }),
      h('button.scan-del', { 'aria-label': 'Remove', onclick: () => { URL.revokeObjectURL(p.url); photos.splice(i, 1); render(); } }, icon('close', 12, 2.6)))));
    count.textContent = photos.length ? `${photos.length} photo${photos.length === 1 ? '' : 's'}` : 'No photos yet';
    go.disabled = busy || photos.length < 4 || !hass;
  }

  async function upload() {
    if (busy || !hass) return;
    if (!hass.user?.is_admin) { status.textContent = 'Only a Home Assistant admin can upload scans.'; return; }
    busy = true; render();
    const id = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const files = [];
    try {
      for (let i = 0; i < photos.length; i++) {
        status.textContent = `Uploading ${i + 1} of ${photos.length}…`;
        const { blob, name } = await shrink(photos[i].file);
        const fname = `${id}__${roomSel.value}__${String(i + 1).padStart(2, '0')}__${name}`.replace(/[^\w.\-]+/g, '_');
        const form = new FormData();
        form.append('media_content_id', `media-source://media_source/local/${MEDIA_DIR}`);
        form.append('file', new File([blob], fname, { type: blob.type || 'image/jpeg' }));
        const r = await hass.fetchWithAuth('/api/media_source/local_source/upload', { method: 'POST', body: form });
        if (!r.ok) throw new Error(`upload failed (HTTP ${r.status}): ${(await r.text()).slice(0, 120)}`);
        files.push(fname);
      }
      status.textContent = 'Queuing the scan…';
      await writeJobs(hass, (jobs) => [...jobs.slice(-19), {
        id, room: roomSel.value, files, status: 'queued', created: new Date().toISOString(), by: hass.user?.name || null,
      }]);
      for (const p of photos) URL.revokeObjectURL(p.url);
      photos.length = 0;
      status.textContent = 'Queued. The PC worker picks it up and builds a proposal; it appears below.';
      refreshJobs();
    } catch (e) {
      status.replaceChildren(icon('warn', 14, 2.2), ` ${e.message || e}`);
    }
    busy = false; render();
  }

  async function refreshJobs() {
    if (!hass) return;
    const { jobs } = await readJobs(hass);
    const name = (id) => rooms.find((r) => r.id === id)?.name || id;
    jobsBox.replaceChildren(...[...jobs].reverse().slice(0, 6).map((j) => h('div.scan-job',
      h('div', h('b', name(j.room)), h('span', ` · ${j.files?.length || 0} photos · ${new Date(j.created).toLocaleString()}`)),
      h(`span.pill${j.status === 'done' ? '.on' : ''}`, j.status + (j.error ? `: ${j.error}` : '')),
      j.status === 'done' ? h('button.btn', { onclick: () => {
        const u = new URL(location.href);
        u.searchParams.set('mode', 'editor');
        u.searchParams.set('proposal', j.id);
        location.href = u.toString();
      } }, 'Review in editor') : null)));
  }

  root.replaceChildren(h('div.scan',
    h('header.scan-bar',
      h('button.btn', { onclick: back }, icon('arrowLeft', 15, 2.2), 'Dashboard'),
      h('h1', icon('camera', 18), 'Scan a room')),
    hass ? null : h('p.note.bad', 'Open this page from the House 3D dashboard in Home Assistant to upload.'),
    h('section.block',
      h('label.field', h('span', 'Room'), roomSel),
      h('div.fields',
        h('button.btn', { onclick: () => camera.click() }, icon('camera', 15), 'Take a photo'),
        h('button.btn', { onclick: () => gallery.click() }, icon('folder', 15), 'Add from gallery')),
      camera, gallery, count, grid, go, status),
    h('section.block', h('h3', 'How to shoot'), h('ul.scan-tips', TIPS.map((t) => h('li', t)))),
    h('section.block', h('h3', 'Recent scans'), jobsBox,
      h('button.btn.link', { onclick: refreshJobs }, icon('rotate', 13), 'Refresh'))));
  render();
  refreshJobs();
  setInterval(refreshJobs, 15000);
}
