import { THREE, MeshoptSimplifier, mergeVertices, zipSync } from '../vendor/lib.js';
import { Viewer } from './viewer.js';
import { analyse, remeshQuads, smooth, weld, bounds } from './geometry.js';
import { segmentByShape, segmentByColour, faceCentres } from './segment.js';
import { unwrap, boxUV } from './uv.js';
import { maskFromImage, signedDistance, solidFromMask, reliefFromImage, visualHull, projectViews, blendViews, topIsSideways, trimTop, maskBox } from './shapes.js';
import { makeModel, makePart, newMaterial, parts, flatten, colourSampler, faceColours, splitByLabel, capPart, toSRGB, compactPart as compact } from './model.js';
import { importFile, parseGLB, toGLB, exportModel, EXPORTS, IMPORTS, ext } from './io.js';
import { guessJoints, bind } from './rig.js';
import { ENGINES, MULTI, TEXT_SPACE, imageTo3D, viewsTo3D, textToImage } from './ai.js';
import * as store from './store.js';

const $ = id => document.getElementById(id);
// h('div.cls', {props}, ...children)
function h(tag, props = {}, ...kids) {
  const [t, ...cls] = tag.split('.'), e = document.createElement(t); if (cls.length) e.className = cls.join(' ');
  for (const [k, v] of Object.entries(props)) if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (k in e) e[k] = v; else e.setAttribute(k, v);
  e.append(...kids.flat().filter(k => k != null && k !== false)); return e;
}
const svg = d => { const s = h('span'); s.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`; return s.firstChild; };

const view = new Viewer($('view'));
const S = { tool: 'create', root: null, asset: null, undo: [], redo: [], sel: null, draft: null, joints: null };
const opt = JSON.parse(localStorage.getItem('m3dc-options') || '{}');
const remember = () => { try { localStorage.setItem('m3dc-options', JSON.stringify(opt)); } catch { /* private mode */ } };
const pref = (k, d) => opt[k] ?? d;

/* ---------- feedback ---------- */
let toastTimer, aborter;
function toast(msg, bad = false) { const t = $('toast'); t.textContent = msg; t.classList.toggle('bad', bad); t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, bad ? 9000 : 4000); }
const say = m => { $('busyText').textContent = m; };
const paint = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
let working = false;
async function busy(msg, f, cancellable = false) {
  if (working) return;
  working = true; say(msg); $('busy').hidden = false; $('toast').hidden = true; aborter = new AbortController(); $('cancel').hidden = !cancellable;
  document.querySelectorAll('.panel button, .panel input, .panel select').forEach(b => { b.inert = true; });
  // Preview shading swaps materials on the model, so put the real ones back first.
  view.clearLook();
  try { await paint(); return await f(aborter.signal); }
  catch (e) { if (e.name !== 'AbortError') { console.error(e); toast(e.message || String(e), true); } else toast('Cancelled.'); }
  finally { working = false; if (S.joints) { S.joints = null; view.show(S.root, { refit: false }); render(); } if (!view.mixer || view.mode !== 'wire') view.look(view.mode); $('busy').hidden = true; document.querySelectorAll('.panel [inert]').forEach(b => { b.inert = false; }); }
}
$('cancel').onclick = () => aborter?.abort();

/* ---------- model state, history, library ---------- */
const mm = () => S.asset?.mmPerUnit || 1;
function setRoot(root, refit = true) { S.root = root; S.draft = null; S.joints = null; S.sel = null; S.report = null; $('stage').classList.remove('paint'); view.show(root, { refit }); $('empty').hidden = !!root; stats(); render(); chrome(); }
function chrome() { $('undo').disabled = !S.undo.length; $('redo').disabled = !S.redo.length; $('nameBtn').hidden = !S.asset; $('nameBtn').textContent = S.asset?.name || ''; }
function stats() {
  const el = $('stats'); el.hidden = !S.root; if (!S.root) return;
  let tris = 0, quads = 0; const list = own(() => parts(S.root)); for (const p of list) { tris += p.idx.length / 3; if (p.quads) quads += p.idx.length / 6; }
  const k = mm(), b = new THREE.Box3(); list.forEach(p => { const x = bounds(p.pos); b.expandByPoint(new THREE.Vector3(...x.min)); b.expandByPoint(new THREE.Vector3(...x.max)); });
  const s = b.isEmpty() ? new THREE.Vector3() : b.getSize(new THREE.Vector3()).multiplyScalar(k), f = x => x >= 100 ? x.toFixed(0) : x.toFixed(1);
  el.replaceChildren(...[[quads && quads * 2 === tris ? 'Quads' : 'Triangles', (quads && quads * 2 === tris ? quads : tris).toLocaleString()], ['Parts', list.length], ['Size', `${f(s.x)} × ${f(s.y)} × ${f(s.z)} mm`]].map(([a, c]) => h('div', {}, h('dt', {}, a), h('dd', {}, String(c)))));
}
// Geometry work happens in the model's own space, so read parts with the holder reset.
function own(f) {
  const { scale, position, rotation } = view.holder, s = scale.clone(), p = position.clone(), r = rotation.y;
  scale.setScalar(1); position.set(0, 0, 0); rotation.y = 0; view.holder.updateMatrixWorld(true);
  try { return f(); } finally { scale.copy(s); position.copy(p); rotation.y = r; view.holder.updateMatrixWorld(true); }
}
const myParts = () => own(() => parts(S.root, { hidden: true }));
async function save(label) {
  const { asset, root } = S; if (!asset) return;
  try {
    view.look(view.mode); const mode = view.mode, thumb = (view.look('full'), view.thumb()); view.look(mode);
    view.clearLook(); const pending = toGLB(root); view.look(mode); const blob = await pending;
    Object.assign(asset, { thumb, updated: Date.now() });
    const id = crypto.randomUUID(); asset.version = id;
    await store.addVersion({ ...asset }, { id, asset: asset.id, time: Date.now(), label, thumb, blob: new Blob([blob]), mmPerUnit: asset.mmPerUnit });
    if (S.tool === 'library') render();
  } catch (e) { console.error(e); toast('This step could not be saved to your library: ' + e.message, true); }
}
async function commit(root, label, note) { S.undo.push({ root: S.root, mm: mm() }); if (S.undo.length > 20) S.undo.shift(); S.redo = []; setRoot(root); if (note) toast(note); await save(label); }
async function begin(root, name, mmPerUnit, label) {
  S.asset = { id: crypto.randomUUID(), name, created: Date.now(), updated: Date.now(), mmPerUnit }; S.undo = []; S.redo = []; setRoot(root); await save(label);
}
function step(from, to) { const x = from.pop(); if (!x) return; to.push({ root: S.root, mm: mm() }); S.asset.mmPerUnit = x.mm; setRoot(x.root); save(from === S.undo ? 'Undo' : 'Redo'); }
$('undo').onclick = () => step(S.undo, S.redo); $('redo').onclick = () => step(S.redo, S.undo);
$('nameBtn').onclick = () => { const n = prompt('Model name', S.asset.name)?.trim(); if (n) { S.asset.name = n; store.putAsset({ ...S.asset }); chrome(); if (S.tool === 'library') render(); } };

const isImage = f => /^image\//.test(f.type) || /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name);
async function openFiles(fileList) {
  const files = [...fileList]; if (!files.length) return;
  const models = files.filter(f => IMPORTS.includes(ext(f.name)));
  if (models.length > 1) { S.tool = 'export'; S.batch = files; render(); toast(`${models.length} models ready to convert. Pick a format, then Convert all.`); return; }
  if (models.length) return busy(`Opening ${models[0].name}…`, async () => { const r = await importFile(models[0], files); await begin(r.root, models[0].name.replace(/\.\w+$/, ''), r.mmPerUnit, 'Imported'); });
  const img = files.find(isImage);
  if (img) { S.tool = 'create'; if (pref('source', 'image') === 'text') opt.source = 'image'; if (pref('source', 'image') === 'views') { const k = SLOTS.find(s => !S.views?.[s]) || 'front'; (S.views ??= {})[k] = img; } else S.image = img; render(); return; }
  toast(`That file type is not supported. Use an image, or ${IMPORTS.map(i => i.toUpperCase()).join(', ')}.`, true);
}
for (const id of ['open', 'open2']) { $(id).accept = [...IMPORTS.map(i => '.' + i), '.mtl', '.bin', 'image/*'].join(','); $(id).onchange = e => { openFiles(e.target.files); e.target.value = ''; }; }
addEventListener('dragover', e => { e.preventDefault(); if (!e.target.closest?.('.drop')) $('stage').classList.add('over'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) $('stage').classList.remove('over'); });
addEventListener('drop', e => { e.preventDefault(); $('stage').classList.remove('over'); if (!e.defaultHandled) openFiles(e.dataTransfer.files); });
addEventListener('paste', e => { const f = [...(e.clipboardData?.files || [])]; if (f.length) openFiles(f); });
addEventListener('keydown', e => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !/INPUT|TEXTAREA/.test(e.target.tagName)) { e.preventDefault(); $(e.shiftKey ? 'redo' : 'undo').click(); } });

/* ---------- small controls ---------- */
const title = (t, d) => [h('h2', {}, t), d && h('p.hint', {}, d)];
function slider(label, key, d, min, max, stepv, fmt = x => x, onchange) {
  const o = h('output', {}, fmt(pref(key, d)));
  return h('label.field', {}, h('span', {}, label, o), h('input', { type: 'range', min, max, step: stepv, value: pref(key, d), oninput: e => { opt[key] = +e.target.value; o.textContent = fmt(opt[key]); remember(); onchange?.(opt[key]); } }));
}
const seg = (key, d, items, onchange) => h('div.seg', { role: 'group' }, items.map(([v, l]) => h('button', { type: 'button', 'aria-pressed': String(pref(key, d) === v), onclick: () => { opt[key] = v; remember(); onchange ? onchange(v) : render(); } }, l)));
const check = (label, key, d, onchange) => h('label.check', {}, h('input', { type: 'checkbox', checked: pref(key, d), onchange: e => { opt[key] = e.target.checked; remember(); onchange?.(); } }), label);
const select = (key, d, items, onchange) => h('select', { onchange: e => { opt[key] = e.target.value; remember(); onchange?.(); } }, items.map(([v, l]) => h('option', { value: v, selected: pref(key, d) === v }, l)));
const go = (label, f, cls = 'primary', extra = {}) => h(`button.btn.wide${cls ? '.' + cls : ''}`, { type: 'button', onclick: f, ...extra }, label);
const need = () => h('p.hint', {}, 'Open a file or create a model first.');
function dropBox(file, label, set, cls = '') {
  const input = h('input', { type: 'file', accept: 'image/*', hidden: true, onchange: e => e.target.files[0] && set(e.target.files[0]) });
  const el = h('label.drop' + cls, { ondragover: () => el.classList.add('over'), ondragleave: () => el.classList.remove('over'), ondrop: e => { const f = [...e.dataTransfer.files].find(isImage); if (f) { e.preventDefault(); e.stopPropagation(); $('stage').classList.remove('over'); set(f); } } }, input, h('span', {}, label));
  if (file) { file.url ??= URL.createObjectURL(file); el.classList.add('has'); el.style.backgroundImage = `url(${file.url})`; }
  return el;
}

/* ---------- create ---------- */
const SLOTS = ['front', 'back', 'left', 'right', 'top'];
async function readImage(file, max = 512) {
  const b = await createImageBitmap(file).catch(() => { throw new Error('That image could not be read.'); }), k = Math.min(1, max / Math.max(b.width, b.height)), c = document.createElement('canvas');
  c.width = Math.round(b.width * k); c.height = Math.round(b.height * k); const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(b, 0, 0, c.width, c.height);
  return { canvas: c, ...{ data: x.getImageData(0, 0, c.width, c.height).data }, width: c.width, height: c.height };
}
function atlas(views) {
  // One tile per view, cropped to the object. Colours bleed outward so edges stay clean.
  const names = Object.keys(views), T = 1024, c = document.createElement('canvas'); c.width = T * names.length; c.height = T; const x = c.getContext('2d'), tiles = {};
  names.forEach((n, i) => {
    const { img, mask, box } = views[n], cut = document.createElement('canvas'); cut.width = img.width; cut.height = img.height; const y = cut.getContext('2d'), d = new ImageData(new Uint8ClampedArray(img.data), img.width, img.height);
    // Trim the blended rim of pixels, which would streak along the sides.
    const sd = signedDistance(mask, img.width, img.height); for (let k = 0; k < mask.length; k++) if (sd[k] < 2) d.data[k * 4 + 3] = 0; y.putImageData(d, 0, 0);
    x.save(); x.beginPath(); x.rect(T * i, 0, T, T); x.clip();
    for (const r of [24, 16, 10, 6, 3, 1]) for (let a = 0; a < 8; a++) x.drawImage(cut, box.x0, box.y0, box.w, box.h, T * i + r * Math.cos(a * Math.PI / 4), r * Math.sin(a * Math.PI / 4), T, T);
    x.drawImage(cut, box.x0, box.y0, box.w, box.h, T * i, 0, T, T); x.restore(); tiles[n] = { x: i / names.length, y: 0, w: 1 / names.length, h: 1 };
  });
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.flipY = false; t.anisotropy = 8; return { tex: t, tiles };
}
const baseName = f => (f.name || 'Image').replace(/\.\w+$/, '').slice(0, 60);
async function localFromImage(file, mode) {
  const img = await readImage(file, mode === 'relief' ? 1024 : 512), tol = pref('tol', 40), res = { fast: 80, standard: 128, high: 190 }[pref('detail', 'standard')];
  if (mode === 'relief') {
    const r = reliefFromImage(img, { depth: pref('relief', 12) / 100, base: pref('base', 4) / 100, invert: pref('invert', false), res: res * 2, mask: pref('cutout', false) ? maskFromImage(img, tol) : null });
    const t = new THREE.CanvasTexture(img.canvas); t.colorSpace = THREE.SRGBColorSpace; t.flipY = false;
    return makeModel([makePart(r, newMaterial({ color: 0xffffff, map: pref('relTex', false) ? t : null, ...(pref('relTex', false) ? {} : { color: 0xc9ccd1 }) }), 'Relief', true)]);
  }
  const mask = maskFromImage(img, tol), r = solidFromMask(mask, img.width, img.height, { mode, depth: pref('depth', 50) / 100, res });
  const v = { front: { img, mask, box: r.box }, back: { img, mask, box: r.box } }, { tex, tiles } = atlas({ front: v.front });
  // The back reuses the front picture; the back view already mirrors it.
  const p = projectViews(mode === 'inflate' ? smooth(r.pos, r.idx, 4) : r.pos, r.idx, r.size, { front: tiles.front, back: { x: 1, y: 0, w: -1, h: 1 } });
  return makeModel([makePart(p, newMaterial({ color: 0xffffff, map: tex }), 'Model', true)]);
}
// dir 1 turns clockwise, -1 counterclockwise.
async function quarterTurn(file, dir = 1) {
  const { canvas: a } = await readImage(file, 2048), c = document.createElement('canvas'); c.width = a.height; c.height = a.width;
  const x = c.getContext('2d'); x.translate(c.width / 2, c.height / 2); x.rotate(dir * Math.PI / 2); x.drawImage(a, -a.width / 2, -a.height / 2);
  return new File([await new Promise(r => c.toBlob(r, 'image/png'))], file.name || 'view.png', { type: 'image/png' });
}
async function localFromViews() {
  const V = {}, res = { fast: 80, standard: 128, high: 180 }[pref('detail', 'standard')];
  for (const s of SLOTS) if (S.views?.[s]) { const img = await readImage(S.views[s]); V[s] = { img, mask: maskFromImage(img, pref('tol', 40)), w: img.width, h: img.height }; }
  if (V.top) {
    const box = v => maskBox(v.mask, v.w, v.h), front = V.front || V.back, side = V.left || V.right, b = [front, side, V.top].map(v => v && box(v));
    if (b.every(Boolean) && topIsSideways(...b)) {
      S.views.top = await quarterTurn(S.views.top, -1); const img = await readImage(S.views.top); V.top = { img, mask: maskFromImage(img, pref('tol', 40)), w: img.width, h: img.height };
      S.note = 'The top picture was sideways, so it was turned. If the front and back look swapped, tap its rotate button twice and create again.';
    }
  }
  if (V.top) V.top.mask = trimTop(V);
  const r = visualHull(V, res); for (const s in V) V[s].box = r.boxes[s];
  const { tex, tiles } = atlas(V), sm = smooth(r.pos, r.idx, 2), mesh = projectViews(sm, r.idx, r.size, tiles);
  say('Blending the pictures…'); await paint();
  const c = tex.image, x = c.getContext('2d'), sheet = x.getImageData(0, 0, c.width, c.height); sheet.data.set(blendViews(mesh, r.size, tiles, sheet)); x.putImageData(sheet, 0, 0);
  return makeModel([makePart(mesh, newMaterial({ color: 0xffffff, map: tex }), 'Model', true)]);
}
async function create() {
  const src = pref('source', 'image'), engine = pref('engine', 'inflate'), local = ['inflate', 'extrude', 'relief'].includes(engine), token = sessionStorage.getItem('m3dc-hf') || '';
  const size = pref('newSize', 100), detail = pref('detail', 'standard'), faces = pref('smart', false) ? 100000 : 300000;
  if (src === 'image' && !S.image) return toast('Add an image first.', true);
  if (src === 'text' && !S.prompt?.trim()) return toast('Describe the object first.', true);
  if (src === 'views' && Object.keys(S.views || {}).length < 2) return toast('Add at least two views: a front or back, plus a side or top.', true);
  await busy('Building the model…', async signal => {
    let root, name = src === 'text' ? S.prompt.trim().slice(0, 60) : baseName(S.image || S.views?.front || { name: 'Model' });
    const ai = { engine: ENGINES[engine] ? engine : 'trellis2', token, detail, faces, texture: pref('aiTex', true), say, signal };
    if (src === 'views') { name = 'Multi-view model'; root = pref('viewEngine', 'local') === 'local' ? await localFromViews() : await parseGLB(await (await viewsTo3D(S.views, ai)).arrayBuffer()); }
    else if (src === 'text') {
      say('Drawing a reference image…'); const pic = await textToImage(`${S.prompt.trim()}, single object, full view, centred, plain white background`, ai);
      S.image = new File([pic], name + '.png', { type: pic.type }); say('Turning it into 3D…'); root = await parseGLB(await (await imageTo3D(S.image, ai)).arrayBuffer());
    } else root = local ? await localFromImage(S.image, engine) : await parseGLB(await (await imageTo3D(S.image, ai)).arrayBuffer());
    if (pref('smart', false)) { say('Rebuilding as a clean quad mesh…'); await paint(); root = quadRemesh(parts(root), pref('smartQ', 5000)); }
    const long = Math.max(...new THREE.Box3().setFromObject(root).getSize(new THREE.Vector3()).toArray());
    await begin(root, name, size / long, 'Created'); if (S.note) { toast(S.note); clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 10000); S.note = null; }
  }, !local || src === 'text');
}
function createPanel() {
  const src = pref('source', 'image'), engine = pref('engine', 'inflate'), local = src === 'image' && ['inflate', 'extrude', 'relief'].includes(engine), ve = pref('viewEngine', 'local');
  const usesAI = src === 'text' || (src === 'image' && !local) || (src === 'views' && ve === 'ai');
  const out = [...title('Create', 'Turn an image, several views or a description into a 3D model.'), seg('source', 'image', [['image', 'Image'], ['views', 'Multi-view'], ['text', 'Text']])];
  if (src === 'image') out.push(dropBox(S.image, S.image ? 'Replace' : 'Drop, paste or choose an image', f => { S.image = f; render(); }),
    h('label.field', {}, h('span', {}, 'Method'), select('engine', 'inflate', [['inflate', 'Inflate: rounded, on this device'], ['extrude', 'Extrude: flat cut-out, on this device'], ['relief', 'Relief: raised picture, on this device'], ...Object.entries(ENGINES).map(([k, e]) => [k, 'AI: ' + e.label])], render)));
  if (src === 'views') out.push(h('div.slots', {}, SLOTS.map(s => h('div.slot', {}, dropBox(S.views?.[s], s[0].toUpperCase() + s.slice(1), f => { (S.views ??= {})[s] = f; render(); }), S.views?.[s] && iconBtn(`Rotate the ${s} picture`, TURN, async () => { try { S.views[s] = await quarterTurn(S.views[s]); render(); } catch (e) { toast(e.message, true); } })))),
    h('p.hint', {}, 'In the top picture, the front points down. Left means the object’s own left side. Same pose, plain background and level camera work best.'),
    h('label.field', {}, h('span', {}, 'Method'), select('viewEngine', 'local', [['local', 'Carve from outlines, on this device'], ['ai', 'AI: Hunyuan3D multi-view']], render)));
  if (src === 'text') out.push(h('label.field', {}, h('span', {}, 'Description'), h('textarea', { value: S.prompt || '', placeholder: 'A round clay teapot with a bamboo handle', oninput: e => { S.prompt = e.target.value; } })),
    h('label.field', {}, h('span', {}, 'AI engine'), select('engine', 'trellis2', Object.entries(ENGINES).map(([k, e]) => [k, e.label]), render)));
  if (local && engine !== 'relief') out.push(slider(engine === 'inflate' ? 'Depth' : 'Thickness', 'depth', 50, 5, 100, 1, x => x + '%'));
  if (local && engine === 'relief') out.push(slider('Relief height', 'relief', 12, 1, 40, 1, x => x + '%'), slider('Base thickness', 'base', 4, 1, 20, 1, x => x + '%'), check('Dark areas stand out', 'invert', false), check('Flatten the background', 'cutout', false), check('Keep the picture as colour', 'relTex', false));
  if ((local && engine !== 'relief') || (src === 'views' && ve === 'local')) out.push(slider('Background tolerance', 'tol', 40, 5, 120, 1));
  out.push(h('div.field', {}, h('span', {}, 'Detail'), seg('detail', 'standard', [['fast', 'Fast'], ['standard', 'Standard'], ['high', 'High']])));
  if (usesAI && (src === 'views' || engine === 'hunyuan')) out.push(check('Generate textures (slower)', 'aiTex', true));
  out.push(check('Smart mesh: rebuild as clean quads', 'smart', false, render)); if (pref('smart', false)) out.push(slider('Quads', 'smartQ', 5000, 500, 25000, 100, x => x.toLocaleString()));
  out.push(slider('Longest side', 'newSize', 100, 10, 500, 5, x => x + ' mm'), go('Create model', create));
  if (usesAI) {
    const who = src === 'views' ? MULTI : ENGINES[ENGINES[engine] ? engine : 'trellis2'];
    out.push(h('p.hint', {}, `${src === 'text' ? `Your description is sent to the public Hugging Face Space ${TEXT_SPACE}, then the picture it draws goes to` : 'Your image is sent to the public Hugging Face Space'} ${who.space} (${who.by}). It is free but can queue for a few minutes.`),
      h('details', { open: !!sessionStorage.getItem('m3dc-hf') }, h('summary', {}, 'AI access'), h('label.field', {}, h('span', {}, 'Hugging Face token (optional)'), h('input', { type: 'password', autocomplete: 'off', value: sessionStorage.getItem('m3dc-hf') || '', placeholder: 'hf_…', onchange: e => sessionStorage.setItem('m3dc-hf', e.target.value.trim()) })), h('p.hint', {}, 'Raises your free quota. Use a read-only token. It is kept until you close this tab and sent only to Hugging Face.')));
  }
  return out;
}

/* ---------- parts ---------- */
const COL = i => new THREE.Color().setHSL((i * 0.381966 + 0.04) % 1, 0.62, 0.55 + (i % 3) * 0.07);
function startDraft(kind) {
  return busy('Finding parts…', async () => {
    const list = myParts(), flat = flatten(list);
    if (flat.idx.length / 3 > 600000) throw new Error('This model is too dense to split here. Reduce it in Retopo first.');
    const { label, count } = kind === 'colour' ? segmentByColour(flat.pos, flat.idx, faceColours(list, flat), pref('colours', 4)) : segmentByShape(flat.pos, flat.idx, { simple: 5, balanced: 10, detailed: 20 }[pref('level', 'balanced')]);
    if (flat.quads) for (let f = 0; f < label.length; f += 2) label[f + 1] = label[f];
    S.draft = { list, flat, label, names: Array.from({ length: count }, (_, i) => `Part ${i + 1}`), sel: new Set(), kind, centre: faceCentres(flat.pos, flat.idx) };
    showDraft(); render(); toast(`Found ${count} part${count === 1 ? '' : 's'}. Adjust them, then save.`);
  });
}
function showDraft() {
  const d = S.draft, F = d.label.length, pos = new Float32Array(F * 9), col = new Float32Array(F * 9);
  for (let i = 0; i < F * 3; i++) for (let a = 0; a < 3; a++) pos[i * 3 + a] = d.flat.pos[d.flat.idx[i] * 3 + a];
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.BufferAttribute(col, 3)); g.computeVertexNormals();
  d.mesh = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .75, side: THREE.DoubleSide })); d.root = makeModel([d.mesh]); tint(); view.show(d.root, { refit: false });
}
function tint() {
  const d = S.draft, a = d.mesh.geometry.attributes.color, c = d.names.map((_, i) => { const x = COL(i); return d.sel.size && !d.sel.has(i) ? x.lerp(new THREE.Color(.55, .57, .6), .75) : x; });
  d.label.forEach((l, f) => { for (let v = 0; v < 3; v++) a.setXYZ(f * 3 + v, c[l].r, c[l].g, c[l].b); }); a.needsUpdate = true;
}
function toggleSel(l) { const s = S.draft.sel; s.has(l) ? s.delete(l) : s.add(l); tint(); render(); }
function mergeSel() { const d = S.draft, [to, ...from] = [...d.sel].sort((a, b) => a - b), f = new Set(from); d.label.forEach((l, i) => { if (f.has(l)) d.label[i] = to; }); d.sel = new Set([to]); tint(); render(); }
const saveDraft = () => busy('Saving parts…', async () => {
  const d = S.draft, cap = pref('cap', true); let made = splitByLabel(d.list, d.flat, d.label, d.names), holes = 0;
  if (cap) made = parts(makeModel(made)).map(p => { const r = capPart(p); holes += r.holes; return makePart(r, p.material, p.name, r.quads); });
  await commit(makeModel(made), 'Split into parts', holes ? `Saved ${made.length} parts and closed ${holes} cut surface${holes === 1 ? '' : 's'}.` : `Saved ${made.length} parts.`);
});
const TURN = '<path d="M20 11a8 8 0 1 0-2.300 6.300M20 4v7h-7"/>', EYE = '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>', BIN = '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>', PEN = '<path d="m4 20 1-5L16 4l4 4L9 19z"/>';
const iconBtn = (label, d, f) => h('button.icon', { type: 'button', title: label, 'aria-label': label, onclick: e => { e.stopPropagation(); f(); } }, svg(d));
function partList() {
  return h('ul.list', {}, S.root.children.map(p => h('li' + (S.sel === p ? '.on' : ''), { onclick: () => pick(p) }, h('span.t' + (p.visible ? '' : '.off'), {}, p.name),
    iconBtn(p.visible ? 'Hide' : 'Show', EYE, () => { p.visible = !p.visible; view.look(view.mode); stats(); render(); }),
    iconBtn('Rename', PEN, () => { const n = prompt('Part name', p.name)?.trim(); if (n) { p.name = n; render(); save('Renamed a part'); } }),
    S.root.children.length > 1 && iconBtn('Delete', BIN, () => { view.clearLook(); commit(makeModel(S.root.children.filter(c => c !== p).map(c => c.clone())), 'Deleted a part', `${p.name} deleted. Undo brings it back.`); }))));
}
function pick(p) { S.sel = S.sel === p ? null : p; view.overlay.children.filter(c => c.userData.sel).forEach(c => c.removeFromParent()); if (S.sel) { const b = new THREE.BoxHelper(S.sel, 0xe0572b); b.userData.sel = true; b.matrixAutoUpdate = false; b.matrix.copy(view.holder.matrixWorld).invert(); view.overlay.add(b); } render(); }
function partsPanel() {
  if (!S.root) return [...title('Parts', 'Split a model into pieces you can edit, colour or print separately.'), need()];
  if (S.root.userData.rigged) return [...title('Parts'), riggedNote()];
  const d = S.draft;
  if (d) return [...title('Adjust parts', 'Click parts on the model or in the list to select them.'),
    h('ul.list', {}, d.names.map((n, i) => d.label.includes(i) && h('li' + (d.sel.has(i) ? '.on' : ''), { onclick: () => toggleSel(i) }, h('i.chip', { style: `background:#${COL(i).getHexString()}` }), h('span.t', {}, n), iconBtn('Rename', PEN, () => { const x = prompt('Part name', n)?.trim(); if (x) { d.names[i] = x; render(); } })))),
    h('div.row', {}, h('button.btn.grow', { disabled: d.sel.size < 2, onclick: mergeSel }, 'Merge selected'), h('button.btn.grow', { onclick: () => { d.names.push(`Part ${d.names.length + 1}`); d.label[0] = d.label[0]; d.brush = d.names.length - 1; d.sel = new Set([d.brush]); $('stage').classList.add('paint'); tint(); render(); toast('Paint on the model to fill the new part.'); } }, 'New part')),
    h('label.check', {}, h('input', { type: 'checkbox', checked: d.brush !== undefined, onchange: e => { if (e.target.checked) { d.brush = [...d.sel][0] ?? 0; d.sel = new Set([d.brush]); } else delete d.brush; $('stage').classList.toggle('paint', e.target.checked); tint(); render(); } }), d.brush === undefined ? 'Paint boundaries' : `Painting into ${d.names[d.brush]}`),
    d.brush !== undefined && slider('Brush size', 'brush', 5, 1, 20, 1, x => x + '%'), check('Close the cut surfaces', 'cap', true), go('Save parts', saveDraft), go('Discard', () => { S.draft = null; $('stage').classList.remove('paint'); view.show(S.root, { refit: false }); render(); }, '')];
  return [...title('Parts', 'Split a model into pieces you can edit, colour or print separately.'), seg('splitBy', 'shape', [['shape', 'By shape'], ['colour', 'By colour']]),
    pref('splitBy', 'shape') === 'shape' ? h('div.field', {}, h('span', {}, 'How many parts'), seg('level', 'balanced', [['simple', 'Few'], ['balanced', 'Balanced'], ['detailed', 'Many']])) : slider('Colours', 'colours', 4, 2, 12, 1),
    go('Find parts', () => startDraft(pref('splitBy', 'shape'))), h('h3', {}, `Current parts (${S.root.children.length})`), partList(),
    S.root.children.length > 1 && slider('Spread apart', 'spread', 0, 0, 100, 1, x => x + '%', spread)];
}
function spread(x) {
  const all = own(() => new THREE.Box3().setFromObject(S.root)), c = all.getCenter(new THREE.Vector3());
  for (const p of S.root.children) { p.geometry.boundingBox || p.geometry.computeBoundingBox(); p.position.copy(p.geometry.boundingBox.getCenter(new THREE.Vector3()).sub(c)).multiplyScalar(x / 100); }
}
const unspread = () => { if (S.root && !S.root.userData.rigged) for (const p of S.root.children) p.position.set(0, 0, 0); opt.spread = 0; };
const riggedNote = () => h('p.hint', {}, 'This model has a skeleton. Undo the rig, or open an earlier version in Library, to change its shape.');

let painting = false, down;
$('view').addEventListener('pointerdown', e => {
  down = [e.clientX, e.clientY];
  if (S.joints) { const hit = view.cast(e, S.joints.balls); if (hit) { S.joints.drag = hit.object; view.controls.enabled = false; $('view').setPointerCapture(e.pointerId); } return; }
  if (S.draft?.brush !== undefined && view.cast(e, [S.draft.mesh])) { painting = true; view.controls.enabled = false; $('view').setPointerCapture(e.pointerId); brush(e); }
}, true);
$('view').addEventListener('pointermove', e => { if (painting) brush(e); if (S.joints?.drag) dragJoint(e); });
addEventListener('pointerup', e => {
  if (S.joints?.drag) { S.joints.drag = null; view.controls.enabled = true; return; }
  if (painting) { painting = false; view.controls.enabled = true; return; }
  if (e.target !== $('view') || !down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 5) return;
  if (S.draft) { const hit = view.cast(e, [S.draft.mesh]); if (hit) toggleSel(S.draft.label[hit.faceIndex]); else if (S.draft.sel.size) { S.draft.sel.clear(); tint(); render(); } }
  else if (S.root && !S.root.userData.rigged && (S.tool === 'parts' || S.tool === 'texture')) { const hit = view.cast(e, S.root.children.filter(c => c.visible)); if (hit && hit.object !== S.sel) pick(hit.object); else if (!hit && S.sel) pick(S.sel); }
});
function brush(e) {
  const d = S.draft, hit = view.cast(e, [d.mesh]); if (!hit) return;
  const p = d.root.worldToLocal(hit.point.clone()), r2 = (pref('brush', 5) / 100 / view.holder.scale.x) ** 2, n = d.mesh.geometry.attributes.normal, hn = hit.face.normal, a = d.mesh.geometry.attributes.color, c = COL(d.brush);
  for (let f = 0; f < d.label.length; f++) {
    if (f !== hit.faceIndex && ((d.centre[f * 3] - p.x) ** 2 + (d.centre[f * 3 + 1] - p.y) ** 2 + (d.centre[f * 3 + 2] - p.z) ** 2 > r2 || n.getX(f * 3) * hn.x + n.getY(f * 3) * hn.y + n.getZ(f * 3) * hn.z < 0)) continue;
    for (const g of d.flat.quads ? [f, f ^ 1] : [f]) { d.label[g] = d.brush; for (let v = 0; v < 3; v++) a.setXYZ(g * 3 + v, c.r, c.g, c.b); }
  }
  a.needsUpdate = true;
}

/* ---------- retopo ---------- */
function quadRemesh(list, target) {
  const flat = flatten(list), r = remeshQuads(flat.pos, flat.idx, target), get = colourSampler(list, flat), color = new Float32Array(r.pos.length), c = [0, 0, 0];
  for (let v = 0; v < r.face.length; v++) { if (r.face[v] < 0) color.set([.6, .6, .6], v * 3); else color.set(get(r.face[v], r.bary[v * 3], r.bary[v * 3 + 1], r.bary[v * 3 + 2], c), v * 3); }
  const plain = list.every(p => !p.color && !p.material.map) && new Set(list.map(p => p.material.color.getHex())).size === 1, m = list[0].material;
  return makeModel([makePart({ pos: r.pos, idx: r.idx, color: plain ? null : color }, newMaterial({ color: plain ? m.color.clone() : 0xffffff, vertexColors: !plain, roughness: m.roughness, metalness: m.map ? 0 : m.metalness }), 'Model', true)]);
}
const simplify = target => busy('Reducing triangles…', async () => {
  await MeshoptSimplifier.ready; const list = myParts(), total = list.reduce((s, p) => s + p.idx.length / 3, 0);
  const made = list.map(p => {
    const want = Math.max(4, Math.round(p.idx.length / 3 * target / total)) * 3; if (want >= p.idx.length) return makePart(p, p.material.clone(), p.name, p.quads);
    // Normals are rebuilt, so drop them and let vertices that only differed by normal merge.
    let q = { ...p, normal: null }; const g = makePart(q, p.material).geometry; g.deleteAttribute('normal'); const m = mergeVertices(g), a = n => m.attributes[n]?.array; q = { pos: a('position'), uv: a('uv'), color: a('color'), idx: Uint32Array.from(m.index.array) };
    const [idx] = MeshoptSimplifier.simplify(q.idx, q.pos, 3, want, 1); return makePart(q = compact({ ...q, idx }), p.material.clone(), p.name);
  });
  const got = made.reduce((s, m) => s + m.geometry.index.count / 3, 0); await commit(makeModel(made), `Reduced to ${got.toLocaleString()} triangles`, `${total.toLocaleString()} → ${got.toLocaleString()} triangles.` + (got > target * 1.15 ? ' It cannot go lower without breaking apart.' : ''));
});
function retopoPanel() {
  if (!S.root) return [...title('Retopo', 'Change the polygon count or rebuild the surface as quads.'), need()];
  if (S.root.userData.rigged) return [...title('Retopo'), riggedNote()];
  const quad = pref('topo', 'quad') === 'quad';
  return [...title('Retopo', 'Change the polygon count or rebuild the surface as quads.'), seg('topo', 'quad', [['quad', 'Quads'], ['tri', 'Triangles']]),
    slider(quad ? 'Target quads' : 'Target triangles', 'poly', 5000, 500, 50000, 100, x => x.toLocaleString()),
    h('p.hint', {}, quad ? 'Rebuilds the model as one closed, all-quad surface. Overlapping pieces are fused and textures become vertex colours. Best before sculpting, rigging or printing.' : 'Removes triangles where they matter least. Parts, UVs and textures are kept. Best for games and the web.'),
    go(quad ? 'Rebuild as quads' : 'Reduce triangles', () => quad ? busy('Rebuilding the surface…', async () => { const r = quadRemesh(myParts(), pref('poly', 5000)), n = r.children[0].geometry.index.count / 6; await commit(r, `Rebuilt as ${n.toLocaleString()} quads`, `${n.toLocaleString()} quads. Use Wireframe to check them.`); }) : simplify(pref('poly', 5000)))];
}

/* ---------- texture ---------- */
const PRESETS = [['Clay', '#b8694a', .9, 0], ['Matte', '#e4e1da', .95, 0], ['Gloss', '#c23a2b', .15, 0], ['Rubber', '#2b2d30', .8, 0], ['Gold', '#e0aa3e', .25, 1], ['Steel', '#b9bec4', .3, 1], ['Copper', '#c9764f', .35, 1], ['Jade', '#4f9d78', .3, 0]];
let matBase;
function editMaterials(f, live = false) {
  view.clearLook();
  if (!matBase) { matBase = S.root; const copy = matBase.userData.rigged ? null : makeModel(matBase.children.map(c => { const m = c.clone(); m.material = c.material.clone(); m.visible = c.visible; return m; })); if (copy) { const i = matBase.children.indexOf(S.sel); view.show(copy, { refit: false }); S.root = copy; if (i >= 0) { S.sel = null; pick(copy.children[i]); } } }
  view.clearLook(); const targets = []; (S.sel || S.root).traverse(o => { if (o.isMesh) targets.push(o); }); targets.forEach(o => { f(o.material, o); o.material.needsUpdate = true; }); view.look('full'); modes();
  if (!live) { if (matBase !== S.root) { S.undo.push({ root: matBase, mm: mm() }); S.redo = []; } matBase = null; chrome(); save('Changed material'); }
}
async function wrapImage(file) {
  const c = (await readImage(file, 2048)).canvas, how = pref('wrap', 'box');
  const list = myParts().filter(p => !S.sel || p.mesh === S.sel); if (how === 'uv' && list.some(p => !p.uv)) throw new Error('Some parts have no UVs yet. Unwrap them in the UV tool, or use another placement.');
  const all = flatten(list), b = bounds(all.pos), made = new Map();
  for (const p of list) {
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 8; t.repeat.setScalar(how === 'front' ? 1 : pref('tiles', 1));
    let g = p;
    if (how === 'box') g = { ...boxUV(p.pos, p.idx), quads: p.quads };
    // Each part's box is its own size; scale so the pattern matches across parts.
    if (how === 'box') { const k = bounds(p.pos).longest / b.longest; g.uv = g.uv.map(x => x * k); }
    if (how === 'front') { const uv = new Float32Array(p.pos.length / 3 * 2); for (let v = 0; v < uv.length / 2; v++) uv.set([(p.pos[v * 3] - b.min[0]) / (b.size[0] || 1), (p.pos[v * 3 + 1] - b.min[1]) / (b.size[1] || 1)], v * 2); g = { ...p, uv, color: null }; }
    // Bake tiling into the UVs so every export format carries it.
    if (t.repeat.x !== 1) { const k = t.repeat.x; g.uv = g.uv.map(x => x * k); t.repeat.setScalar(1); }
    const m = newMaterial({ color: 0xffffff, map: t, roughness: p.material.roughness, metalness: p.material.metalness }); if (pref('bump', false)) m.normalMap = normalMap(c, t); if (p.normal && how !== 'box') g.normal = p.normal;
    made.set(p.mesh, makePart(g, m, p.name, p.quads));
  }
  await commit(makeModel(S.root.children.map(o => made.get(o) || o.clone())), 'Applied an image');
}
function normalMap(c, like) {
  const w = c.width, H = c.height, src = c.getContext('2d').getImageData(0, 0, w, H).data, out = new ImageData(w, H), L = (x, y) => { const o = (((y + H) % H) * w + (x + w) % w) * 4; return (src[o] * .3 + src[o + 1] * .59 + src[o + 2] * .11) / 255; };
  for (let y = 0; y < H; y++) for (let x = 0; x < w; x++) { const dx = (L(x - 1, y) - L(x + 1, y)) * 2.5, dy = (L(x, y + 1) - L(x, y - 1)) * 2.5, l = Math.hypot(dx, dy, 1), o = (y * w + x) * 4; out.data.set([(dx / l * .5 + .5) * 255, (dy / l * .5 + .5) * 255, (1 / l * .5 + .5) * 255, 255], o); }
  const n = document.createElement('canvas'); n.width = w; n.height = H; n.getContext('2d').putImageData(out, 0, 0); const t = new THREE.CanvasTexture(n); t.wrapS = like.wrapS; t.wrapT = like.wrapT; t.flipY = like.flipY; return t;
}
function texturePanel() {
  if (!S.root) return [...title('Texture', 'Set colours, finishes and images.'), need()];
  let first; (S.sel || S.root).traverse(o => { if (o.isMesh) first ??= o; }); const m = [first.material].flat()[0], sw = m.isMeshStandardMaterial ? m : view.swapped.find(s => s[0] === first)?.[1] || m;
  const rng = (label, k) => { const o = h('output', {}, Math.round(sw[k] * 100) + '%'); return h('label.field', {}, h('span', {}, label, o), h('input', { type: 'range', min: 0, max: 1, step: .01, value: sw[k], oninput: e => { o.textContent = Math.round(e.target.value * 100) + '%'; editMaterials(x => { x[k] = +e.target.value; }, true); }, onchange: () => editMaterials(() => {}) })); };
  const plain = x => { x.map = x.normalMap = x.roughnessMap = x.metalnessMap = null; x.vertexColors = false; };
  return [...title('Texture', 'Set colours, finishes and images.'), S.root.children.length > 1 && !S.root.userData.rigged && h('p.hint', {}, S.sel ? `Changing ${S.sel.name} only.` : 'Changing every part. Click a part to change just that one.'),
    h('div.swatches', {}, PRESETS.map(([n, c, r, mt]) => h('button', { type: 'button', onclick: () => { editMaterials(x => { plain(x); x.color.set(c); x.roughness = r; x.metalness = mt; }); render(); } }, h('i', { style: `background:${mt ? `linear-gradient(120deg, ${c}, #fff8 45%, ${c})` : c}` }), n))),
    h('div.row', {}, h('input', { type: 'color', 'aria-label': 'Colour', value: '#' + sw.color.getHexString(), oninput: e => editMaterials(x => x.color.set(e.target.value), true), onchange: () => editMaterials(() => {}) }), h('span.grow', {}, sw.map || sw.vertexColors ? 'Tint over the texture' : 'Colour'), (sw.map || sw.vertexColors) && h('button.btn', { onclick: () => { editMaterials(plain); render(); } }, 'Remove texture')),
    rng('Roughness', 'roughness'), rng('Metal', 'metalness'),
    !S.root.userData.rigged && h('h3', {}, 'Wrap an image'), !S.root.userData.rigged && seg('wrap', 'box', [['box', 'All round'], ['front', 'From front'], ['uv', 'Use UVs']]), !S.root.userData.rigged && pref('wrap', 'box') !== 'front' && slider('Repeat', 'tiles', 1, 1, 12, 1, x => x + '×'), !S.root.userData.rigged && check('Add surface bumps from the image', 'bump', false),
    !S.root.userData.rigged && dropBox(null, 'Drop or choose an image to wrap', f => busy('Applying the image…', () => wrapImage(f)))];
}

/* ---------- uv ---------- */
const doUnwrap = () => busy('Unwrapping…', async () => {
  const list = myParts(), flat = flatten(list); if (flat.idx.length / 3 > 400000) throw new Error('This model is too dense to unwrap here. Reduce it in Retopo first.');
  const u = unwrap(flat.pos, flat.idx, pref('seam', 55)), src = u.src, color = new Float32Array(u.pos.length); let map = null;
  if (list.some(p => p.material.map || p.color)) {
    say('Baking the texture into the new layout…'); await paint();
    map = bake(list, flat, u, pref('texSize', 1024));
  } else src.forEach((s, v) => { for (let a = 0; a < 3; a++) color[v * 3 + a] = flat.color[s * 3 + a]; });
  const mat = p => { const m = p.material.clone(); if (map) { m.map = map; m.color.set(0xffffff); m.vertexColors = false; m.normalMap = m.roughnessMap = m.metalnessMap = m.aoMap = null; if (m.metalness === 1 && p.material.metalnessMap) m.metalness = 0; } return m; };
  const made = list.map((p, k) => { const faces = []; flat.part.forEach((q, f) => { if (q === k) faces.push(u.idx[f * 3], u.idx[f * 3 + 1], u.idx[f * 3 + 2]); }); return makePart(compact({ pos: u.pos, uv: u.uv, color: null, normal: null, idx: new Uint32Array(faces) }), mat(p), p.name, p.quads); });
  await commit(makeModel(made), 'Unwrapped UVs', `${u.charts} pieces, ${Math.round(u.used * 100)}% of the sheet used.`); view.look('checker'); modes();
});
function bake(list, flat, u, N) {
  const get = colourSampler(list, flat), img = new ImageData(N, N), hit = new Uint8Array(N * N), c = [0, 0, 0];
  for (let f = 0; f < u.idx.length / 3; f++) {
    const [a, b, d] = [0, 1, 2].map(k => { const v = u.idx[f * 3 + k] * 2; return [u.uv[v] * N - .5, u.uv[v + 1] * N - .5]; }), det = (b[0] - a[0]) * (d[1] - a[1]) - (d[0] - a[0]) * (b[1] - a[1]); if (Math.abs(det) < 1e-12) continue;
    const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0], d[0]))), x1 = Math.min(N - 1, Math.ceil(Math.max(a[0], b[0], d[0]))), y0 = Math.max(0, Math.floor(Math.min(a[1], b[1], d[1]))), y1 = Math.min(N - 1, Math.ceil(Math.max(a[1], b[1], d[1])));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const w1 = ((x - a[0]) * (d[1] - a[1]) - (d[0] - a[0]) * (y - a[1])) / det, w2 = ((b[0] - a[0]) * (y - a[1]) - (x - a[0]) * (b[1] - a[1])) / det; if (w1 < -.02 || w2 < -.02 || w1 + w2 > 1.02) continue;
      get(f, 1 - w1 - w2, w1, w2, c); const o = y * N + x; img.data.set([toSRGB(c[0]) * 255, toSRGB(c[1]) * 255, toSRGB(c[2]) * 255, 255], o * 4); hit[o] = 1;
    }
  }
  for (let r = 0; r < 6; r++) { const old = hit.slice(); for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) { const o = y * N + x; if (old[o]) continue; for (const q of [x ? o - 1 : -1, x < N - 1 ? o + 1 : -1, o - N, o + N]) if (q >= 0 && q < N * N && old[q]) { img.data.copyWithin(o * 4, q * 4, q * 4 + 4); hit[o] = 1; break; } } }
  const cv = document.createElement('canvas'); cv.width = cv.height = N; cv.getContext('2d').putImageData(img, 0, 0); const t = new THREE.CanvasTexture(cv); t.colorSpace = THREE.SRGBColorSpace; t.flipY = false; t.anisotropy = 8; return t;
}
function uvPanel() {
  if (!S.root) return [...title('UV', 'Flatten the surface onto a sheet so it can carry a texture.'), need()];
  const cv = h('canvas.uvmap', { width: 560, height: 560 }), list = parts(S.root).filter(p => p.uv), x = cv.getContext('2d'); x.lineWidth = .7;
  list.forEach((p, i) => { x.strokeStyle = `#${COL(i).getHexString()}`; x.beginPath(); const n = Math.min(p.idx.length, 180000), flip = p.material?.map ? !p.material.map.flipY : true; for (let f = 0; f < n; f += 3) for (let e = 0; e < 3; e++) { const a = p.idx[f + e] * 2, b = p.idx[f + (e + 1) % 3] * 2, y = v => (flip ? v : 1 - v) * 560; x.moveTo(p.uv[a] * 560, y(p.uv[a + 1])); x.lineTo(p.uv[b] * 560, y(p.uv[b + 1])); } x.stroke(); });
  return [...title('UV', 'Flatten the surface onto a sheet so it can carry a texture.'), list.length ? cv : h('p.hint', {}, 'This model has no UVs yet.'),
    ...(S.root.userData.rigged ? [riggedNote()] : [slider('Seam angle', 'seam', 55, 25, 80, 1, x => x + '°'), h('p.hint', {}, 'Lower angles stretch less but cut more seams.'), h('label.field', {}, h('span', {}, 'Baked texture size'), select('texSize', 1024, [[1024, '1024 px'], [2048, '2048 px'], [4096, '4096 px']], () => { opt.texSize = +opt.texSize; })), go('Unwrap', doUnwrap), h('p.hint', {}, 'Existing colours and textures are baked into the new layout. Bump and metal maps are not carried over.')])];
}

/* ---------- rig ---------- */
function placeJoints() {
  const kind = pref('rigKind', 'humanoid'), joints = own(() => guessJoints(S.root, kind)), size = own(() => new THREE.Box3().setFromObject(S.root)).getSize(new THREE.Vector3()), r = Math.max(size.x, size.y, size.z) * .013;
  view.look('clay'); modes(); view.root.traverse(o => { if (o.isMesh) { o.material.transparent = true; o.material.opacity = .45; o.material.depthWrite = false; } });
  const balls = joints.map(j => { const b = new THREE.Mesh(new THREE.SphereGeometry(r, 16, 12), new THREE.MeshBasicMaterial({ color: /^Left/.test(j.name) ? 0x2a7fb8 : /^Right/.test(j.name) ? 0xe0572b : 0x22303a, depthTest: false, transparent: true })); b.renderOrder = 10; b.position.copy(j.p); b.userData.joint = j; view.overlay.add(b); return b; });
  const g = new THREE.BufferGeometry(), lines = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x22303a, depthTest: false, transparent: true })); lines.renderOrder = 9; view.overlay.add(lines);
  S.joints = { kind, list: joints, balls, lines }; drawBones(); render();
}
function drawBones() { const by = new Map(S.joints.list.map(j => [j.name, j])); S.joints.lines.geometry.setFromPoints(S.joints.list.flatMap(j => j.parent ? [j.p, by.get(j.parent).p] : [])); }
function dragJoint(e) {
  const b = S.joints.drag, w = b.getWorldPosition(new THREE.Vector3()), plane = new THREE.Plane().setFromNormalAndCoplanarPoint(view.camera.getWorldDirection(new THREE.Vector3()), w); view.cast(e, []);
  const hit = view.ray.ray.intersectPlane(plane, new THREE.Vector3()); if (!hit) return; view.overlay.worldToLocal(hit); const move = (ball, p) => { ball.position.copy(p); ball.userData.joint.p.copy(p); }; move(b, hit);
  const n = b.userData.joint.name, other = /^Left/.test(n) ? n.replace('Left', 'Right') : /^Right/.test(n) ? n.replace('Right', 'Left') : null;
  if (other && pref('mirror', true)) { const cx = S.joints.list[0].p.x, o = S.joints.balls.find(x => x.userData.joint.name === other); if (o) move(o, new THREE.Vector3(2 * cx - hit.x, hit.y, hit.z)); } drawBones();
}
const doBind = () => busy('Binding the skeleton…', async () => { view.mode = 'full'; const { list, kind } = S.joints; const root = own(() => bind(S.root, list, kind)); await commit(root, 'Rigged', 'Rig ready. Pick a motion to preview it.'); opt.clip = 'Walk'; modes(); view.play(root.animations.find(a => a.name === 'Walk')); render(); });
function rigPanel() {
  if (!S.root) return [...title('Rig', 'Add a skeleton and try built-in motions.'), need()];
  if (S.root.userData.rigged) {
    const clips = S.root.animations || [];
    return [...title('Animate', clips.length ? 'Pick a motion to preview. GLB export includes all of them.' : 'This model has a skeleton but no motions.'), h('ul.list', {}, [null, ...clips].map(c => h('li' + ((view.mixer ? opt.clip : null) === (c?.name ?? null) ? '.on' : ''), { onclick: () => { opt.clip = c?.name ?? null; view.play(c); modes(); render(); } }, h('span.t', {}, c ? c.name || 'Clip' : 'Rest pose'), c && h('span.hint', {}, c.duration.toFixed(1) + ' s'))))];
  }
  if (S.joints) return [...title('Place the joints', 'Drag any joint that is off, then bind. Blue is the model’s left, orange its right.'), check('Mirror left and right', 'mirror', true), go('Bind skeleton', doBind), go('Cancel', () => { S.joints = null; view.show(S.root, { refit: false }); view.look('full'); modes(); render(); }, '')];
  return [...title('Rig', 'Add a skeleton and try built-in motions.'), seg('rigKind', 'humanoid', [['humanoid', 'Two legs'], ['quadruped', 'Four legs']]), h('p.hint', {}, pref('rigKind', 'humanoid') === 'humanoid' ? 'Stand the model upright, facing the front, with arms away from the body. Joint names follow Mixamo.' : 'Stand the model on its feet with its head toward the front.'), h('div.row', {}, h('button.btn.grow', { onclick: () => turn('y', 90) }, 'Turn 90°'), h('button.btn.grow', { onclick: () => { view.holder.rotation.y = 0; view.home(); view.camera.position.set(0, .5, 2.4); } }, 'Look from front')), go('Place joints', placeJoints)];
}

/* ---------- repair ---------- */
const mapParts = (f, label, note) => commit(makeModel(myParts().map(f)), label, note);
function turn(axis, deg) {
  const m = new THREE.Matrix4()['makeRotation' + axis.toUpperCase()](deg * Math.PI / 180);
  return mapParts(p => { const v = new THREE.Vector3(), pos = p.pos.slice(), normal = p.normal?.slice(); for (let i = 0; i < pos.length; i += 3) { v.fromArray(pos, i).applyMatrix4(m).toArray(pos, i); if (normal) v.fromArray(normal, i).transformDirection(m).toArray(normal, i); } return makePart({ ...p, pos, normal }, p.material, p.name, p.quads); }, `Turned ${deg}° on ${axis.toUpperCase()}`);
}
function repairPanel() {
  if (!S.root) return [...title('Repair', 'Check a model before printing or cutting, and fix what is wrong.'), need()];
  if (S.root.userData.rigged) return [...title('Repair'), riggedNote()];
  const run = () => busy('Checking…', async () => { const k = mm(); S.report = myParts().map(p => ({ name: p.name, ...analyse(p.pos, p.idx), k })); render(); }), r = S.report;
  const bad = r?.filter(x => !x.watertight), vol = r?.reduce((s, x) => s + Math.abs(x.volume) * x.k ** 3, 0) / 1000;
  return [...title('Repair', 'Check a model before printing or cutting, and fix what is wrong.'), go('Check model', run),
    r && h('div', {}, h('p', {}, bad.length ? `${bad.length} of ${r.length} part${r.length === 1 ? '' : 's'} not closed. Slicers may leave gaps.` : 'Every part is closed and ready to slice.'), h('p.hint', {}, `Volume ${vol.toFixed(1)} cm³${bad.length ? ' (approximate while open)' : ''}. ${r.reduce((s, x) => s + x.shells, 0)} separate piece(s). ${r.reduce((s, x) => s + x.openEdges, 0).toLocaleString()} open edges, ${r.reduce((s, x) => s + x.nonManifold, 0).toLocaleString()} shared by more than two faces.`)),
    h('h3', {}, 'Fix'), go('Close holes', () => busy('Closing holes…', async () => { let n = 0; const made = myParts().map(p => { const c = capPart(p); n += c.holes; return makePart(c, p.material, p.name, c.quads); }); if (!n) return toast('No holes found.'); await commit(makeModel(made), 'Closed holes', `Closed ${n} hole${n === 1 ? '' : 's'}.`); }), ''),
    go('Rebuild as one solid', () => busy('Rebuilding…', async () => { const list = myParts(), n = Math.min(50000, Math.max(8000, list.reduce((s, p) => s + p.idx.length / 6, 0))); await commit(quadRemesh(list, n), 'Rebuilt as one solid', 'Rebuilt as one closed solid.'); }), ''),
    slider('Smoothing strength', 'rounds', 4, 1, 20, 1), go('Smooth', () => busy('Smoothing…', () => mapParts(p => { const w = weld(p.pos, p.idx), s = smooth(w.pos, w.idx, pref('rounds', 4)), pos = new Float32Array(p.pos.length); w.map.forEach((m, v) => pos.set(s.subarray(m * 3, m * 3 + 3), v * 3)); return makePart({ ...p, pos, normal: null }, p.material, p.name, p.quads); }, 'Smoothed')), ''),
    h('h3', {}, 'Orientation'), h('div.row', {}, ['x', 'y', 'z'].map(a => h('button.btn.grow', { onclick: () => busy('Turning…', () => turn(a, 90)) }, `Turn ${a.toUpperCase()} 90°`)))];
}

/* ---------- export ---------- */
function download(blob, name) { const a = h('a', { href: URL.createObjectURL(blob), download: name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); }
const fileName = s => s.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'model';
const doExport = () => busy('Exporting…', async () => {
  unspread(); view.stop(); const f = pref('format', 'glb'), mode = view.mode; view.clearLook();
  try { const holder = view.holder; holder.remove(S.root); let r; try { r = await exportModel(S.root, f, { name: S.asset.name, mmPerUnit: mm() }); } finally { holder.add(S.root); } const n = `${fileName(S.asset.name)}.${r.ext}`; download(r.blob, n); toast(`${n} saved (${(r.blob.size / 1e6).toFixed(2)} MB).`); } finally { view.look(mode); render(); }
});
const doBatch = () => busy('Converting…', async signal => {
  const f = pref('format', 'glb'), files = S.batch, models = files.filter(x => IMPORTS.includes(ext(x.name))), out = {}, bad = []; let i = 0;
  for (const m of models) { if (signal.aborted) throw new DOMException('', 'AbortError'); say(`Converting ${++i} of ${models.length}: ${m.name}`); await paint(); try { const r = await importFile(m, files), e = await exportModel(r.root, f, { name: m.name.replace(/\.\w+$/, ''), mmPerUnit: r.mmPerUnit }); let n = `${m.name.replace(/\.\w+$/, '')}.${e.ext}`; if (out[n]) n = `${m.name}.${e.ext}`; out[n] = [new Uint8Array(await e.blob.arrayBuffer()), { level: 0 }]; } catch (e) { console.warn(e); bad.push(`${m.name}: ${e.message}`); } }
  if (Object.keys(out).length) download(new Blob([zipSync(out)], { type: 'application/zip' }), `converted-${f}.zip`);
  toast(bad.length ? `Converted ${models.length - bad.length} of ${models.length}. Could not convert ${bad.join(' ')}` : `Converted ${models.length} files to ${EXPORTS[f].label}.`, bad.length > 0);
}, true);
function exportPanel() {
  const f = pref('format', 'glb'), models = S.batch?.filter(x => IMPORTS.includes(ext(x.name))) || [], long = S.root ? Math.max(...own(() => new THREE.Box3().setFromObject(S.root)).getSize(new THREE.Vector3()).toArray()) : 0;
  return [...title('Export', 'Convert to another format.'), h('div.formats', {}, Object.entries(EXPORTS).map(([k, x]) => h('label', {}, h('input', { type: 'radio', name: 'fmt', checked: f === k, onchange: () => { opt.format = k; remember(); render(); } }), h('b', {}, x.label), h('small', {}, x.use)))),
    S.root ? h('label.field', {}, h('span', {}, 'Longest side (mm)'), h('input', { type: 'number', min: .1, step: 'any', value: +(long * mm()).toFixed(2), onchange: e => { const v = +e.target.value; if (v > 0) { S.asset.mmPerUnit = v / long; store.putAsset({ ...S.asset }); stats(); } } })) : need(),
    S.root && S.root.userData.rigged && f !== 'glb' && h('p.hint', {}, `${EXPORTS[f].label} exports the rest pose without the skeleton. Use GLB to keep the rig and motions.`),
    S.root && go(`Export ${EXPORTS[f].label}`, doExport), h('h3', {}, 'Convert many files'),
    h('label.btn.wide', {}, models.length ? `${models.length} models chosen` : 'Choose files', h('input', { type: 'file', multiple: true, hidden: true, accept: $('open').accept, onchange: e => { S.batch = [...e.target.files]; render(); } })), models.length > 0 && go(`Convert all to ${EXPORTS[f].label}`, doBatch, S.root ? '' : 'primary')];
}

/* ---------- library ---------- */
const picked = new Set(); let libToken = 0;
function libraryPanel() {
  const box = h('div', {}, h('p.hint', {}, 'Loading…')), me = ++libToken;
  (async () => {
    const all = await store.listAssets(), vs = S.asset ? await store.listVersions(S.asset.id) : []; if (me !== libToken) return; for (const p of picked) if (!all.some(a => a.id === p)) picked.delete(p);
    const bar = h('div.row', {}, h('button.btn.grow', { disabled: !picked.size, onclick: () => batchAssets(all) }, `Export ${picked.size || ''} as ${EXPORTS[pref('format', 'glb')].label}`), h('button.btn', { disabled: !picked.size, onclick: async () => { if (!confirm(`Delete ${picked.size} model${picked.size === 1 ? '' : 's'} and every saved version? This cannot be undone.`)) return; for (const id of picked) { await store.deleteAsset(id); if (S.asset?.id === id) { S.asset = null; S.undo = []; S.redo = []; setRoot(null); } } picked.clear(); render(); } }, 'Delete'));
    box.replaceChildren(...(all.length ? [bar, h('div.assets', { style: 'margin-top:12px' }, all.map(a => h('div.asset' + (a.id === S.asset?.id ? '.on' : ''), {}, h('button', { type: 'button', onclick: () => openVersion(a, a.version) }, h('img', { src: a.thumb, alt: '' }), h('span', {}, a.name)), h('input', { type: 'checkbox', checked: picked.has(a.id), 'aria-label': `Select ${a.name}`, onchange: e => { e.target.checked ? picked.add(a.id) : picked.delete(a.id); render(); } }))))] : [h('p.hint', {}, 'Models you create or open are saved here, in this browser.')]),
      ...(vs.length ? [h('h3', {}, `Versions of ${S.asset.name}`), h('ul.list', {}, vs.map(v => h('li' + (v.id === S.asset.version ? '.on' : ''), { onclick: () => openVersion(S.asset, v.id) }, h('span.t', {}, v.label), h('span.hint', {}, new Date(v.time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })))))] : []));
  })().catch(e => { box.replaceChildren(h('p.hint', {}, 'The library is not available in this browser mode: ' + e.message)); });
  return [...title('Library', 'Saved in this browser only. The last 12 versions of each model are kept.'), box];
}
const openVersion = (a, id) => busy('Opening…', async () => { const v = await store.getVersion(id), same = S.asset?.id === a.id, root = await parseGLB(await v.blob.arrayBuffer()); if (same) S.undo.push({ root: S.root, mm: mm() }); else { S.undo = []; } S.redo = []; S.asset = { ...a, mmPerUnit: v.mmPerUnit, version: id }; await store.putAsset({ ...S.asset, thumb: v.thumb }); setRoot(root); });
const batchAssets = all => busy('Exporting…', async () => { const f = pref('format', 'glb'), out = {}; for (const a of all.filter(x => picked.has(x.id))) { const v = await store.getVersion(a.version), r = await exportModel(await parseGLB(await v.blob.arrayBuffer()), f, { name: a.name, mmPerUnit: v.mmPerUnit }); let n = fileName(a.name), i = 2; while (out[`${n}.${r.ext}`]) n = `${fileName(a.name)} ${i++}`; out[`${n}.${r.ext}`] = [new Uint8Array(await r.blob.arrayBuffer()), { level: 0 }]; } download(new Blob([zipSync(out)], { type: 'application/zip' }), `models-${f}.zip`); toast(`Exported ${picked.size} models.`); });

/* ---------- shell ---------- */
const TOOLS = { create: ['Create', '<path d="M12 3v18M3 12h18"/>', createPanel], parts: ['Parts', '<path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM15 15h5v5h-5z"/>', partsPanel], retopo: ['Retopo', '<path d="M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3zM9 3v15M15 6v15M3 13l6-3 6 3 6-3"/>', retopoPanel], texture: ['Texture', '<path d="M12 3s7 7 7 12a7 7 0 0 1-14 0c0-5 7-12 7-12z"/>', texturePanel], uv: ['UV', '<path d="M8 3h8v6h5v6h-5v6H8v-6H3V9h5zM8 9h8M8 15h8"/>', uvPanel], rig: ['Rig', '<circle cx="12" cy="5" r="2.500"/><path d="M12 8v7M5 10h14M12 15l-4 6M12 15l4 6"/>', rigPanel], repair: ['Repair', '<path d="M14 7a4.500 4.500 0 0 1 6-4l-3 3 1 2 2 1 3-3a4.500 4.500 0 0 1-6 5L8 20a2.500 2.500 0 0 1-4-4l9-9z" transform="translate(-1 1)"/>', repairPanel], export: ['Export', '<path d="M12 3v12M7 10l5 5 5-5M4 20h16"/>', exportPanel], library: ['Library', '<path d="M4 4h4v16H4zM10 4h4v16h-4zM16 5l4-1 3 15-4 1z" transform="translate(-1.500 0)"/>', libraryPanel] };
function openTool(k) {
  if (S.joints) { S.joints = null; view.show(S.root, { refit: false }); }
  if (S.draft && k !== 'parts') { S.draft = null; $('stage').classList.remove('paint'); view.show(S.root, { refit: false }); toast('Unsaved parts were discarded.'); }
  if (S.tool === 'parts') unspread(); if (S.sel) pick(S.sel); S.tool = k; render(); $('panel').scrollTop = 0;
}
$('rail').append(...Object.entries(TOOLS).map(([k, [l, d]]) => h('button', { type: 'button', onclick: () => openTool(k) }, svg(d), l)));
function render() { [...$('rail').children].forEach((b, i) => b.setAttribute('aria-current', String(Object.keys(TOOLS)[i] === S.tool))); const p = $('panel'), y = p.scrollTop; p.replaceChildren(...TOOLS[S.tool][2]().flat().filter(Boolean)); p.scrollTop = y; }
const MODES = [['full', 'Material'], ['clay', 'Clay'], ['wire', 'Wireframe'], ['normals', 'Normals'], ['checker', 'UV check']];
function modes() {
  $('modes').replaceChildren(...MODES.map(([k, l]) => h('button', { type: 'button', 'aria-pressed': String(view.mode === k), onclick: () => { if (S.draft || S.joints) return toast('Finish the current step first.'); view.look(k); modes(); } }, l)),
    h('button', { type: 'button', 'aria-pressed': String(!!view.spin), onclick: () => { view.spin = !view.spin; if (!view.spin) view.holder.rotation.y = 0; modes(); } }, 'Turntable'), h('button', { type: 'button', 'aria-pressed': String(view.grid.visible), onclick: () => { view.grid.visible = !view.grid.visible; modes(); } }, 'Grid'),
    h('button', { type: 'button', onclick: () => view.home() }, 'Reset view'), h('button', { type: 'button', onclick: () => { view.tick(); $('view').toBlob(b => download(b, `${fileName(S.asset?.name || 'view')}.png`)); } }, 'Save picture'));
}

// A simple posed figure, so every tool can be tried without a file.
function sampleFigure() {
  const M = (c, r = .7, m = 0) => newMaterial({ color: c, roughness: r, metalness: m }), skin = M('#e2b48f'), shirt = M('#2f7f86'), trousers = M('#3a4250'), boot = M('#8a4b2d'), hat = M('#e0572b', .5);
  const put = (g, m, n, x, y, z = 0, r = 0) => { g.rotateZ(r); g.translate(x, y, z); return makePart({ pos: g.attributes.position.array, idx: Uint32Array.from(g.index.array), uv: g.attributes.uv.array, normal: g.attributes.normal.array }, m, n); }, cap = (r, l) => new THREE.CapsuleGeometry(r, l, 10, 20, 14);
  const p = [put(cap(.15, .26).scale(1.1, 1, .8), shirt, 'Body', 0, 1.05), put(new THREE.SphereGeometry(.15, 32, 24), skin, 'Head', 0, 1.53), put(new THREE.CylinderGeometry(.05, .06, .12, 20), skin, 'Neck', 0, 1.36), put(new THREE.SphereGeometry(.158, 32, 12, 0, Math.PI * 2, 0, Math.PI * .42), hat, 'Cap', 0, 1.55), put(new THREE.CylinderGeometry(.11, .11, .02, 24).scale(1, 1, 1.1), hat, 'Peak', 0, 1.6, .13), put(cap(.14, .06).scale(1.1, .8, .85), trousers, 'Hips', 0, .86)];
  for (const [n, s] of [['Left', 1], ['Right', -1]]) p.push(put(cap(.055, .5), shirt, `${n} arm`, s * .42, 1.24, 0, Math.PI / 2), put(new THREE.SphereGeometry(.065, 20, 16), skin, `${n} hand`, s * .75, 1.24), put(cap(.075, .62), trousers, `${n} leg`, s * .1, .47), put(new THREE.SphereGeometry(.09, 20, 16).scale(.8, .6, 1.4), boot, `${n} boot`, s * .1, .055, .04));
  return makeModel(p);
}
$('sample').onclick = () => busy('Loading…', async () => { await begin(sampleFigure(), 'Sample figure', 100, 'Sample'); openTool('rig'); });

if (location.hash === '#debug') Object.assign(window, { S, view, sampleFigure, exportModel, importFile, analyse, parts, own, begin, opt, render, myParts, busy });
modes(); render(); chrome();
