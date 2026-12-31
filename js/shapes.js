// On-device image-to-3D: silhouettes in, watertight quad mesh out. Pure maths.
import { surfaceNets } from './geometry.js';

// Foreground mask from RGBA pixels: use transparency if there is any, else flood
// in from the border over pixels that look like the background.
export function maskFromImage({ data, width: w, height: h }, tolerance = 40) {
  const N = w * h, mask = new Uint8Array(N);
  let clear = 0;
  for (let i = 0; i < N; i++) if (data[i * 4 + 3] < 128) clear++;
  if (clear > N * 0.01) { for (let i = 0; i < N; i++) mask[i] = data[i * 4 + 3] >= 128 ? 1 : 0; return mask; }
  const edge = [];
  for (let x = 0; x < w; x++) edge.push(x, (h - 1) * w + x);
  for (let y = 0; y < h; y++) edge.push(y * w, y * w + w - 1);
  const med = c => edge.map(i => data[i * 4 + c]).sort((a, b) => a - b)[edge.length >> 1];
  const bg = [med(0), med(1), med(2)], t2 = tolerance * tolerance * 3;
  const isBg = i => (data[i * 4] - bg[0]) ** 2 + (data[i * 4 + 1] - bg[1]) ** 2 + (data[i * 4 + 2] - bg[2]) ** 2 < t2;
  mask.fill(1);
  const stack = edge.filter(isBg);
  for (const i of stack) mask[i] = 0;
  while (stack.length) {
    const i = stack.pop(), x = i % w;
    for (const j of [x ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w])
      if (j >= 0 && j < N && mask[j] && isBg(j)) { mask[j] = 0; stack.push(j); }
  }
  // Drop specks: keep blobs at least 2% the size of the largest.
  const id = new Int32Array(N), size = [0];
  for (let s = 0; s < N; s++) if (mask[s] && !id[s]) {
    const me = size.length, st = [s]; id[s] = me; size.push(0);
    while (st.length) {
      const i = st.pop(), x = i % w; size[me]++;
      for (const j of [x ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w])
        if (j >= 0 && j < N && mask[j] && !id[j]) { id[j] = me; st.push(j); }
    }
  }
  const big = size.reduce((a, b) => Math.max(a, b), 0);
  for (let i = 0; i < N; i++) if (mask[i] && size[id[i]] < big * 0.02) mask[i] = 0;
  return mask;
}

export function maskBox(mask, w, h) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  return x1 < 0 ? null : { x0, y0, x1: x1 + 1, y1: y1 + 1, w: x1 + 1 - x0, h: y1 + 1 - y0 };
}

// Exact 1-D pass of the Felzenszwalb distance transform.
function edt1(f, n, d, v, z) {
  let k = 0; v[0] = 0; z[0] = -1e20; z[1] = 1e20;
  for (let q = 1; q < n; q++) {
    let s;
    while ((s = (f[q] + q * q - f[v[k]] - v[k] * v[k]) / (2 * q - 2 * v[k])) <= z[k]) k--;
    v[++k] = q; z[k] = s; z[k + 1] = 1e20;
  }
  for (let q = 0, j = 0; q < n; q++) { while (z[j + 1] < q) j++; d[q] = (q - v[j]) ** 2 + f[v[j]]; }
}
function edt(on, w, h) {
  const g = Float64Array.from(on, o => o ? 0 : 1e10), m = Math.max(w, h);
  const f = new Float64Array(m), d = new Float64Array(m), v = new Int32Array(m), z = new Float64Array(m + 1);
  for (let x = 0; x < w; x++) { for (let y = 0; y < h; y++) f[y] = g[y * w + x]; edt1(f, h, d, v, z); for (let y = 0; y < h; y++) g[y * w + x] = d[y]; }
  for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) f[x] = g[y * w + x]; edt1(f, w, d, v, z); for (let x = 0; x < w; x++) g[y * w + x] = d[x]; }
  return g.map(Math.sqrt);
}
// Signed pixel distance to the silhouette edge, positive inside, lightly smoothed.
export function signedDistance(mask, w, h) {
  const out = edt(mask, w, h), inn = edt(mask.map(m => m ? 0 : 1), w, h);
  let s = Float32Array.from(mask, (m, i) => m ? inn[i] - 0.5 : 0.5 - out[i]);
  for (let r = 0; r < 2; r++) {
    const t = s.slice();
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      t[i] = (s[i] * 4 + (s[i - 1] + s[i + 1] + s[i - w] + s[i + w]) * 2 + s[i - w - 1] + s[i - w + 1] + s[i + w - 1] + s[i + w + 1]) / 16;
    }
    s = t;
  }
  return s;
}

const sampler = (s, w, h) => (x, y) => {
  x = Math.min(w - 1.001, Math.max(0, x)); y = Math.min(h - 1.001, Math.max(0, y));
  const i = Math.floor(x), j = Math.floor(y), a = x - i, b = y - j, o = j * w + i;
  return (s[o] * (1 - a) + s[o + 1] * a) * (1 - b) + (s[o + w] * (1 - a) + s[o + w + 1] * a) * b;
};

function grid(size, res) {
  const h = Math.max(...size) / res, pad = 2;
  const dims = size.map(s => Math.ceil(s / h) + 2 * pad + 1);
  return { h, dims, origin: dims.map(d => -(d - 1) * h / 2), field: new Float32Array(dims[0] * dims[1] * dims[2]) };
}
function finish(g) {
  const [nx, ny, nz] = g.dims;
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const o = i + nx * (j + ny * k);
    if (!i || !j || !k || i === nx - 1 || j === ny - 1 || k === nz - 1) g.field[o] = -g.h;
    else if (g.field[o] === 0) g.field[o] = 1e-6;
  }
  return surfaceNets(g.field, g.dims, g.origin, g.h);
}

// Puffed-up ("inflate") or flat ("extrude") solid from one silhouette. Longest side = 1.
export function solidFromMask(mask, w, h, { mode = 'inflate', depth = 0.5, res = 128 } = {}) {
  const box = maskBox(mask, w, h);
  if (!box) throw new Error('No object found in the image. Try a plain background or raise the background tolerance.');
  const px = Math.max(box.w, box.h), sd = signedDistance(mask, w, h), S = sampler(sd, w, h);
  let height = null, peak = 0;
  if (mode === 'inflate') {
    // Solve lap(u) = -4 inside the outline; sqrt(u) is a smooth balloon (exact for a circle).
    const cw = Math.min(160, Math.max(24, Math.round(160 * box.w / px))), ch = Math.min(160, Math.max(24, Math.round(160 * box.h / px)));
    const gw = cw + 2, gh = ch + 2, step = px / 160, inside = new Uint8Array(gw * gh);
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++)
      inside[y * gw + x] = x && y && x < gw - 1 && y < gh - 1 && S(box.x0 + (x - 0.5) * box.w / cw, box.y0 + (y - 0.5) * box.h / ch) > 0 ? 1 : 0;
    const u = new Float32Array(gw * gh);
    for (let it = 0; it < 900; it++) for (let c = 0; c < 2; c++) for (let y = 1; y < gh - 1; y++) for (let x = 1 + ((y + c) & 1); x < gw - 1; x += 2) {
      const i = y * gw + x;
      if (inside[i]) u[i] += 1.92 * ((u[i - 1] + u[i + 1] + u[i - gw] + u[i + gw] + 4) / 4 - u[i]);
    }
    const H = sampler(u.map(v => Math.sqrt(Math.max(0, v)) * step), gw, gh);
    height = (x, y) => H((x - box.x0) * cw / box.w + 0.5, (y - box.y0) * ch / box.h + 0.5);
    for (const v of u) peak = Math.max(peak, Math.sqrt(Math.max(0, v)) * step);
  }
  const k = 1 / px, W = box.w * k, HH = box.h * k;
  const full = mode === 'inflate' ? 2 * peak * k * (depth / 0.5) : depth, g = grid([W, HH, Math.max(full, 0.02)], res);
  const [nx, ny, nz] = g.dims;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const x = g.origin[0] + i * g.h, y = g.origin[1] + j * g.h;
    const ix = box.x0 + (x + W / 2) * px, iy = box.y0 + (HH / 2 - y) * px, d = S(ix, iy) * k;
    const half = height ? Math.max(height(ix, iy) * k * (depth / 0.5), 0) : full / 2;
    for (let q = 0; q < nz; q++) {
      const z = Math.abs(g.origin[2] + q * g.h);
      g.field[i + nx * (j + ny * q)] = d <= 0 ? d : mode === 'inflate' ? Math.min(half - z, Math.max(d * 3, 1e-6)) : Math.min(d, half - z);
    }
  }
  return { ...finish(g), box, size: [W, HH, full] };
}

// Brightness relief on a flat-backed plate (lithophanes, plaques, CNC carving blanks).
export function reliefFromImage({ data, width: w, height: h }, { depth = 0.12, base = 0.04, invert = false, res = 200, mask = null } = {}) {
  const L = new Float32Array(w * h), px = Math.max(w, h), gw = Math.max(2, Math.round(res * w / px)), gh = Math.max(2, Math.round(res * h / px));
  for (let i = 0; i < w * h; i++) {
    const a = data[i * 4 + 3] / 255, l = (0.2126 * data[i * 4] + 0.7152 * data[i * 4 + 1] + 0.0722 * data[i * 4 + 2]) / 255 * a;
    L[i] = mask && !mask[i] ? 0 : invert ? 1 - l : l;
  }
  const S = sampler(L, w, h), pos = [], idx = [], uv = [], nx = gw + 1, ny = gh + 1, W = w / px, H = h / px;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const u = i / gw, v = j / gh;
    pos.push((u - 0.5) * W, (0.5 - v) * H, base + depth * S(u * (w - 1), v * (h - 1))); uv.push(u, v);
  }
  const top = nx * ny;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { pos.push((i / gw - 0.5) * W, (0.5 - j / gh) * H, 0); uv.push(i / gw, j / gh); }
  const quad = (a, b, c, d) => idx.push(a, b, c, a, c, d);
  for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
    const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
    quad(c, d, b, a); quad(top + a, top + b, top + d, top + c);
  }
  for (let i = 0; i < gw; i++) { const e = gh * nx; quad(i, i + 1, top + i + 1, top + i); quad(e + i + 1, e + i, top + e + i, top + e + i + 1); }
  for (let j = 0; j < gh; j++) { const a = j * nx, b = a + nx, e = a + gw, f = b + gw; quad(b, a, top + a, top + b); quad(e, f, top + f, top + e); }
  return { pos: new Float32Array(pos), idx: new Uint32Array(idx), uv: new Float32Array(uv) };
}

// Visual hull: carve a block with up to five silhouettes. views: { front:{mask,w,h}, ... }
// The viewer looks along -Z for front, so the model's own left (+X) shows on the image right.
export const VIEWS = {
  front: { u: [1, 0, 0], v: [0, 1, 0], n: [0, 0, 1] },
  back: { u: [-1, 0, 0], v: [0, 1, 0], n: [0, 0, -1] },
  left: { u: [0, 0, -1], v: [0, 1, 0], n: [1, 0, 0] },
  right: { u: [0, 0, 1], v: [0, 1, 0], n: [-1, 0, 0] },
  top: { u: [1, 0, 0], v: [0, 0, -1], n: [0, 1, 0] },
};
// Small things sticking out sideways in the top picture, such as car mirrors, have no
// known height, so carving turns them into posts running down the object. Drop those whose
// post would be far taller than the thing itself. Returns the top mask to use.
export function trimTop(views) {
  const { top, ...rest } = views, fb = rest.front || rest.back, lr = rest.left || rest.right;
  if (!top || !fb || !lr) return top?.mask;
  const { mask, w, h } = top, box = maskBox(mask, w, h), F = maskBox(fb.mask, fb.w, fb.h), L = maskBox(lr.mask, lr.w, lr.h); if (!box || !F || !L) return mask;
  const r = Math.max(2, 0.045 * Math.min(box.w, box.h)), sd = signedDistance(mask, w, h), core = new Uint8Array(w * h); for (let i = 0; i < core.length; i++) core[i] = sd[i] > r ? 1 : 0;
  if (!maskBox(core, w, h)) return mask;
  // How far each pixel lies outside the outline once thin bits are shaved off.
  const cd = signedDistance(core, w, h), out = i => -cd[i] - r, body = new Uint8Array(h), seen = new Uint8Array(w * h), kept = mask.slice();
  for (let i = 0; i < mask.length; i++) if (mask[i] && out(i) <= 1) body[Math.floor(i / w)] = 1;
  const flip = (views.front ? 1 : -1), side = (views.left ? -1 : 1);
  for (let s = 0; s < mask.length; s++) {
    if (seen[s] || !mask[s] || out(s) <= 1) continue;
    const stack = [s], list = []; seen[s] = 1; let x0 = w, x1 = 0, y0 = h, y1 = 0, far = 0, sx = 0, sy = 0;
    while (stack.length) {
      const i = stack.pop(), x = i % w, y = (i - x) / w; list.push(i); x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); far = Math.max(far, out(i)); sx += x; sy += y;
      for (const j of [x ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) if (j >= 0 && j < mask.length && !seen[j] && mask[j] && out(j) > 1) { seen[j] = 1; stack.push(j); }
    }
    sx /= list.length; sy /= list.length;
    if (far < 0.6 * r || !body[Math.round(sy)]) continue; // a rounded corner, or an end rather than a side
    // Height of the post, in front-picture pixels, where both other outlines are solid.
    const u = (sx - box.x0) / box.w - 0.5, d = 0.5 - (sy - box.y0) / box.h, fx = Math.floor(F.x0 + Math.min(0.98, Math.max(0.02, flip * u + 0.5)) * F.w), lx = Math.floor(L.x0 + Math.min(0.98, Math.max(0.02, side * -d + 0.5)) * L.w); let tall = 0;
    for (let k = 0; k < F.h; k++) if (fb.mask[(F.y0 + k) * fb.w + fx] && lr.mask[Math.min(lr.h - 1, Math.floor(L.y0 + k / F.h * L.h)) * lr.w + lx]) tall++;
    if (tall > 2 * Math.max(x1 - x0 + 1, y1 - y0 + 1) * F.w / box.w) for (const i of list) kept[i] = 0;
  }
  return kept;
}
export function visualHull(views, res = 128) {
  const V = {};
  for (const [name, { mask, w, h }] of Object.entries(views)) {
    const box = maskBox(mask, w, h);
    if (!box) throw new Error(`No object found in the ${name} image.`);
    V[name] = { box, S: sampler(signedDistance(mask, w, h), w, h) };
  }
  const fb = V.front || V.back, lr = V.left || V.right;
  if (!fb || !(lr || V.top)) throw new Error('Add a front (or back) image plus at least one side or top image.');
  // Height is 1; the other sides follow from each view's own proportions.
  const H = 1, W = fb.box.w / fb.box.h, D = lr ? lr.box.w / lr.box.h : W * V.top.box.h / V.top.box.w;
  const dim = [W, H, D], scale = 1 / Math.max(...dim), size = dim.map(d => d * scale), g = grid(size, res), [nx, ny, nz] = g.dims;
  g.field.fill(1e9);
  for (const [name, { box, S }] of Object.entries(V)) {
    const { u, v } = VIEWS[name], ua = u.findIndex(Boolean), va = v.findIndex(Boolean), su = size[ua], sv = size[va], k = su / box.w;
    for (let q = 0; q < nz; q++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const p = [g.origin[0] + i * g.h, g.origin[1] + j * g.h, g.origin[2] + q * g.h], o = i + nx * (j + ny * q);
      const x = box.x0 + (p[ua] * u[ua] / su + 0.5) * box.w, y = box.y0 + (0.5 - p[va] * v[va] / sv) * box.h;
      g.field[o] = Math.min(g.field[o], S(x, y) * k);
    }
  }
  const boxes = Object.fromEntries(Object.entries(V).map(([n, v]) => [n, v.box]));
  const out = finish(g);
  if (!out.idx.length) throw new Error('Those silhouettes do not overlap into a solid. Check that each image is in the right slot.');
  return { ...out, boxes, size };
}

// Paint a mesh from its source photos. `tiles` maps view -> {x,y,w,h} in the atlas (0..1),
// already cropped to the object's box. Quads keep one view each so pairs stay intact.
export function projectViews(pos, idx, size, tiles) {
  const names = Object.keys(tiles), Q = idx.length / 6, P = [], uv = [], N = [], W = [], out = new Uint32Array(idx.length), ids = new Map();
  const { sharp, broad } = viewNormals(pos, idx), label = new Uint8Array(Q);
  for (let q = 0; q < Q; q++) {
    const n = [0, 0, 0]; for (const c of [0, 1, 2, 5]) for (let a = 0; a < 3; a++) n[a] += broad[idx[q * 6 + c] * 3 + a];
    let bd = -Infinity; names.forEach((name, i) => { const d = facing(name, n); if (d > bd) { bd = d; label[q] = i; } });
  }
  settle(label, idx, names.length);
  const patched = mergeIslands(label, idx, names, broad);
  for (let f = 0; f < idx.length; f += 6) {
    const best = label[f / 6], { u, v } = VIEWS[names[best]], t = tiles[names[best]], ua = u.findIndex(Boolean), va = v.findIndex(Boolean);
    for (let c = 0; c < 6; c++) {
      const key = idx[f + c] * names.length + best;
      let id = ids.get(key);
      if (id === undefined) {
        id = P.length / 3; ids.set(key, id);
        const o = idx[f + c] * 3, clamp = x => Math.min(0.997, Math.max(0.003, x));
        P.push(pos[o], pos[o + 1], pos[o + 2]); N.push(sharp[o], sharp[o + 1], sharp[o + 2]); W.push(broad[o], broad[o + 1], broad[o + 2]);
        uv.push(t.x + clamp(pos[o + ua] * u[ua] / size[ua] + 0.5) * t.w, t.y + clamp(0.5 - pos[o + va] * v[va] / size[va]) * t.h);
      }
      out[f + c] = id;
    }
  }
  return { pos: new Float32Array(P), idx: out, uv: new Float32Array(uv), normal: new Float32Array(N), broad: new Float32Array(W), label, patched };
}
// Slopes seen from above and from the front, back or side show more detail in the latter.
const BIAS = { front: 1.05, top: 0.7 }, facing = (name, n) => VIEWS[name].n.reduce((s, x, a) => s + x * n[a], 0) * (BIAS[name] || 1);

// Two sets of vertex normals: true ones for shading, and broad ones that ignore
// small bumps, so neighbouring faces agree on which picture they belong to.
function viewNormals(pos, idx) {
  const sharp = new Float32Array(pos.length), unit = n => { for (let i = 0; i < n.length; i += 3) { const l = Math.hypot(n[i], n[i + 1], n[i + 2]) || 1; n[i] /= l; n[i + 1] /= l; n[i + 2] /= l; } return n; };
  for (let f = 0; f < idx.length; f += 3) {
    const [a, b, c] = [idx[f] * 3, idx[f + 1] * 3, idx[f + 2] * 3], e = [0, 1, 2].map(k => pos[b + k] - pos[a + k]), g = [0, 1, 2].map(k => pos[c + k] - pos[a + k]);
    const n = [e[1] * g[2] - e[2] * g[1], e[2] * g[0] - e[0] * g[2], e[0] * g[1] - e[1] * g[0]];
    for (const v of [a, b, c]) for (let k = 0; k < 3; k++) sharp[v + k] += n[k];
  }
  unit(sharp);
  let broad = sharp;
  for (let r = 0; r < 12; r++) {
    const m = new Float32Array(broad);
    for (let f = 0; f < idx.length; f += 3) for (let c = 0; c < 3; c++) { const a = idx[f + c] * 3, b = idx[f + (c + 1) % 3] * 3; for (let k = 0; k < 3; k++) { m[a + k] += broad[b + k]; m[b + k] += broad[a + k]; } }
    broad = unit(m);
  }
  return { sharp, broad };
}
// Remove stray quads: each takes the view most of its neighbours use.
function settle(label, idx, count) {
  let nv = 0; for (const i of idx) nv = Math.max(nv, i + 1);
  for (let r = 0; r < 6; r++) {
    const votes = new Uint16Array(nv * count);
    label.forEach((l, q) => { for (const c of [0, 1, 2, 5]) votes[idx[q * 6 + c] * count + l]++; });
    label.forEach((l, q) => {
      let best = l, top = -1;
      for (let k = 0; k < count; k++) { let s = k === l ? 0.5 : 0; for (const c of [0, 1, 2, 5]) s += votes[idx[q * 6 + c] * count + k]; if (s > top) { top = s; best = k; } }
      label[q] = best;
    });
  }
}

// A small step can face another way than all that surrounds it, such as a ledge in a car's
// grille. Paint such islands from the surrounding picture. Returns which quads changed.
function mergeIslands(label, idx, names, broad) {
  const Q = label.length, patched = new Uint8Array(Q), seen = new Uint8Array(Q); let nv = 0; for (const i of idx) nv = Math.max(nv, i + 1);
  const start = new Uint32Array(nv + 1), C = [0, 1, 2, 5]; for (let q = 0; q < Q; q++) for (const c of C) start[idx[q * 6 + c] + 1]++;
  for (let v = 0; v < nv; v++) start[v + 1] += start[v]; const fill = start.slice(), at = new Uint32Array(Q * 4); for (let q = 0; q < Q; q++) for (const c of C) at[fill[idx[q * 6 + c]]++] = q;
  for (let s = 0; s < Q; s++) {
    if (seen[s]) continue;
    const own = label[s], list = [s], votes = new Float64Array(names.length), n = [0, 0, 0]; seen[s] = 1;
    for (let k = 0; k < list.length; k++) for (const c of C) {
      const v = idx[list[k] * 6 + c]; for (let a = 0; a < 3; a++) n[a] += broad[v * 3 + a];
      for (let e = start[v]; e < start[v + 1]; e++) { const q = at[e]; if (label[q] !== own) votes[label[q]]++; else if (!seen[q]) { seen[q] = 1; list.push(q); } }
    }
    if (list.length > Q * 0.02) continue;
    const to = votes.indexOf(Math.max(...votes)); if (!votes[to] || facing(names[to], n) <= 0.1 * Math.hypot(...n)) continue;
    for (const q of list) { label[q] = to; patched[q] = 1; }
  }
  // Reach a little past each island, or its rim keeps a thin line of the other picture.
  let ring = []; patched.forEach((x, q) => { if (x) ring.push(q); });
  for (let r = 0; r < 4; r++) { const next = []; for (const s of ring) for (const c of C) { const v = idx[s * 6 + c]; for (let e = start[v]; e < start[v + 1]; e++) { const q = at[e]; if (!patched[q] && label[q] === label[s]) { patched[q] = 1; next.push(q); } } } ring = next; }
  return patched;
}

// Fade the pictures into each other where they meet. `mesh` comes from projectViews and
// `image` is the picture sheet; each covered pixel becomes a mix of every view facing it.
export function blendViews(mesh, size, tiles, image) {
  const { pos, idx, uv, broad, normal } = mesh, { width: w, height: h, data: src } = image, data = new Uint8ClampedArray(src), depth = new Float32Array(w * h).fill(-Infinity), names = Object.keys(tiles);
  const views = names.map(n => { const { u, v } = VIEWS[n]; const ua = u.findIndex(Boolean), va = v.findIndex(Boolean); return { n, t: tiles[n], ua, va, ku: u[ua] / size[ua], kv: v[va] / size[va] }; });
  for (let f = 0; f < idx.length; f += 3) {
    const v = [idx[f], idx[f + 1], idx[f + 2]], X = v.map(i => uv[i * 2] * w - 0.5), Y = v.map(i => uv[i * 2 + 1] * h - 0.5);
    const det = (X[1] - X[0]) * (Y[2] - Y[0]) - (X[2] - X[0]) * (Y[1] - Y[0]); if (Math.abs(det) < 1e-9) continue;
    const alone = mesh.patched[Math.floor(f / 6)] ? names[mesh.label[Math.floor(f / 6)]] : null, own = VIEWS[names[mesh.label[Math.floor(f / 6)]]].n, tile = tiles[names[mesh.label[Math.floor(f / 6)]]];
    const x0 = Math.max(Math.round(tile.x * w), Math.floor(Math.min(...X))), x1 = Math.min(Math.round((tile.x + tile.w) * w) - 1, Math.ceil(Math.max(...X))), y0 = Math.max(0, Math.floor(Math.min(...Y))), y1 = Math.min(h - 1, Math.ceil(Math.max(...Y)));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const b = ((x - X[0]) * (Y[2] - Y[0]) - (X[2] - X[0]) * (y - Y[0])) / det, c = ((X[1] - X[0]) * (y - Y[0]) - (x - X[0]) * (Y[1] - Y[0])) / det, a = 1 - b - c;
      if (a < -0.3 || b < -0.3 || c < -0.3) continue;
      const mix = (arr, k) => arr[v[0] * 3 + k] * a + arr[v[1] * 3 + k] * b + arr[v[2] * 3 + k] * c, p = [mix(pos, 0), mix(pos, 1), mix(pos, 2)], o = y * w + x;
      const z = p[0] * own[0] + p[1] * own[1] + p[2] * own[2]; if (z <= depth[o]) continue; depth[o] = z;
      const n = [mix(broad, 0), mix(broad, 1), mix(broad, 2)], fine = [mix(normal, 0), mix(normal, 1), mix(normal, 2)];
      // On a small step the surface disagrees with its surroundings: use its own picture only.
      const agree = Math.min(1, Math.max(0, ((fine[0] * n[0] + fine[1] * n[1] + fine[2] * n[2]) / (Math.hypot(...fine) * Math.hypot(...n) || 1) - 0.85) / 0.1)), mine = names[mesh.label[Math.floor(f / 6)]]; let total = 0, r = 0, g = 0, bl = 0;
      for (const q of views) {
        if (q.n !== mine && (alone || !agree)) continue;
        const only = q.n === mine && (alone || !agree), d = only ? 1 : facing(q.n, n); if (d <= 0.15) continue;
        // The true surface must face the picture too, or a stripe above an edge smears below it.
        const k = d ** 14 * (q.n === mine ? 1 : agree) * (only ? 1 : Math.min(1, Math.max(0, (facing(q.n, fine) - 0.2) / 0.3))); if (!k) continue;
        const sx = Math.round((q.t.x + Math.min(0.997, Math.max(0.003, p[q.ua] * q.ku + 0.5)) * q.t.w) * w - 0.5), sy = Math.round((q.t.y + Math.min(0.997, Math.max(0.003, 0.5 - p[q.va] * q.kv)) * q.t.h) * h - 0.5), s = (sy * w + sx) * 4;
        total += k; r += src[s] * k; g += src[s + 1] * k; bl += src[s + 2] * k;
      }
      if (total) { data[o * 4] = r / total; data[o * 4 + 1] = g / total; data[o * 4 + 2] = bl / total; data[o * 4 + 3] = 255; }
    }
  }
  return data;
}

// Does the top picture fit the other views better after a quarter turn? Boxes are {w, h}.
export function topIsSideways(front, side, top) {
  const want = Math.log((front.w / front.h) / (side.w / side.h)), got = Math.log(top.w / top.h);
  return Math.abs(-got - want) + 0.1 < Math.abs(got - want);
}
