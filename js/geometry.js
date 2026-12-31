// Pure mesh maths. No three.js, no DOM: everything here runs in node tests.
// A "mesh" is { pos: Float32Array(3n), idx: Uint32Array(3f) }.
// Quad meshes store each quad as two consecutive triangles (a,b,c)(a,c,d).

export function bounds(pos) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i += 3)
    for (let a = 0; a < 3; a++) {
      const v = pos[i + a];
      if (v < min[a]) min[a] = v;
      if (v > max[a]) max[a] = v;
    }
  if (!pos.length) return { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0], longest: 0 };
  const size = max.map((m, a) => m - min[a]);
  return { min, max, size, longest: Math.max(...size) };
}

// Merge vertices that share a position. Face order and count are preserved.
export function weld(pos, idx, tol = 1e-5) {
  const b = bounds(pos), q = 1 / Math.max(b.longest * tol, 1e-12);
  const n = pos.length / 3, map = new Uint32Array(n), out = [], seen = new Map();
  for (let i = 0; i < n; i++) {
    const key = Math.round((pos[i * 3] - b.min[0]) * q) + ',' +
      Math.round((pos[i * 3 + 1] - b.min[1]) * q) + ',' + Math.round((pos[i * 3 + 2] - b.min[2]) * q);
    let id = seen.get(key);
    if (id === undefined) {
      id = out.length / 3;
      seen.set(key, id);
      out.push(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
    }
    map[i] = id;
  }
  return { pos: new Float32Array(out), idx: Uint32Array.from(idx, i => map[i]), map };
}

export function faceNormals(pos, idx) {
  const n = new Float32Array(idx.length), area = new Float32Array(idx.length / 3);
  for (let f = 0; f < area.length; f++) {
    const a = idx[f * 3] * 3, b = idx[f * 3 + 1] * 3, c = idx[f * 3 + 2] * 3;
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx, l = Math.hypot(x, y, z);
    area[f] = l / 2;
    if (l > 0) { n[f * 3] = x / l; n[f * 3 + 1] = y / l; n[f * 3 + 2] = z / l; }
  }
  return { n, area };
}

const degenerate = (idx, f) =>
  idx[f * 3] === idx[f * 3 + 1] || idx[f * 3 + 1] === idx[f * 3 + 2] || idx[f * 3] === idx[f * 3 + 2];

// Faces across each edge, on a welded mesh: nb[f*3+e] = neighbour over edge e, or -1.
export function faceNeighbours(idx, nVerts) {
  const nb = new Int32Array(idx.length).fill(-1), open = new Map();
  for (let f = 0; f < idx.length / 3; f++) {
    if (degenerate(idx, f)) continue;
    for (let e = 0; e < 3; e++) {
      const a = idx[f * 3 + e], b = idx[f * 3 + (e + 1) % 3];
      const key = a < b ? a * nVerts + b : b * nVerts + a, other = open.get(key);
      if (other === undefined) open.set(key, f * 3 + e);
      else { nb[f * 3 + e] = Math.floor(other / 3); nb[other] = f; open.delete(key); }
    }
  }
  return nb;
}

export function shells(idx, nVerts) {
  const parent = new Uint32Array(nVerts).map((_, i) => i);
  const find = i => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
  for (let i = 0; i < idx.length; i += 3) {
    const a = find(idx[i]);
    parent[find(idx[i + 1])] = a;
    parent[find(idx[i + 2])] = a;
  }
  const ids = new Map(), label = new Int32Array(idx.length / 3);
  for (let f = 0; f < label.length; f++) {
    const r = find(idx[f * 3]);
    if (!ids.has(r)) ids.set(r, ids.size);
    label[f] = ids.get(r);
  }
  return { label, count: ids.size };
}

export function analyse(pos, idx) {
  const w = weld(pos, idx), nv = w.pos.length / 3, F = idx.length / 3;
  const { area } = faceNormals(w.pos, w.idx);
  const keys = new Float64Array(F * 3);
  let k = 0, volume = 0, surface = 0;
  for (let f = 0; f < F; f++) {
    surface += area[f];
    if (degenerate(w.idx, f)) continue;
    const [a, b, c] = [w.idx[f * 3], w.idx[f * 3 + 1], w.idx[f * 3 + 2]], p = w.pos;
    for (const [i, j] of [[a, b], [b, c], [c, a]]) keys[k++] = i < j ? i * nv + j : j * nv + i;
    const A = a * 3, B = b * 3, C = c * 3;
    volume += (p[A] * (p[B + 1] * p[C + 2] - p[B + 2] * p[C + 1]) - p[A + 1] * (p[B] * p[C + 2] - p[B + 2] * p[C]) +
      p[A + 2] * (p[B] * p[C + 1] - p[B + 1] * p[C])) / 6;
  }
  const s = keys.subarray(0, k).sort();
  let openEdges = 0, nonManifold = 0;
  for (let i = 0; i < k;) {
    let j = i;
    while (j < k && s[j] === s[i]) j++;
    if (j - i === 1) openEdges++; else if (j - i > 2) nonManifold++;
    i = j;
  }
  return { faces: F, vertices: nv, openEdges, nonManifold, watertight: F > 0 && openEdges === 0,
    volume, surface, shells: shells(w.idx, nv).count, bounds: bounds(pos) };
}

// Close boundary loops with a fan around the loop centre ("quick cap").
// Returns the extra vertices/faces appended to a welded copy.
export function fillHoles(pos, idx) {
  const w = weld(pos, idx), nv = w.pos.length / 3, half = new Set();
  for (let f = 0; f < idx.length / 3; f++) {
    if (degenerate(w.idx, f)) continue;
    for (let e = 0; e < 3; e++) half.add(w.idx[f * 3 + e] * nv + w.idx[f * 3 + (e + 1) % 3]);
  }
  const next = new Map();
  for (const h of half) {
    const a = Math.floor(h / nv), b = h % nv;
    if (!half.has(b * nv + a)) { if (!next.has(b)) next.set(b, []); next.get(b).push(a); }
  }
  const P = Array.from(w.pos), I = Array.from(w.idx).filter((_, i, all) => {
    const f = i - i % 3; return all[f] !== all[f + 1] && all[f + 1] !== all[f + 2] && all[f] !== all[f + 2];
  });
  const base = I.length / 3;
  let holes = 0;
  for (const start of [...next.keys()]) {
    while (next.get(start)?.length) {
      const loop = [start];
      let v = next.get(start).pop();
      while (v !== start && v !== undefined) { loop.push(v); v = next.get(v)?.pop(); }
      if (v === undefined || loop.length < 3) continue;
      holes++;
      if (loop.length === 3) { I.push(...loop); continue; }
      const c = [0, 0, 0], ci = P.length / 3;
      for (const l of loop) for (let a = 0; a < 3; a++) c[a] += P[l * 3 + a] / loop.length;
      P.push(...c);
      loop.forEach((l, i) => I.push(l, loop[(i + 1) % loop.length], ci));
    }
  }
  return { pos: new Float32Array(P), idx: new Uint32Array(I), holes, base, map: w.map };
}

// Naive surface nets. field > 0 is inside; the outer layer of the grid must be outside.
export function surfaceNets(field, [nx, ny, nz], origin, h) {
  const at = (i, j, k) => i + nx * (j + ny * k);
  const cell = new Int32Array(nx * ny * nz).fill(-1), pos = [], idx = [];
  const corner = [];
  for (let c = 0; c < 8; c++) corner.push([c & 1, (c >> 1) & 1, (c >> 2) & 1]);
  const off = corner.map(([x, y, z]) => at(x, y, z)), edges = [];
  for (let a = 0; a < 8; a++) for (const bit of [1, 2, 4]) if (!(a & bit)) edges.push([a, a | bit]);
  for (let k = 0; k < nz - 1; k++) for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
    const o = at(i, j, k);
    let mask = 0;
    for (let c = 0; c < 8; c++) if (field[o + off[c]] > 0) mask |= 1 << c;
    if (mask === 0 || mask === 255) continue;
    let x = 0, y = 0, z = 0, n = 0;
    for (const [a, b] of edges) {
      if (((mask >> a) & 1) === ((mask >> b) & 1)) continue;
      const fa = field[o + off[a]], fb = field[o + off[b]], t = fa / (fa - fb);
      x += corner[a][0] + t * (corner[b][0] - corner[a][0]);
      y += corner[a][1] + t * (corner[b][1] - corner[a][1]);
      z += corner[a][2] + t * (corner[b][2] - corner[a][2]);
      n++;
    }
    cell[o] = pos.length / 3;
    pos.push(origin[0] + (i + x / n) * h, origin[1] + (j + y / n) * h, origin[2] + (k + z / n) * h);
  }
  const step = [1, nx, nx * ny];
  for (let k = 1; k < nz - 1; k++) for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
    const o = at(i, j, k), inside = field[o] > 0;
    for (let a = 0; a < 3; a++) {
      if (inside === field[o + step[a]] > 0) continue;
      const u = step[(a + 1) % 3], v = step[(a + 2) % 3];
      const q = [cell[o - u - v], cell[o - v], cell[o], cell[o - u]];
      if (!inside) q.reverse();
      idx.push(q[0], q[1], q[2], q[0], q[2], q[3]);
    }
  }
  return { pos: new Float32Array(pos), idx: new Uint32Array(idx) };
}

// Squared distance from p to triangle abc, writing the closest barycentric into out.
export function closestOnTriangle(px, py, pz, pos, a, b, c, out) {
  a *= 3; b *= 3; c *= 3;
  const ax = pos[a], ay = pos[a + 1], az = pos[a + 2];
  const abx = pos[b] - ax, aby = pos[b + 1] - ay, abz = pos[b + 2] - az;
  const acx = pos[c] - ax, acy = pos[c + 1] - ay, acz = pos[c + 2] - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  let v = 0, w = 0;
  if (!(d1 <= 0 && d2 <= 0)) {
    const ab2 = abx * abx + aby * aby + abz * abz, ac2 = acx * acx + acy * acy + acz * acz;
    const abac = abx * acx + aby * acy + abz * acz;
    const d3 = d1 - ab2, d4 = d2 - abac, d5 = d1 - abac, d6 = d2 - ac2;
    const vc = d1 * d4 - d3 * d2, vb = d5 * d2 - d1 * d6, va = d3 * d6 - d5 * d4;
    if (d3 >= 0 && d4 <= d3) v = 1;
    else if (vc <= 0 && d1 >= 0 && d3 <= 0) v = d1 / (d1 - d3);
    else if (d6 >= 0 && d5 <= d6) w = 1;
    else if (vb <= 0 && d2 >= 0 && d6 <= 0) w = d2 / (d2 - d6);
    else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { w = (d4 - d3) / (d4 - d3 + d5 - d6); v = 1 - w; }
    else { const s = va + vb + vc; if (s > 0) { v = vb / s; w = vc / s; } }
  }
  if (out) { out[0] = 1 - v - w; out[1] = v; out[2] = w; }
  const dx = apx - abx * v - acx * w, dy = apy - aby * v - acy * w, dz = apz - abz * v - acz * w;
  return dx * dx + dy * dy + dz * dz;
}

// Signed distance grid (narrow band) of any triangle mesh. Inside/outside comes from
// winding numbers counted along the three axes, taking a majority vote so small holes
// do not leak. Open sheets with no inside get a thin shell instead.
export function meshToField(pos, idx, res) {
  const b = bounds(pos), h = b.longest / res, pad = 3;
  const origin = b.min.map(m => m - pad * h);
  const dims = b.size.map(s => Math.ceil(s / h) + 2 * pad + 1);
  const [nx, ny, nz] = dims, N = nx * ny * nz, step = [1, nx, nx * ny];
  const dist = new Float32Array(N).fill(4 * h * h), near = new Int32Array(N).fill(-1);
  const F = idx.length / 3, votes = new Uint8Array(N), band = 1.8 * h;
  for (let f = 0; f < F; f++) {
    const t = [idx[f * 3], idx[f * 3 + 1], idx[f * 3 + 2]], lo = [], hi = [];
    for (let a = 0; a < 3; a++) {
      const p = t.map(v => pos[v * 3 + a]);
      lo[a] = Math.max(0, Math.ceil((Math.min(...p) - band - origin[a]) / h));
      hi[a] = Math.min(dims[a] - 1, Math.floor((Math.max(...p) + band - origin[a]) / h));
    }
    const A = t[0] * 3, B = t[1] * 3, C = t[2] * 3;
    const ux = pos[B] - pos[A], uy = pos[B + 1] - pos[A + 1], uz = pos[B + 2] - pos[A + 2];
    const vx = pos[C] - pos[A], vy = pos[C + 1] - pos[A + 1], vz = pos[C + 2] - pos[A + 2];
    let mx = uy * vz - uz * vy, my = uz * vx - ux * vz, mz = ux * vy - uy * vx;
    const l = Math.hypot(mx, my, mz);
    if (l > 0) { mx /= l; my /= l; mz /= l; }
    for (let k = lo[2]; k <= hi[2]; k++) for (let j = lo[1]; j <= hi[1]; j++) for (let i = lo[0]; i <= hi[0]; i++) {
      const x = origin[0] + i * h, y = origin[1] + j * h, z = origin[2] + k * h;
      if (l > 0 && Math.abs((x - pos[A]) * mx + (y - pos[A + 1]) * my + (z - pos[A + 2]) * mz) > band) continue;
      const o = i + nx * (j + ny * k), d = closestOnTriangle(x, y, z, pos, t[0], t[1], t[2]);
      if (d < dist[o]) { dist[o] = d; near[o] = f; }
    }
  }
  for (let a = 0; a < 3; a++) {
    const u = (a + 1) % 3, v = (a + 2) % 3, wind = new Int16Array(N);
    // A tiny offset keeps rays off shared edges and vertices.
    const ju = origin[u] + h * 1.37e-4, jv = origin[v] + h * 2.91e-4;
    for (let f = 0; f < F; f++) {
      const p = [0, 1, 2].map(c => idx[f * 3 + c] * 3);
      const U = p.map(q => (pos[q + u] - ju) / h), V = p.map(q => (pos[q + v] - jv) / h);
      const det = (U[1] - U[0]) * (V[2] - V[0]) - (U[2] - U[0]) * (V[1] - V[0]);
      if (det === 0) continue;
      const i0 = Math.max(0, Math.ceil(Math.min(...U))), i1 = Math.min(dims[u] - 1, Math.floor(Math.max(...U)));
      const j0 = Math.max(0, Math.ceil(Math.min(...V))), j1 = Math.min(dims[v] - 1, Math.floor(Math.max(...V)));
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const w1 = ((i - U[0]) * (V[2] - V[0]) - (U[2] - U[0]) * (j - V[0])) / det;
        const w2 = ((U[1] - U[0]) * (j - V[0]) - (i - U[0]) * (V[1] - V[0])) / det;
        if (w1 < 0 || w2 < 0 || w1 + w2 > 1) continue;
        const d = (pos[p[0] + a] * (1 - w1 - w2) + pos[p[1] + a] * w1 + pos[p[2] + a] * w2 - origin[a]) / h;
        const g = Math.max(0, Math.ceil(d));
        if (g < dims[a]) wind[i * step[u] + j * step[v] + g * step[a]] += det > 0 ? 1 : -1;
      }
    }
    for (let j = 0; j < dims[v]; j++) for (let i = 0; i < dims[u]; i++) {
      let s = 0, o = i * step[u] + j * step[v];
      for (let g = 0; g < dims[a]; g++, o += step[a]) { s += wind[o]; if (s !== 0) votes[o]++; }
      // A ray that never returns to zero leaked through a hole: discard its votes.
      if (s !== 0) { o = i * step[u] + j * step[v]; let r = 0; for (let g = 0; g < dims[a]; g++, o += step[a]) { r += wind[o]; if (r !== 0) votes[o]--; } }
    }
  }
  const field = new Float32Array(N);
  let inside = 0, touched = 0;
  for (let o = 0; o < N; o++) {
    const d = Math.sqrt(dist[o]), isIn = votes[o] >= 2;
    if (isIn) inside++;
    if (near[o] >= 0) touched++;
    field[o] = isIn ? d : -d;
  }
  const shell = inside < touched * 0.02;
  if (shell) for (let o = 0; o < N; o++) field[o] = 0.9 * h - Math.sqrt(dist[o]);
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++)
    if (!i || !j || !k || i === nx - 1 || j === ny - 1 || k === nz - 1) field[i + nx * (j + ny * k)] = -h;
  // Exact zeros would make a degenerate cell.
  for (let o = 0; o < N; o++) if (field[o] === 0) field[o] = 1e-6 * h;
  return { field, dims, origin, h, near, shell };
}

// Voxel remesh to an all-quad mesh close to `target` quads.
// Returns, per new vertex, the source face and barycentric it came from.
export function remeshQuads(pos, idx, target, maxRes = 220) {
  let surface = 0;
  for (const a of faceNormals(pos, idx).area) surface += a;
  const longest = bounds(pos).longest;
  let res = Math.min(maxRes, Math.max(8, longest / Math.sqrt(surface * 1.4 / target))), out, grid;
  for (let pass = 0; pass < 4; pass++) {
    grid = meshToField(pos, idx, res);
    out = surfaceNets(grid.field, grid.dims, grid.origin, grid.h);
    const ratio = target / Math.max(1, out.idx.length / 6);
    if (Math.abs(ratio - 1) < 0.08 || (res >= maxRes && ratio > 1)) break;
    res = Math.min(maxRes, Math.max(6, res * Math.sqrt(ratio)));
  }
  const nv = out.pos.length / 3, face = new Int32Array(nv).fill(-1), bary = new Float32Array(nv * 3), t = [0, 0, 0];
  const [nx, ny] = grid.dims;
  for (let v = 0; v < nv; v++) {
    const p = [out.pos[v * 3], out.pos[v * 3 + 1], out.pos[v * 3 + 2]];
    const [i, j, k] = p.map((x, a) => Math.floor((x - grid.origin[a]) / grid.h));
    let best = Infinity;
    for (let c = 0; c < 8; c++) {
      const f = grid.near[i + (c & 1) + nx * (j + ((c >> 1) & 1) + ny * (k + (c >> 2)))];
      if (f === undefined || f < 0) continue;
      const d = closestOnTriangle(p[0], p[1], p[2], pos, idx[f * 3], idx[f * 3 + 1], idx[f * 3 + 2], t);
      if (d < best) { best = d; face[v] = f; bary.set(t, v * 3); }
    }
  }
  return { ...out, face, bary, res: Math.round(res), shell: grid.shell };
}

// Taubin smoothing: relaxes bumps without shrinking the model. Welded input.
export function smooth(pos, idx, rounds) {
  const n = pos.length / 3, p = Float32Array.from(pos), sum = new Float32Array(n * 3), cnt = new Uint32Array(n);
  for (let r = 0; r < rounds * 2; r++) {
    const k = r % 2 ? -0.53 : 0.5;
    sum.fill(0); cnt.fill(0);
    for (let i = 0; i < idx.length; i++) {
      const a = idx[i], b = idx[i - i % 3 + (i + 1) % 3];
      for (let c = 0; c < 3; c++) { sum[a * 3 + c] += p[b * 3 + c]; sum[b * 3 + c] += p[a * 3 + c]; }
      cnt[a]++; cnt[b]++;
    }
    for (let v = 0; v < n; v++) if (cnt[v])
      for (let c = 0; c < 3; c++) p[v * 3 + c] += k * (sum[v * 3 + c] / cnt[v] - p[v * 3 + c]);
  }
  return p;
}
