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
  const names = Object.keys(tiles), P = [], uv = [], out = new Uint32Array(idx.length), ids = new Map();
  for (let f = 0; f < idx.length; f += 6) {
    const p = [0, 1, 2, 5].map(c => idx[f + c] * 3), d1 = [0, 1, 2].map(a => pos[p[2] + a] - pos[p[0] + a]), d2 = [0, 1, 2].map(a => pos[p[3] + a] - pos[p[1] + a]);
    const n = [d1[1] * d2[2] - d1[2] * d2[1], d1[2] * d2[0] - d1[0] * d2[2], d1[0] * d2[1] - d1[1] * d2[0]];
    let best = 0, bd = -Infinity;
    names.forEach((name, i) => { const d = VIEWS[name].n.reduce((s, x, a) => s + x * n[a], 0) * (name === 'front' ? 1.05 : 1); if (d > bd) { bd = d; best = i; } });
    const { u, v } = VIEWS[names[best]], t = tiles[names[best]], ua = u.findIndex(Boolean), va = v.findIndex(Boolean);
    for (let c = 0; c < 6; c++) {
      const key = idx[f + c] * names.length + best;
      let id = ids.get(key);
      if (id === undefined) {
        id = P.length / 3; ids.set(key, id);
        const o = idx[f + c] * 3, clamp = x => Math.min(0.997, Math.max(0.003, x));
        P.push(pos[o], pos[o + 1], pos[o + 2]);
        uv.push(t.x + clamp(pos[o + ua] * u[ua] / size[ua] + 0.5) * t.w, t.y + clamp(0.5 - pos[o + va] * v[va] / size[va]) * t.h);
      }
      out[f + c] = id;
    }
  }
  return { pos: new Float32Array(P), idx: out, uv: new Float32Array(uv) };
}
