// Bridges three.js scenes and the plain meshes in geometry.js.
// A model is a THREE.Group whose children are plain, untransformed Meshes ("parts"),
// or a rigged scene (root.userData.rigged) that is kept exactly as loaded.
import { THREE, mergeVertices } from '../vendor/lib.js';
import { fillHoles } from './geometry.js';

export const newMaterial = (o = {}) => new THREE.MeshStandardMaterial({ color: 0xc9ccd1, roughness: 0.65, metalness: 0, side: THREE.DoubleSide, ...o });

function toStandard(m, hasColour) {
  if (!m) return newMaterial({ vertexColors: hasColour });
  if (m.isMeshStandardMaterial) { const c = m.clone(); if (hasColour) c.vertexColors = true; return c; }
  const out = newMaterial({
    name: m.name, color: m.color ? m.color.clone() : 0xffffff, map: m.map || null, normalMap: m.normalMap || null,
    transparent: !!m.transparent, opacity: m.opacity ?? 1, vertexColors: hasColour,
    roughness: m.shininess !== undefined ? THREE.MathUtils.clamp(1 - Math.sqrt(m.shininess / 200), 0.15, 1) : 0.65,
  });
  if (m.emissive) out.emissive.copy(m.emissive);
  return out;
}

export function makePart(m, material, name = 'Part', quads = false) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(m.pos, 3));
  g.setIndex(new THREE.BufferAttribute(m.idx, 1));
  if (m.uv) g.setAttribute('uv', new THREE.BufferAttribute(m.uv, 2));
  if (m.color) g.setAttribute('color', new THREE.BufferAttribute(m.color, 3));
  if (m.normal) g.setAttribute('normal', new THREE.BufferAttribute(m.normal, 3)); else g.computeVertexNormals();
  const mesh = new THREE.Mesh(g, material);
  mesh.name = name;
  if (quads) mesh.userData.quads = true;
  return mesh;
}
export function makeModel(parts) { const g = new THREE.Group(); parts.forEach(p => g.add(p)); return g; }

// Visible meshes, baked into world space, one entry per material group.
export function parts(root, { hidden = false } = {}) {
  root.updateWorldMatrix(true, true);
  const out = [];
  root.traverse(o => {
    if (!o.isMesh || !o.geometry?.attributes.position) return;
    for (let p = o; p && !hidden; p = p.parent) if (!p.visible) return;
    let g = o.geometry;
    const plain = n => { const a = g.attributes[n]; if (!a) return null;
      const r = new Float32Array(a.count * a.itemSize); for (let i = 0; i < a.count; i++) for (let c = 0; c < a.itemSize; c++) r[i * a.itemSize + c] = a.getComponent(i, c); return r; };
    const pos = plain('position'), v = new THREE.Vector3(), M = o.isSkinnedMesh ? o.bindMatrix : o.matrixWorld;
    for (let i = 0; i < pos.length; i += 3) { v.fromArray(pos, i).applyMatrix4(M); v.toArray(pos, i); }
    const normal = plain('normal');
    if (normal) { const N = new THREE.Matrix3().getNormalMatrix(M); for (let i = 0; i < normal.length; i += 3) v.fromArray(normal, i).applyMatrix3(N).normalize().toArray(normal, i); }
    let idx = g.index ? Uint32Array.from(g.index.array) : Uint32Array.from({ length: pos.length / 3 }, (_, i) => i);
    if (M.determinant() < 0) for (let i = 0; i < idx.length; i += 3) [idx[i + 1], idx[i + 2]] = [idx[i + 2], idx[i + 1]];
    let color = plain('color');
    if (color && g.attributes.color.itemSize === 4) color = Float32Array.from({ length: pos.length }, (_, i) => color[Math.floor(i / 3) * 4 + i % 3]);
    const base = { mesh: o, name: o.name || 'Part', pos, uv: plain('uv'), color, normal, quads: !!o.userData.quads };
    if (Array.isArray(o.material) && g.groups.length) {
      const by = new Map();
      for (const gr of g.groups) { if (!by.has(gr.materialIndex)) by.set(gr.materialIndex, []); by.get(gr.materialIndex).push(idx.subarray(gr.start, gr.start + gr.count)); }
      for (const [mi, runs] of by) {
        const all = new Uint32Array(runs.reduce((s, r) => s + r.length, 0)); let at = 0;
        for (const r of runs) { all.set(r, at); at += r.length; }
        out.push({ ...compactPart({ ...base, idx: all }), material: o.material[mi], name: by.size > 1 ? `${base.name} ${out.length + 1}` : base.name });
      }
    } else out.push({ ...base, idx: idx.slice(0, idx.length - idx.length % 3), material: Array.isArray(o.material) ? o.material[0] : o.material });
  });
  return out.filter(p => p.idx.length);
}

// Drop vertices no face uses.
export function compactPart(p) {
  const map = new Int32Array(p.pos.length / 3).fill(-1), idx = new Uint32Array(p.idx.length), keep = [];
  p.idx.forEach((v, i) => { if (map[v] < 0) { map[v] = keep.length; keep.push(v); } idx[i] = map[v]; });
  const pick = (a, n) => { if (!a) return a; const r = new Float32Array(keep.length * n); keep.forEach((v, i) => { for (let c = 0; c < n; c++) r[i * n + c] = a[v * n + c]; }); return r; };
  return { ...p, idx, pos: pick(p.pos, 3), uv: pick(p.uv, 2), color: pick(p.color, 3), normal: pick(p.normal, 3) };
}

// Loader output -> model.
export function normalise(scene, animations = []) {
  let skinned = false;
  scene.traverse(o => { if (o.isSkinnedMesh) skinned = true; });
  if (skinned) {
    const root = new THREE.Group(); root.add(scene); root.userData.rigged = true; root.animations = animations;
    scene.traverse(o => { if (o.isMesh) { o.frustumCulled = false; o.material = Array.isArray(o.material) ? o.material.map(m => toStandard(m)) : toStandard(o.material); } });
    return root;
  }
  const cache = new Map();
  return makeModel(parts(scene, { hidden: true }).map(p => {
    const key = (p.material?.uuid || '-') + !!p.color;
    if (!cache.has(key)) cache.set(key, toStandard(p.material, !!p.color));
    let m = p;
    if (!p.quads && p.idx.length === p.pos.length / 3) {
      // Unindexed soup (STL, FBX): share identical vertices again.
      const g = mergeVertices(makePart(p, cache.get(key)).geometry), a = n => g.attributes[n]?.array;
      m = { pos: a('position'), uv: a('uv'), color: a('color'), normal: a('normal'), idx: Uint32Array.from(g.index.array) };
    }
    return makePart(m, cache.get(key), p.name, p.quads);
  }));
}

// All parts as one mesh, remembering which part each face came from.
export function flatten(list) {
  let nv = 0, ni = 0;
  for (const p of list) { nv += p.pos.length / 3; ni += p.idx.length; }
  const pos = new Float32Array(nv * 3), uv = new Float32Array(nv * 2), color = new Float32Array(nv * 3).fill(1), idx = new Uint32Array(ni), part = new Uint32Array(ni / 3);
  let v = 0, i = 0;
  list.forEach((p, k) => {
    pos.set(p.pos, v * 3); if (p.uv) uv.set(p.uv, v * 2); if (p.color) color.set(p.color, v * 3);
    for (let j = 0; j < p.idx.length; j++) idx[i + j] = p.idx[j] + v;
    part.fill(k, i / 3, (i + p.idx.length) / 3);
    v += p.pos.length / 3; i += p.idx.length;
  });
  return { pos, uv, color, idx, part, hasUv: list.some(p => p.uv && p.material?.map), hasColor: list.some(p => p.color), quads: list.every(p => p.quads) };
}

const LIN = Float32Array.from({ length: 256 }, (_, i) => { const c = i / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
export const toSRGB = c => c <= 0.0031308 ? c * 12.92 : 1.055 * Math.min(1, c) ** (1 / 2.4) - 0.055;

const pixelCache = new WeakMap();
export function pixels(tex) {
  const img = tex?.image;
  if (!img || !(img.width > 0)) return null;
  if (!pixelCache.has(img)) {
    if (img.data) pixelCache.set(img, { data: img.data, width: img.width, height: img.height, ch: img.data.length / img.width / img.height });
    else {
      const s = Math.min(1, 2048 / Math.max(img.width, img.height)), c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.width * s)); c.height = Math.max(1, Math.round(img.height * s));
      const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0, c.width, c.height);
      pixelCache.set(img, { ...{ data: x.getImageData(0, 0, c.width, c.height).data }, width: c.width, height: c.height, ch: 4 });
    }
  }
  return pixelCache.get(img);
}

// Returns colour(face, b0, b1, b2, out) in linear RGB, reading texture x tint x vertex colour.
export function colourSampler(list, flat) {
  const mats = list.map(p => { p.material?.map?.updateMatrix(); return { tex: pixels(p.material?.map), map: p.material?.map, c: p.material?.color || new THREE.Color(1, 1, 1), vc: !!p.color }; });
  const t = new THREE.Vector2();
  return (f, b0, b1, b2, out) => {
    const m = mats[flat.part[f]], a = flat.idx[f * 3], b = flat.idx[f * 3 + 1], c = flat.idx[f * 3 + 2];
    out[0] = m.c.r; out[1] = m.c.g; out[2] = m.c.b;
    if (m.vc) for (let k = 0; k < 3; k++) out[k] *= flat.color[a * 3 + k] * b0 + flat.color[b * 3 + k] * b1 + flat.color[c * 3 + k] * b2;
    if (m.tex) {
      t.set(flat.uv[a * 2] * b0 + flat.uv[b * 2] * b1 + flat.uv[c * 2] * b2, flat.uv[a * 2 + 1] * b0 + flat.uv[b * 2 + 1] * b1 + flat.uv[c * 2 + 1] * b2);
      m.map.transformUv(t);
      const x = Math.min(m.tex.width - 1, Math.max(0, Math.floor(t.x * m.tex.width))), y = Math.min(m.tex.height - 1, Math.max(0, Math.floor(t.y * m.tex.height)));
      const o = (y * m.tex.width + x) * m.tex.ch;
      for (let k = 0; k < 3; k++) out[k] *= LIN[m.tex.data[o + k]];
    }
    return out;
  };
}
export function faceColours(list, flat) {
  const get = colourSampler(list, flat), F = flat.idx.length / 3, out = new Float32Array(F * 3), c = [0, 0, 0], acc = [0, 0, 0];
  for (let f = 0; f < F; f++) {
    acc.fill(0);
    for (const b of [[1 / 3, 1 / 3, 1 / 3], [.6, .2, .2], [.2, .6, .2], [.2, .2, .6]]) { get(f, ...b, c); for (let k = 0; k < 3; k++) acc[k] += c[k] / 4; }
    for (let k = 0; k < 3; k++) out[f * 3 + k] = toSRGB(acc[k]);
  }
  return out;
}

// Split a flattened mesh by per-face label, keeping each source part's material.
export function splitByLabel(list, flat, label, names, material = null) {
  const groups = new Map();
  for (let f = 0; f < label.length; f++) {
    const key = material ? `${label[f]}` : `${label[f]}|${list[flat.part[f]].material?.uuid}`;
    if (!groups.has(key)) groups.set(key, { label: label[f], src: list[flat.part[f]], faces: [] });
    groups.get(key).faces.push(f);
  }
  const used = new Map();
  return [...groups.values()].sort((a, b) => a.label - b.label).map(g => {
    const idx = new Uint32Array(g.faces.length * 3);
    g.faces.forEach((f, i) => { for (let c = 0; c < 3; c++) idx[i * 3 + c] = flat.idx[f * 3 + c]; });
    const p = compactPart({ pos: flat.pos, idx, uv: flat.uv, color: g.src.color || (material && material.vertexColors) ? flat.color : null, normal: null });
    const n = (used.get(g.label) || 0) + 1; used.set(g.label, n);
    return makePart(p, (material || g.src.material).clone(), names[g.label] + (n > 1 ? ` (${n})` : ''), flat.quads);
  });
}

// Quick cap that keeps the original vertices, UVs and colours.
export function capPart(p) {
  const r = fillHoles(p.pos, p.idx);
  if (!r.holes) return { ...p, holes: 0 };
  const from = new Int32Array(r.pos.length / 3).fill(-1);
  r.map.forEach((w, v) => { if (from[w] < 0) from[w] = v; });
  const pos = Array.from(p.pos), uv = p.uv && Array.from(p.uv), color = p.color && Array.from(p.color), idx = Array.from(p.idx);
  for (let i = r.base * 3; i < r.idx.length; i++) {
    const w = r.idx[i], v = from[w] >= 0 ? from[w] : from[r.idx[i - i % 3]];
    idx.push(pos.length / 3);
    pos.push(r.pos[w * 3], r.pos[w * 3 + 1], r.pos[w * 3 + 2]);
    uv?.push(p.uv[v * 2], p.uv[v * 2 + 1]);
    color?.push(p.color[v * 3], p.color[v * 3 + 1], p.color[v * 3 + 2]);
  }
  return { ...p, pos: new Float32Array(pos), idx: new Uint32Array(idx), uv: uv ? new Float32Array(uv) : null, color: color ? new Float32Array(color) : null, normal: null, quads: false, holes: r.holes };
}
