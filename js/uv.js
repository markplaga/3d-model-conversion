// UV unwrapping: grow charts of similarly-facing triangles, flatten each onto its
// average plane, and shelf-pack them into the unit square. Pure maths.
import { weld, faceNormals, faceNeighbours, bounds } from './geometry.js';

export function unwrap(pos, idx, maxAngle = 55, gap = 0.006) {
  const w = weld(pos, idx), F = idx.length / 3, P = w.pos, I = w.idx;
  const nb = faceNeighbours(I, P.length / 3), { n, area } = faceNormals(P, I);
  const chart = new Int32Array(F).fill(-1), charts = [], cosMax = Math.cos(maxAngle * Math.PI / 180);
  const order = Uint32Array.from({ length: F }, (_, i) => i).sort((a, b) => area[b] - area[a]);
  for (const seed of order) {
    if (chart[seed] >= 0) continue;
    const id = charts.length, faces = [seed], sum = [0, 0, 0];
    const add = f => { for (let a = 0; a < 3; a++) sum[a] += n[f * 3 + a] * area[f]; };
    chart[seed] = id; add(seed);
    for (let q = 0; q < faces.length; q++) for (let e = 0; e < 3; e++) {
      const g = nb[faces[q] * 3 + e];
      if (g < 0 || chart[g] >= 0) continue;
      const l = Math.hypot(...sum) || 1;
      const viaSeed = n[g * 3] * n[seed * 3] + n[g * 3 + 1] * n[seed * 3 + 1] + n[g * 3 + 2] * n[seed * 3 + 2];
      if (area[g] > 0 && ((n[g * 3] * sum[0] + n[g * 3 + 1] * sum[1] + n[g * 3 + 2] * sum[2]) / l < cosMax || viaSeed < 0.17)) continue;
      chart[g] = id; faces.push(g); add(g);
    }
    charts.push({ faces, sum });
  }
  let totalArea = 0;
  for (const c of charts) {
    const l = Math.hypot(...c.sum) || 1, N = l > 1e-12 ? c.sum.map(x => x / l) : [0, 0, 1];
    const up = Math.abs(N[1]) < 0.9 ? [0, 1, 0] : [0, 0, 1];
    let U = [up[1] * N[2] - up[2] * N[1], up[2] * N[0] - up[0] * N[2], up[0] * N[1] - up[1] * N[0]];
    const ul = Math.hypot(...U) || 1; U = U.map(x => x / ul);
    const V = [N[1] * U[2] - N[2] * U[1], N[2] * U[0] - N[0] * U[2], N[0] * U[1] - N[1] * U[0]];
    c.uv = new Map(); c.min = [Infinity, Infinity]; c.max = [-Infinity, -Infinity];
    for (const f of c.faces) for (let e = 0; e < 3; e++) {
      const v = I[f * 3 + e];
      if (c.uv.has(v)) continue;
      const p = [P[v * 3], P[v * 3 + 1], P[v * 3 + 2]], s = p[0] * U[0] + p[1] * U[1] + p[2] * U[2], t = p[0] * V[0] + p[1] * V[1] + p[2] * V[2];
      c.uv.set(v, [s, t]);
      c.min = [Math.min(c.min[0], s), Math.min(c.min[1], t)]; c.max = [Math.max(c.max[0], s), Math.max(c.max[1], t)];
    }
    c.w = c.max[0] - c.min[0]; c.h = c.max[1] - c.min[1];
    totalArea += c.w * c.h;
  }
  // Largest scale at which every shelf fits, by bisection.
  const byH = charts.slice().sort((a, b) => b.h - a.h);
  const pack = s => {
    let x = gap, y = gap, row = 0;
    for (const c of byH) {
      const cw = c.w * s, ch = c.h * s;
      if (cw + 2 * gap > 1) return false;
      if (x + cw + gap > 1) { x = gap; y += row + gap; row = 0; }
      c.x = x; c.y = y; x += cw + gap; row = Math.max(row, ch);
      if (y + ch + gap > 1) return false;
    }
    return true;
  };
  let lo = 0, hi = 2 / Math.sqrt(totalArea || 1);
  if (!pack(0)) { gap = 0.5 / Math.sqrt(charts.length + 1) / 2; }
  for (let i = 0; i < 28; i++) { const m = (lo + hi) / 2; if (pack(m)) lo = m; else hi = m; }
  pack(lo);
  // One output vertex per (chart, source vertex) pair.
  const outPos = [], outUv = [], outIdx = new Uint32Array(idx.length), src = [], ids = new Map();
  for (let i = 0; i < idx.length; i++) {
    const c = chart[Math.floor(i / 3)], key = c * P.length + idx[i];
    let id = ids.get(key);
    if (id === undefined) {
      id = outPos.length / 3; ids.set(key, id);
      const o = idx[i] * 3, [s, t] = charts[c].uv.get(I[i]);
      outPos.push(pos[o], pos[o + 1], pos[o + 2]); src.push(idx[i]);
      outUv.push(charts[c].x + (s - charts[c].min[0]) * lo, charts[c].y + (t - charts[c].min[1]) * lo);
    }
    outIdx[i] = id;
  }
  return { pos: new Float32Array(outPos), idx: outIdx, uv: new Float32Array(outUv), src: new Uint32Array(src),
    charts: charts.length, used: totalArea * lo * lo };
}

// Box projection, for wrapping a tiling image round any shape.
export function boxUV(pos, idx) {
  const b = bounds(pos), { n } = faceNormals(pos, idx), P = new Float32Array(idx.length * 3), uv = new Float32Array(idx.length * 2);
  for (let i = 0; i < idx.length; i++) {
    const f = Math.floor(i / 3), a = [0, 1, 2].map(c => Math.abs(n[f * 3 + c]));
    const p = [0, 1, 2].map(c => pos[idx[i] * 3 + c]), q = p.map((x, c) => (x - b.min[c]) / (b.longest || 1));
    P.set(p, i * 3);
    if (a[0] >= a[1] && a[0] >= a[2]) uv.set([n[f * 3] > 0 ? 1 - q[2] : q[2], q[1]], i * 2);
    else if (a[1] >= a[2]) uv.set([q[0], n[f * 3 + 1] > 0 ? 1 - q[2] : q[2]], i * 2);
    else uv.set([n[f * 3 + 2] > 0 ? q[0] : 1 - q[0], q[1]], i * 2);
  }
  return { pos: P, idx: Uint32Array.from({ length: idx.length }, (_, i) => i), uv };
}
