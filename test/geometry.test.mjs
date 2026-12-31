import test from 'node:test';
import assert from 'node:assert/strict';
import { analyse, remeshQuads, fillHoles, smooth, weld } from '../js/geometry.js';
import { segmentByShape, segmentByColour } from '../js/segment.js';
import { unwrap } from '../js/uv.js';
import { solidFromMask, reliefFromImage, visualHull, projectViews, maskFromImage } from '../js/shapes.js';

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol * Math.abs(b), `${msg}: ${a} vs ${b}`);
export function box(w = 1, h = 1, d = 1, o = [0, 0, 0]) {
  const pos = [], idx = [];
  for (let c = 0; c < 8; c++) pos.push(o[0] + (c & 1 ? w : -w) / 2, o[1] + (c & 2 ? h : -h) / 2, o[2] + (c & 4 ? d : -d) / 2);
  for (const [a, b, c, e] of [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]]) idx.push(a, b, c, a, c, e);
  return { pos: new Float32Array(pos), idx: new Uint32Array(idx) };
}
function sphere(r = 1, n = 48, o = [0, 0, 0]) {
  const pos = [], idx = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n * 2; i++) {
    const t = j / n * Math.PI, p = i / n * Math.PI;
    pos.push(o[0] + r * Math.sin(t) * Math.cos(p), o[1] + r * Math.cos(t), o[2] - r * Math.sin(t) * Math.sin(p));
  }
  const w = n * 2 + 1;
  for (let j = 0; j < n; j++) for (let i = 0; i < n * 2; i++) { const a = j * w + i; idx.push(a, a + w, a + w + 1, a, a + w + 1, a + 1); }
  return { pos: new Float32Array(pos), idx: new Uint32Array(idx) };
}
const join = (...ms) => { const pos = [], idx = []; for (const m of ms) { const o = pos.length / 3; for (const p of m.pos) pos.push(p); for (const i of m.idx) idx.push(i + o); } return { pos: new Float32Array(pos), idx: new Uint32Array(idx) }; };
const disc = (n = 200, r = 80) => { const m = new Uint8Array(n * n); for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) m[y * n + x] = Math.hypot(x - n / 2 + .5, y - n / 2 + .5) < r ? 1 : 0; return m; };

test('analyse: a cube is closed, with the right volume and area', () => {
  const m = box(2, 3, 4), s = analyse(m.pos, m.idx);
  assert.ok(s.watertight); near(s.volume, 24, 1e-6, 'volume'); near(s.surface, 52, 1e-6, 'area'); assert.equal(s.shells, 1);
});
test('fillHoles closes a cube with a missing side, facing outward', () => {
  const m = box(2, 2, 2), open = m.idx.slice(6);
  assert.equal(analyse(m.pos, open).openEdges, 4);
  const r = fillHoles(m.pos, open), s = analyse(r.pos, r.idx);
  assert.equal(r.holes, 1); assert.ok(s.watertight); near(s.volume, 8, 1e-6, 'volume');
});
test('quad remesh hits its budget, stays closed and keeps volume', () => {
  const m = sphere();
  for (const target of [600, 3000, 12000]) {
    const r = remeshQuads(m.pos, m.idx, target), s = analyse(r.pos, r.idx);
    near(r.idx.length / 6, target, 0.12, 'quads'); assert.equal(s.openEdges, 0); near(s.volume, 4 / 3 * Math.PI, 0.05, 'volume');
    assert.ok(r.face.every(f => f >= 0));
  }
});
test('quad remesh fuses overlapping shells', () => {
  const m = join(sphere(1, 24), sphere(1, 24, [1, 0, 0])), r = remeshQuads(m.pos, m.idx, 4000), s = analyse(r.pos, r.idx);
  assert.equal(s.shells, 1); near(s.volume, 2 * 4 / 3 * Math.PI - Math.PI * 5 / 12, 0.05, 'union volume');
});
test('smoothing does not collapse the model', () => {
  const s = sphere(), w = weld(s.pos, s.idx), p = smooth(w.pos, w.idx, 10);
  near(analyse(p, w.idx).volume, 4 / 3 * Math.PI, 0.03, 'volume');
});
test('segmentation separates shells and splits a dumbbell at the necks', () => {
  const two = join(box(), box(1, 1, 1, [3, 0, 0]));
  assert.equal(segmentByShape(two.pos, two.idx, 2).count, 2);
  const blob = join(sphere(1, 24, [-1.6, 0, 0]), sphere(1, 24, [1.6, 0, 0]), box(3, .5, .5)), one = remeshQuads(blob.pos, blob.idx, 6000);
  const { label, count } = segmentByShape(one.pos, one.idx, 3);
  assert.ok(count >= 2 && count <= 3);
  const side = [new Map(), new Map()];
  label.forEach((l, f) => { const x = one.pos[one.idx[f * 3] * 3]; if (Math.abs(x) > 1.2) { const m = side[x > 0 ? 1 : 0]; m.set(l, (m.get(l) || 0) + 1); } });
  const top = side.map(m => [...m].sort((a, b) => b[1] - a[1])[0]);
  assert.notEqual(top[0][0], top[1][0]);
});
test('colour segmentation finds the two colours', () => {
  const m = sphere(1, 20), c = new Float32Array(m.idx.length);
  for (let f = 0; f < m.idx.length / 3; f++) c.set(m.pos[m.idx[f * 3] * 3 + 1] > 0 ? [1, 0, 0] : [0, 0, 1], f * 3);
  assert.equal(segmentByColour(m.pos, m.idx, c, 2).count, 2);
});
test('unwrap: UVs in range, faces kept, no overlapping charts', () => {
  const m = sphere(1, 24), u = unwrap(m.pos, m.idx);
  assert.equal(u.idx.length, m.idx.length); assert.ok(u.uv.every(x => x >= 0 && x <= 1)); assert.ok(u.used > 0.3, `packing ${u.used}`);
  const R = 512, hit = new Uint8Array(R * R); let clash = 0, cells = 0;
  for (let f = 0; f < u.idx.length; f += 3) {
    const [a, b, c] = [0, 1, 2].map(k => [u.uv[u.idx[f + k] * 2] * R, u.uv[u.idx[f + k] * 2 + 1] * R]), d = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]);
    if (Math.abs(d) < 1e-9) continue;
    for (let y = Math.ceil(Math.min(a[1], b[1], c[1])); y <= Math.max(a[1], b[1], c[1]); y++) for (let x = Math.ceil(Math.min(a[0], b[0], c[0])); x <= Math.max(a[0], b[0], c[0]); x++) {
      const w1 = ((x - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (y - a[1])) / d, w2 = ((b[0] - a[0]) * (y - a[1]) - (x - a[0]) * (b[1] - a[1])) / d;
      if (w1 > 1e-6 && w2 > 1e-6 && w1 + w2 < 1 - 1e-6) { cells++; if (hit[y * R + x]++) clash++; }
    }
  }
  assert.ok(clash / cells < 0.002, `${clash}/${cells} overlap`);
});
test('inflating a disc gives a closed ball', () => {
  const r = solidFromMask(disc(), 200, 200, { mode: 'inflate', depth: 0.5, res: 96 }), s = analyse(r.pos, r.idx);
  assert.equal(s.openEdges, 0); assert.equal(s.shells, 1); near(s.bounds.size[2], 1, 0.12, 'depth'); near(s.volume, Math.PI / 6, 0.12, 'volume');
});
test('extruding a disc gives a cylinder', () => {
  const r = solidFromMask(disc(), 200, 200, { mode: 'extrude', depth: 0.3, res: 128 }), s = analyse(r.pos, r.idx);
  assert.equal(s.openEdges, 0); near(s.volume, Math.PI / 4 * 0.3, 0.06, 'volume');
});
test('relief is watertight with outward faces', () => {
  const w = 40, h = 30, data = new Uint8ClampedArray(w * h * 4).fill(255), r = reliefFromImage({ data, width: w, height: h }, { depth: .1, base: .05, res: 60 }), s = analyse(r.pos, r.idx);
  assert.ok(s.watertight); near(s.volume, .15 * .75, 1e-3, 'volume');
});
test('visual hull of three circles is the tricylinder; photos project onto it', () => {
  const v = { mask: disc(), w: 200, h: 200 }, r = visualHull({ front: v, left: v, top: v }, 96), s = analyse(r.pos, r.idx);
  assert.equal(s.openEdges, 0); near(s.volume, 8 * (2 - Math.SQRT2) / 8, 0.05, 'volume');
  const p = projectViews(r.pos, r.idx, r.size, { front: { x: 0, y: 0, w: .5, h: 1 }, left: { x: .5, y: 0, w: .5, h: 1 } });
  assert.equal(analyse(p.pos, p.idx).openEdges, 0); assert.ok(p.uv.every(x => x >= 0 && x <= 1));
});
test('mask: plain backgrounds are removed, holes in colour are kept', () => {
  const n = 60, d = new Uint8ClampedArray(n * n * 4).fill(255), m = disc(n, 20);
  m.forEach((on, i) => { if (on) d.set([200, 30, 30, 255], i * 4); });
  d.set([255, 255, 255, 255], (30 * n + 30) * 4);
  const got = maskFromImage({ data: d, width: n, height: n });
  assert.equal(got.reduce((a, b) => a + b), m.reduce((a, b) => a + b)); assert.equal(got[30 * n + 30], 1);
});

test('a sideways top picture is recognised, an upright or square one is left alone', async () => {
  const { topIsSideways } = await import('../js/shapes.js'), front = { w: 150, h: 100 }, side = { w: 300, h: 100 };
  assert.equal(topIsSideways(front, side, { w: 300, h: 150 }), true);
  assert.equal(topIsSideways(front, side, { w: 150, h: 300 }), false);
  assert.equal(topIsSideways({ w: 100, h: 100 }, { w: 103, h: 100 }, { w: 103, h: 100 }), false);
});

test('mirrors in the top picture are trimmed, real side features are kept', async () => {
  const { trimTop } = await import('../js/shapes.js');
  const draw = (w, h, rects) => { const mask = new Uint8Array(w * h); for (const [x, y, a, b] of rects) for (let j = y; j < y + b; j++) mask.fill(1, j * w + x, j * w + x + a); return { mask, w, h }; };
  const front = draw(200, 200, [[20, 40, 160, 120]]), left = draw(400, 200, [[20, 40, 360, 120]]);
  const has = (m, x, y) => m[y * 200 + x];
  const mirrors = trimTop({ front, left, top: draw(200, 400, [[20, 20, 160, 360], [8, 150, 12, 10], [180, 150, 12, 10]]) });
  assert.equal(has(mirrors, 12, 155), 0); assert.equal(has(mirrors, 187, 155), 0); assert.equal(has(mirrors, 21, 21), 1); assert.equal(has(mirrors, 100, 200), 1);
  // Thin wings: the front picture shows they are flat, so they stay.
  const plane = trimTop({ front: draw(200, 200, [[80, 40, 40, 120], [10, 95, 180, 8]]), left, top: draw(200, 400, [[80, 20, 40, 360], [10, 198, 180, 3]]) });
  assert.equal(has(plane, 15, 199), 1); assert.equal(has(plane, 185, 199), 1);
});
