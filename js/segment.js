// Splitting a mesh into parts. Pure maths, testable in node.
import { weld, faceNormals, faceNeighbours, shells } from './geometry.js';

class Heap {
  constructor() { this.k = []; this.v = []; }
  get size() { return this.k.length; }
  push(key, val) {
    const { k, v } = this;
    let i = k.length;
    while (i) { const p = (i - 1) >> 1; if (k[p] <= key) break; k[i] = k[p]; v[i] = v[p]; i = p; }
    k[i] = key; v[i] = val;
  }
  pop() {
    const { k, v } = this, key = k[0], val = v[0], lk = k.pop(), lv = v.pop(), n = k.length;
    if (n) {
      let i = 0;
      for (;;) {
        let c = i * 2 + 1;
        if (c >= n) break;
        if (c + 1 < n && k[c + 1] < k[c]) c++;
        if (k[c] >= lk) break;
        k[i] = k[c]; v[i] = v[c]; i = c;
      }
      k[i] = lk; v[i] = lv;
    }
    return [key, val];
  }
}

export function faceCentres(pos, idx) {
  const c = new Float32Array(idx.length);
  for (let f = 0; f < idx.length; f += 3) for (let a = 0; a < 3; a++)
    c[f + a] = (pos[idx[f] * 3 + a] + pos[idx[f + 1] * 3 + a] + pos[idx[f + 2] * 3 + a]) / 3;
  return c;
}

function compact(label) {
  const ids = new Map(), out = new Int32Array(label.length);
  label.forEach((l, i) => { if (!ids.has(l)) ids.set(l, ids.size); out[i] = ids.get(l); });
  return { label: out, count: ids.size };
}

// Fold the smallest parts into a neighbour (or the nearest part) until `max` remain.
function mergeSmall(label, count, max, minShare, area, nb, centre) {
  const total = area.reduce((s, a) => s + a, 0) || 1;
  const size = new Float64Array(count), cen = new Float64Array(count * 3), shared = new Map();
  label.forEach((l, f) => { size[l] += area[f]; for (let a = 0; a < 3; a++) cen[l * 3 + a] += centre[f * 3 + a] * area[f]; });
  const into = Array.from({ length: count }, (_, i) => i);
  const find = i => { while (into[i] !== i) i = into[i]; return i; };
  for (let f = 0; f < label.length; f++) for (let e = 0; e < 3; e++) {
    const g = nb[f * 3 + e];
    if (g > f && label[g] !== label[f]) {
      const a = Math.min(label[f], label[g]), b = Math.max(label[f], label[g]), key = a * count + b;
      shared.set(key, (shared.get(key) || 0) + 1);
    }
  }
  const live = new Set(into);
  while (live.size > 1) {
    let s = -1;
    for (const i of live) if (s < 0 || size[i] < size[s]) s = i;
    if (live.size <= max && size[s] / total >= minShare) break;
    const touch = new Map();
    for (const [key, n] of shared) {
      const a = find(Math.floor(key / count)), b = find(key % count);
      if (a !== b && (a === s || b === s)) { const o = a === s ? b : a; touch.set(o, (touch.get(o) || 0) + n); }
    }
    let to = -1, best = -Infinity;
    if (touch.size) for (const [o, n] of touch) { if (n > best) { best = n; to = o; } }
    else {
      // Separate shells: only merge when over the limit.
      if (live.size <= max) { size[s] = total; continue; }
      for (const o of live) if (o !== s) {
        let d = 0;
        for (let a = 0; a < 3; a++) d += (cen[o * 3 + a] / (size[o] || 1) - cen[s * 3 + a] / (size[s] || 1)) ** 2;
        if (-d > best) { best = -d; to = o; }
      }
    }
    into[s] = to; size[to] += size[s]; live.delete(s);
    for (let a = 0; a < 3; a++) cen[to * 3 + a] += cen[s * 3 + a];
  }
  return compact(label.map(find));
}

// Straighten ragged boundaries: a face joins the majority of the ring around it.
function tidy(label, nb, rounds) {
  for (let it = 0; it < rounds; it++) {
    const old = label.slice();
    for (let f = 0; f < label.length; f++) {
      const vote = new Map([[old[f], 1.5]]);
      for (let e = 0; e < 3; e++) { const g = nb[f * 3 + e]; if (g < 0) continue; vote.set(old[g], (vote.get(old[g]) || 0) + 1); for (let q = 0; q < 3; q++) { const k = nb[g * 3 + q]; if (k >= 0 && k !== f) vote.set(old[k], (vote.get(old[k]) || 0) + 0.6); } }
      let best = old[f]; for (const [l, n] of vote) if (n > vote.get(best)) best = l; label[f] = best;
    }
  }
}

// Auto mode. Seeds spread by farthest-point over a graph where crossing a concave
// crease is expensive, so boundaries settle where limbs and details join the body.
export function segmentByShape(pos, idx, parts) {
  const w = weld(pos, idx), nv = w.pos.length / 3, F = idx.length / 3;
  const nb = faceNeighbours(w.idx, nv), { n, area } = faceNormals(w.pos, w.idx), c = faceCentres(w.pos, w.idx);
  const sh = shells(w.idx, nv);
  // Ignore surface noise: compare normals averaged over a few rings of faces.
  for (let r = 0; r < 3; r++) {
    const m = n.slice();
    for (let f = 0; f < F; f++) {
      for (let e = 0; e < 3; e++) { const g = nb[f * 3 + e]; if (g >= 0 && m[f * 3] * m[g * 3] + m[f * 3 + 1] * m[g * 3 + 1] + m[f * 3 + 2] * m[g * 3 + 2] > 0.5) for (let a = 0; a < 3; a++) n[f * 3 + a] += m[g * 3 + a]; }
      const l = Math.hypot(n[f * 3], n[f * 3 + 1], n[f * 3 + 2]) || 1; for (let a = 0; a < 3; a++) n[f * 3 + a] /= l;
    }
  }
  const geo = new Float32Array(F * 3), ang = new Float32Array(F * 3);
  let sg = 0, sa = 0, cnt = 0;
  for (let f = 0; f < F; f++) for (let e = 0; e < 3; e++) {
    const g = nb[f * 3 + e];
    if (g < 0) continue;
    const dx = c[g * 3] - c[f * 3], dy = c[g * 3 + 1] - c[f * 3 + 1], dz = c[g * 3 + 2] - c[f * 3 + 2];
    const dot = n[f * 3] * n[g * 3] + n[f * 3 + 1] * n[g * 3 + 1] + n[f * 3 + 2] * n[g * 3 + 2];
    const concave = dx * n[f * 3] + dy * n[f * 3 + 1] + dz * n[f * 3 + 2] > 1e-9;
    geo[f * 3 + e] = Math.hypot(dx, dy, dz);
    ang[f * 3 + e] = (concave ? 1 : 0.08) * (1 - dot);
    sg += geo[f * 3 + e]; sa += ang[f * 3 + e]; cnt++;
  }
  sg = sg / cnt || 1; sa = sa / cnt || 1;
  const cost = i => 0.4 * geo[i] / sg + 0.6 * Math.min(60, ang[i] / sa);
  const label = new Int32Array(F), dist = new Float64Array(F).fill(Infinity);
  const grow = (seed, id) => {
    const q = new Heap();
    dist[seed] = 0; label[seed] = id; q.push(0, seed);
    while (q.size) {
      const [d, f] = q.pop();
      if (d > dist[f] || label[f] !== id) continue;
      for (let e = 0; e < 3; e++) {
        const g = nb[f * 3 + e];
        if (g < 0) continue;
        const nd = d + cost(f * 3 + e);
        if (nd < dist[g]) { dist[g] = nd; label[g] = id; q.push(nd, g); }
      }
    }
  };
  const seeds = [], seen = new Set();
  let total = 0;
  for (let f = 0; f < F; f++) {
    total += area[f];
    if (!seen.has(sh.label[f])) { seen.add(sh.label[f]); seeds.push(f); }
  }
  // Start each shell from its far tip rather than an arbitrary face.
  seeds.forEach((s, i) => grow(s, i));
  const tip = seeds.map(s => s);
  for (let f = 0; f < F; f++) if (dist[f] < Infinity && dist[f] > dist[tip[sh.label[f]]]) tip[sh.label[f]] = f;
  dist.fill(Infinity);
  tip.forEach((s, i) => grow(s, i));
  let count = tip.length;
  for (let guard = 0; count < parts && guard < parts * 3; guard++) {
    let far = 0;
    for (let f = 0; f < F; f++) if (dist[f] < Infinity && dist[f] > dist[far]) far = f;
    if (!(dist[far] > 0)) break;
    grow(far, count++);
  }
  tidy(label, nb, 6);
  return mergeSmall(label, count, Math.max(parts, Math.min(sh.count, 64)), 0.004, area, nb, c);
}

// By colour: k-means over face colours, then tidy speckles.
export function segmentByColour(pos, idx, colours, k) {
  const F = idx.length / 3, centre = [Array.from(colours.subarray(0, 3))], label = new Int32Array(F);
  const d2 = (f, c) => (colours[f * 3] - c[0]) ** 2 + (colours[f * 3 + 1] - c[1]) ** 2 + (colours[f * 3 + 2] - c[2]) ** 2;
  while (centre.length < k) {
    let far = 0, best = -1;
    for (let f = 0; f < F; f++) { const d = Math.min(...centre.map(c => d2(f, c))); if (d > best) { best = d; far = f; } }
    if (best < 0.002) break;
    centre.push(Array.from(colours.subarray(far * 3, far * 3 + 3)));
  }
  for (let it = 0; it < 12; it++) {
    const sum = centre.map(() => [0, 0, 0, 0]);
    for (let f = 0; f < F; f++) {
      let b = 0;
      for (let c = 1; c < centre.length; c++) if (d2(f, centre[c]) < d2(f, centre[b])) b = c;
      label[f] = b;
      for (let a = 0; a < 3; a++) sum[b][a] += colours[f * 3 + a];
      sum[b][3]++;
    }
    sum.forEach((s, c) => { if (s[3]) centre[c] = [s[0] / s[3], s[1] / s[3], s[2] / s[3]]; });
  }
  const w = weld(pos, idx), nb = faceNeighbours(w.idx, w.pos.length / 3);
  tidy(label, nb, 3);
  return compact(label);
}
