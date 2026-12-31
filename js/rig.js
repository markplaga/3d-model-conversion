// Auto-rigging and built-in motions. The model must stand on Y facing +Z.
import { THREE } from '../vendor/lib.js';
import { weld, bounds } from './geometry.js';
import { parts, flatten, makePart } from './model.js';

const V = (x, y, z) => new THREE.Vector3(x, y, z), lerp = (a, b, t) => a.clone().lerp(b, t);

// First guess at joint positions from the outline. Users can drag them afterwards.
export function guessJoints(root, kind) {
  const { pos } = flatten(parts(root, { hidden: true })), b = bounds(pos), [W, H, D] = b.size, y = f => b.min[1] + f * H;
  const cx = (b.min[0] + b.max[0]) / 2, cz = (b.min[2] + b.max[2]) / 2;
  const mean = (test, fallback) => { const s = V(0, 0, 0); let n = 0; for (let i = 0; i < pos.length; i += 3) if (test(pos[i], pos[i + 1], pos[i + 2])) { s.x += pos[i]; s.y += pos[i + 1]; s.z += pos[i + 2]; n++; } return n ? s.divideScalar(n) : fallback; };
  const J = [], add = (name, parent, p) => J.push({ name, parent, p });
  if (kind === 'humanoid') {
    const body = mean((x, yy) => yy > y(0.5) && yy < y(0.7) && Math.abs(x - cx) < W * 0.2, V(cx, y(.6), cz)), mz = body.z;
    add('Hips', null, V(cx, y(.52), mz)); add('Spine', 'Hips', V(cx, y(.6), mz)); add('Chest', 'Spine', V(cx, y(.7), mz));
    add('Neck', 'Chest', V(cx, y(.82), mz)); add('Head', 'Neck', V(cx, y(.87), mz)); add('HeadTop', 'Head', V(cx, y(1), mz));
    for (const [side, s] of [['Left', 1], ['Right', -1]]) {
      const reach = s > 0 ? b.max[0] - cx : cx - b.min[0];
      const hand = mean(x => (x - cx) * s > reach * 0.93, V(cx + s * reach, y(.6), mz));
      // With arms held out, follow the arm's own line back to the shoulder.
      const sx = Math.min(H * 0.11, reach * 0.42), mid = reach > H * .25 && mean((x, yy) => Math.abs((x - cx) * s - reach * .62) < reach * .06 && yy > y(.45), null);
      const slope = mid ? (mid.y - hand.y) / ((hand.x - mid.x) * s || 1) : 0, sy = mid ? THREE.MathUtils.clamp(mid.y + slope * ((mid.x - cx) * s - sx), y(.66), y(.84)) : y(.79);
      const sh = V(cx + s * sx, sy, mid ? mid.z : mz), foot = mean((x, yy) => yy < y(.06) && (x - cx) * s > 0, V(cx + s * H * .06, y(.03), mz));
      add(`${side}Arm`, 'Chest', sh); add(`${side}ForeArm`, `${side}Arm`, lerp(sh, hand, .5)); add(`${side}Hand`, `${side}ForeArm`, lerp(sh, hand, .92));
      const hip = V(cx + s * Math.min(H * .06, Math.abs(foot.x - cx) || H * .06), y(.49), mz), ank = V(foot.x, y(.06), mz);
      add(`${side}UpLeg`, 'Hips', hip); add(`${side}Leg`, `${side}UpLeg`, lerp(hip, ank, .5)); add(`${side}Foot`, `${side}Leg`, ank); add(`${side}Toe`, `${side}Foot`, V(foot.x, y(.02), Math.max(foot.z, mz + H * .06)));
    }
  } else {
    const z = f => b.min[2] + f * D, back = y(.68);
    const headAt = mean((x, yy, zz) => zz > z(.88), V(cx, y(.85), z(.92)));
    add('Hips', null, V(cx, back, z(.25))); add('Spine', 'Hips', V(cx, back, z(.45))); add('Chest', 'Spine', V(cx, back, z(.65)));
    add('Neck', 'Chest', V(cx, y(.75), z(.75))); add('Head', 'Neck', V(cx, headAt.y, z(.85))); add('HeadTop', 'Head', V(cx, headAt.y, z(1)));
    add('Tail', 'Hips', V(cx, back, z(.15))); add('TailEnd', 'Tail', V(cx, back, z(0)));
    for (const [side, s] of [['Left', 1], ['Right', -1]]) for (const [end, f, p] of [['Front', .7, 'Chest'], ['Back', .22, 'Hips']]) {
      const foot = mean((x, yy, zz) => yy < y(.08) && (x - cx) * s > 0 && (end === 'Front') === (zz > cz), V(cx + s * W * .25, y(.03), z(f)));
      const top = V(foot.x, y(.52), foot.z);
      add(`${side}${end}Leg`, p, top); add(`${side}${end}Shin`, `${side}${end}Leg`, lerp(top, foot, .5)); add(`${side}${end}Foot`, `${side}${end}Shin`, V(foot.x, y(.03), foot.z));
    }
  }
  return J;
}

const END = /(HeadTop|Toe|TailEnd)$/;
const boneName = (n, kind) => kind === 'humanoid' ? 'mixamorig' + ({ Chest: 'Spine1', HeadTop: 'HeadTop_End', LeftToe: 'LeftToeBase', RightToe: 'RightToeBase' }[n] || n) : n;

export function bind(root, joints, kind) {
  const list = parts(root, { hidden: true }), flat = flatten(list), w = weld(flat.pos, flat.idx), nv = w.pos.length / 3;
  const ix = new Map(joints.map((j, i) => [j.name, i])), segs = [];
  joints.forEach((j, i) => { for (const k of joints) if (k.parent === j.name) segs.push([i, j.p, k.p]); if (/Hand$|Foot$/.test(j.name) && !joints.some(k => k.parent === j.name)) segs.push([i, j.p, j.p]); });
  // Shoulder and hip links belong to the torso; keep them from owning the limbs.
  const nb = joints.length, W = new Float32Array(nv * nb), p = V(0, 0, 0), line = new THREE.Line3(), q = V(0, 0, 0), size = bounds(w.pos).longest;
  for (let v = 0; v < nv; v++) {
    p.fromArray(w.pos, v * 3); let sum = 0;
    const d = new Float32Array(nb).fill(Infinity);
    for (const [i, a, b] of segs) { line.set(a, b).closestPointToPoint(p, true, q); d[i] = Math.min(d[i], q.distanceTo(p)); }
    for (let i = 0; i < nb; i++) if (d[i] < Infinity) { const x = 1 / (d[i] / size + 0.004) ** 5; W[v * nb + i] = x; sum += x; }
    for (let i = 0; i < nb; i++) W[v * nb + i] /= sum;
  }
  for (let r = 0; r < 4; r++) {
    const S = W.slice(), c = new Float32Array(nv).fill(1);
    for (let i = 0; i < w.idx.length; i++) {
      const a = w.idx[i], b = w.idx[i - i % 3 + (i + 1) % 3];
      for (let k = 0; k < nb; k++) { S[a * nb + k] += W[b * nb + k]; S[b * nb + k] += W[a * nb + k]; }
      c[a]++; c[b]++;
    }
    for (let v = 0; v < nv; v++) for (let k = 0; k < nb; k++) W[v * nb + k] = S[v * nb + k] / c[v];
  }
  const bones = joints.map(j => { const b = new THREE.Bone(); b.name = boneName(j.name, kind); return b; });
  joints.forEach((j, i) => { const par = j.parent ? ix.get(j.parent) : -1; bones[i].position.copy(j.p); if (par >= 0) { bones[i].position.sub(joints[par].p); bones[par].add(bones[i]); } });
  const out = new THREE.Group(), rig = new THREE.Group(); rig.name = 'Armature'; out.add(rig); rig.add(bones[0]); out.updateMatrixWorld(true);
  const skeleton = new THREE.Skeleton(bones); let at = 0;
  for (const s of list) {
    const m = makePart(s, s.material.clone(), s.name, s.quads), n = s.pos.length / 3, si = new Uint16Array(n * 4), sw = new Float32Array(n * 4);
    for (let v = 0; v < n; v++) {
      const row = w.map[at + v] * nb, top = [...Array(nb).keys()].sort((a, b) => W[row + b] - W[row + a]).slice(0, 4), t = top.reduce((x, k) => x + W[row + k], 0);
      top.forEach((k, c) => { si[v * 4 + c] = k; sw[v * 4 + c] = W[row + k] / t; });
    }
    at += n;
    m.geometry.setAttribute('skinIndex', new THREE.BufferAttribute(si, 4)); m.geometry.setAttribute('skinWeight', new THREE.BufferAttribute(sw, 4));
    const sk = new THREE.SkinnedMesh(m.geometry, m.material); sk.name = s.name; sk.userData = m.userData; sk.frustumCulled = false;
    rig.add(sk); sk.bind(skeleton, new THREE.Matrix4());
  }
  out.userData.rigged = true; out.userData.kind = kind;
  out.animations = (kind === 'humanoid' ? HUMAN : ANIMAL).map(m => bake(m, joints, bones, kind));
  return out;
}

// Motions give world-space rotations per joint; unspecified joints follow their parent.
const rx = a => new THREE.Quaternion().setFromAxisAngle(V(1, 0, 0), a), ry = a => new THREE.Quaternion().setFromAxisAngle(V(0, 1, 0), a), rz = a => new THREE.Quaternion().setFromAxisAngle(V(0, 0, 1), a);
const mul = (...q) => q.reduce((a, b) => a.clone().multiply(b));
const TAU = Math.PI * 2, sin = Math.sin, cos = Math.cos;

function gait(p, { leg, knee, arm, elbow, lean, bob, out = 0.1 }) {
  const r = {};
  for (const [s, o, side] of [['Left', 0, 1], ['Right', Math.PI, -1]]) {
    const a = p + o;
    r[s + 'UpLeg'] = rx(-leg * sin(a)); r[s + 'Leg'] = rx(-leg * sin(a) + knee * Math.max(0, cos(a)) + knee * .12);
    r[s + 'Foot'] = rx(-leg * .4 * sin(a) + knee * .3 * Math.max(0, cos(a)));
    r[s + 'Arm'] = { dir: V(side * out, -1, arm * -sin(a)) }; r[s + 'ForeArm'] = { dir: V(side * out * .6, -cos(elbow), arm * -sin(a) + sin(elbow)) };
  }
  r.Hips = ry(.08 * sin(p)); r.Spine = mul(ry(-.06 * sin(p)), rx(lean)); r.Chest = mul(ry(-.14 * sin(p)), rx(lean)); r.Head = rx(0);
  return { r, y: bob * cos(2 * p) };
}
const rest = (sway = 0) => ({ LeftArm: { dir: V(.2, -1, sway) }, RightArm: { dir: V(-.2, -1, sway) }, LeftForeArm: { dir: V(.12, -1, .15 + sway) }, RightForeArm: { dir: V(-.12, -1, .15 + sway) } });
const HUMAN = [
  { name: 'Idle', time: 3, f: p => ({ r: { ...rest(.03 * sin(p)), Chest: rx(.025 * sin(p)), Head: mul(ry(.12 * sin(p)), rx(0)) } }) },
  { name: 'Walk', time: 1.1, f: p => gait(p, { leg: .5, knee: .75, arm: .45, elbow: .25, lean: .04, bob: .008 }) },
  { name: 'Run', time: .7, f: p => gait(p, { leg: .85, knee: 1.5, arm: .9, elbow: 1.5, lean: .22, bob: .022 }) },
  { name: 'Wave', time: 1.6, f: p => ({ r: { ...rest(), RightArm: { dir: V(-1, .55, .1) }, RightForeArm: { dir: V(-.15 - .5 * sin(p * 2), 1, .1) }, Head: rz(.08 * sin(p)), Chest: rz(-.03) } }) },
  { name: 'Jump', time: 1.4, f: p => {
    const t = p / TAU, crouch = Math.max(0, 1 - Math.abs(t - .18) / .18) + Math.max(0, 1 - Math.abs(t - .84) / .14), air = t > .32 && t < .74 ? sin((t - .32) / .42 * Math.PI) : 0, r = {};
    for (const [s, k] of [['Left', 1], ['Right', -1]]) { r[s + 'UpLeg'] = rx(-.9 * crouch - .25 * air); r[s + 'Leg'] = rx(.9 * crouch + .35 * air); r[s + 'Foot'] = rx(.6 * air); r[s + 'Arm'] = { dir: V(k * .35, -1 + 1.9 * air, .1 - .8 * crouch + .3 * air) }; }
    r.Spine = rx(.4 * crouch); r.Chest = rx(.5 * crouch); r.Head = rx(.1 * crouch);
    return { r, y: .2 * air - .09 * crouch };
  } },
  { name: 'Dance', time: 1.9, f: p => {
    const s = sin(p), c = cos(2 * p);
    return { r: { Hips: mul(ry(.3 * s), rz(.12 * s)), Spine: rz(-.08 * s), Chest: mul(ry(-.25 * s), rz(-.14 * s)), Head: rz(.12 * s), LeftUpLeg: rx(-.25 * Math.max(0, s)), LeftLeg: rx(.35 * Math.max(0, s)), RightUpLeg: rx(-.25 * Math.max(0, -s)), RightLeg: rx(.35 * Math.max(0, -s)), LeftFoot: rx(0), RightFoot: rx(0),
      LeftArm: { dir: V(1, .1 + .6 * s, .2) }, LeftForeArm: { dir: V(.3, 1, .3 + .2 * c) }, RightArm: { dir: V(-1, .1 - .6 * s, .2) }, RightForeArm: { dir: V(-.3, 1, .3 + .2 * c) } }, y: -.02 + .015 * c };
  } },
];
const trot = (p, a, k) => {
  const r = {};
  for (const [n, o] of [['LeftFront', 0], ['RightBack', .3], ['RightFront', Math.PI], ['LeftBack', Math.PI + .3]]) { r[n + 'Leg'] = rx(-a * sin(p + o)); r[n + 'Shin'] = rx(-a * sin(p + o) + k * Math.max(0, cos(p + o))); r[n + 'Foot'] = rx(0); }
  r.Head = rx(.06 * sin(2 * p)); r.Tail = ry(.35 * sin(p)); return { r, y: .01 * cos(2 * p) };
};
const ANIMAL = [
  { name: 'Idle', time: 3, f: p => ({ r: { Head: mul(ry(.25 * sin(p)), rx(.05 * sin(2 * p))), Tail: ry(.5 * sin(2 * p)), Chest: rx(.015 * sin(p)) } }) },
  { name: 'Walk', time: 1.2, f: p => trot(p, .42, .6) },
  { name: 'Run', time: .6, f: p => { const m = trot(p, .75, 1.1); m.r.Hips = rx(.08 * sin(p)); m.r.Chest = rx(-.08 * sin(p)); m.y = .03 * cos(p); return m; } },
];

function bake(motion, joints, bones, kind) {
  const N = 32, H = Math.max(...joints.map(j => j.p.y)) - Math.min(...joints.map(j => j.p.y)), times = [], rot = joints.map(() => []), move = [];
  const by = new Map(joints.map((j, i) => [j.name, i])), dirs = joints.map(j => { const c = joints.find(k => k.parent === j.name); return c ? c.p.clone().sub(j.p).normalize() : V(0, -1, 0); });
  for (let s = 0; s <= N; s++) {
    times.push(s / N * motion.time);
    const { r, y = 0 } = motion.f(s / N * TAU), world = [];
    joints.forEach((j, i) => {
      const par = j.parent ? world[by.get(j.parent)] : new THREE.Quaternion(); let q = r[j.name];
      if (q?.dir) q = new THREE.Quaternion().setFromUnitVectors(dirs[i], q.dir.clone().normalize());
      world[i] = q || par.clone();
      const l = par.clone().invert().multiply(world[i]); rot[i].push(l.x, l.y, l.z, l.w);
    });
    const h = joints[0].p; move.push(h.x, h.y + y * H, h.z);
  }
  const tracks = joints.map((j, i) => END.test(j.name) ? null : new THREE.QuaternionKeyframeTrack(`${bones[i].name}.quaternion`, times, rot[i])).filter(Boolean);
  tracks.push(new THREE.VectorKeyframeTrack(`${bones[0].name}.position`, times, move));
  return new THREE.AnimationClip(motion.name, motion.time, tracks);
}
