// Import and export. Every format goes through model.js parts.
import { THREE, GLTFLoader, OBJLoader, MTLLoader, STLLoader, PLYLoader, FBXLoader, ThreeMFLoader, ColladaLoader, USDLoader,
  GLTFExporter, USDZExporter, MeshoptDecoder, cloneSkinned, zipSync, strToU8 } from '../vendor/lib.js';
import { normalise, parts, flatten, colourSampler, faceColours, toSRGB, newMaterial } from './model.js';
import { writeFBX } from './fbx.js';
import { weld } from './geometry.js';

export const IMPORTS = ['glb', 'gltf', 'obj', 'stl', 'ply', '3mf', 'fbx', 'dae', 'usdz'];
export const EXPORTS = {
  glb: { label: 'GLB', use: 'Web, games, AR. Keeps textures, rig and animation.', mm: 1000 },
  fbx: { label: 'FBX', use: 'Blender, Maya, Unity, Unreal. Keeps quads and textures, no rig.', mm: 10 },
  obj: { label: 'OBJ', use: 'Any 3D editor. Keeps quads; textures come in a zip.', mm: 1 },
  stl: { label: 'STL', use: '3D printing and CNC. Shape only.', mm: 1, zUp: true },
  '3mf': { label: '3MF', use: 'Colour 3D printing. Keeps parts and colours.', mm: 1, zUp: true },
  ply: { label: 'PLY', use: 'Scanning tools. Keeps quads and vertex colours.', mm: 1 },
  usdz: { label: 'USDZ', use: 'AR Quick Look on iPhone and iPad.', mm: 1000 },
};
// Millimetres in one file unit, by format convention.
const UNIT = { glb: 1000, gltf: 1000, usdz: 1000, dae: 1000, fbx: 10, obj: 1, stl: 1, ply: 1, '3mf': 1 };
const Z_UP = new Set(['stl', '3mf']);
export const ext = n => n.toLowerCase().split('.').pop();

export async function parseGLB(buffer) {
  const g = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).parseAsync(buffer, '');
  return normalise(g.scene, g.animations);
}

// `files` may include side files (.mtl, .bin, textures) that the model refers to.
export async function importFile(file, files = [file]) {
  const type = ext(file.name), urls = [], manager = new THREE.LoadingManager();
  const byName = new Map(files.map(f => [f.name.toLowerCase(), f]));
  let pending = 0, idle = () => {};
  manager.setURLModifier(u => {
    const f = byName.get(decodeURIComponent(u).split(/[\\/]/).pop().toLowerCase());
    if (!f) return u;
    const url = URL.createObjectURL(f); urls.push(url); return url;
  });
  manager.onStart = () => { pending = 1; }; manager.onLoad = () => { pending = 0; idle(); };
  let scene, animations = [];
  const buf = await file.arrayBuffer(), wrap = g => { const m = new THREE.Mesh(g, newMaterial({ vertexColors: !!g.attributes.color })); m.name = file.name.replace(/\.\w+$/, ''); return new THREE.Group().add(m); };
  if (type === 'glb' || type === 'gltf') { const g = await new GLTFLoader(manager).setMeshoptDecoder(MeshoptDecoder).parseAsync(buf, ''); scene = g.scene; animations = g.animations; }
  else if (type === 'obj') {
    const text = new TextDecoder().decode(buf), l = new OBJLoader(manager);
    const want = /^mtllib\s+(.+?)\s*$/m.exec(text)?.[1], mtl = byName.get((want || '').split(/[\\/]/).pop().toLowerCase()) || files.find(f => ext(f.name) === 'mtl');
    if (mtl) { const m = new MTLLoader(manager).parse(await mtl.text(), ''); m.preload(); l.setMaterials(m); }
    scene = l.parse(text);
  }
  else if (type === 'stl') scene = wrap(new STLLoader().parse(buf));
  else if (type === 'ply') scene = wrap(new PLYLoader().parse(buf));
  else if (type === '3mf') scene = new ThreeMFLoader(manager).parse(buf);
  else if (type === 'fbx') { scene = new FBXLoader(manager).parse(buf, ''); animations = scene.animations; }
  else if (type === 'dae') { const d = new ColladaLoader(manager).parse(new TextDecoder().decode(buf), ''); scene = d.scene; }
  else if (type === 'usdz') scene = new USDLoader(manager).parse(buf);
  else throw new Error(`.${type} files are not supported. Use ${IMPORTS.map(i => i.toUpperCase()).join(', ')}.`);
  if (pending) await new Promise(r => { idle = r; setTimeout(r, 8000); });
  if (Z_UP.has(type)) { const g = new THREE.Group(); g.rotation.x = -Math.PI / 2; g.add(scene); scene = g; }
  const root = normalise(scene, animations);
  urls.forEach(URL.revokeObjectURL);
  let any = false; root.traverse(o => { if (o.isMesh) any = true; });
  if (!any) throw new Error(`${file.name} has no surfaces to show.`);
  return { root, mmPerUnit: UNIT[type] };
}

// Works on a snapshot, so the caller may change materials or visibility meanwhile.
export function toGLB(root) {
  const copy = root.userData.rigged ? cloneSkinned(root) : root.clone();
  return new GLTFExporter().parseAsync(copy, { binary: true, animations: root.animations || [], onlyVisible: false });
}

const scaled = (list, s, zUp) => list.map(p => {
  const pos = new Float32Array(p.pos.length), normal = p.normal && Float32Array.from(p.normal);
  for (let i = 0; i < pos.length; i += 3) {
    const [x, y, z] = [p.pos[i] * s, p.pos[i + 1] * s, p.pos[i + 2] * s];
    pos.set(zUp ? [x, -z, y] : [x, y, z], i);
    if (normal && zUp) normal.set([p.normal[i], -p.normal[i + 2], p.normal[i + 1]], i);
  }
  return { ...p, pos, normal };
});
const polygons = p => { const out = []; if (p.quads) for (let i = 0; i < p.idx.length; i += 6) out.push([p.idx[i], p.idx[i + 1], p.idx[i + 2], p.idx[i + 5]]); else for (let i = 0; i < p.idx.length; i += 3) out.push([p.idx[i], p.idx[i + 1], p.idx[i + 2]]); return out; };
const num = x => +x.toFixed(6);
const safe = s => s.replace(/[^\w.-]+/g, '_') || 'model';

export async function texturePNG(tex) {
  const c = document.createElement('canvas'), img = tex.image; c.width = img.width; c.height = img.height;
  const x = c.getContext('2d');
  if (img.data) x.putImageData(new ImageData(new Uint8ClampedArray(img.data), img.width, img.height), 0, 0); else x.drawImage(img, 0, 0);
  return new Uint8Array(await (await new Promise(r => c.toBlob(r, 'image/png'))).arrayBuffer());
}

function stl(list) {
  const F = list.reduce((s, p) => s + p.idx.length / 3, 0), b = new ArrayBuffer(84 + F * 50), d = new DataView(b);
  d.setUint32(80, F, true);
  let o = 84;
  for (const p of list) for (let i = 0; i < p.idx.length; i += 3) {
    const v = [0, 1, 2].map(c => { const k = p.idx[i + c] * 3; return [p.pos[k], p.pos[k + 1], p.pos[k + 2]]; });
    const u = v[1].map((x, a) => x - v[0][a]), w = v[2].map((x, a) => x - v[0][a]);
    const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]], l = Math.hypot(...n) || 1;
    for (const x of [...n.map(x => x / l), ...v.flat()]) { d.setFloat32(o, x, true); o += 4; }
    o += 2;
  }
  return new Blob([b], { type: 'model/stl' });
}

function ply(list) {
  const flat = flatten(list), get = colourSampler(list, flat), nv = flat.pos.length / 3, col = new Uint8Array(nv * 3), c = [0, 0, 0], seen = new Uint8Array(nv);
  for (let i = 0; i < flat.idx.length; i++) if (!seen[flat.idx[i]]) {
    const v = flat.idx[i], k = i % 3; seen[v] = 1; get(Math.floor(i / 3), +(k === 0), +(k === 1), +(k === 2), c);
    for (let a = 0; a < 3; a++) col[v * 3 + a] = Math.round(toSRGB(c[a]) * 255);
  }
  const polys = polygons({ idx: flat.idx, quads: flat.quads }), n = flat.quads ? 4 : 3;
  const head = strToU8(`ply\nformat binary_little_endian 1.0\nelement vertex ${nv}\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nelement face ${polys.length}\nproperty list uchar int vertex_indices\nend_header\n`);
  const b = new ArrayBuffer(nv * 15 + polys.length * (1 + n * 4)), d = new DataView(b); let o = 0;
  for (let v = 0; v < nv; v++) { for (let a = 0; a < 3; a++, o += 4) d.setFloat32(o, flat.pos[v * 3 + a], true); for (let a = 0; a < 3; a++) d.setUint8(o++, col[v * 3 + a]); }
  for (const q of polys) { d.setUint8(o++, n); for (const v of q) { d.setInt32(o, v, true); o += 4; } }
  return new Blob([head, b], { type: 'application/octet-stream' });
}

async function obj(list, name) {
  const mats = new Map(), files = {}, lines = []; let v = 0, vt = 0, vn = 0, fancy = false;
  for (const p of list) {
    if (!mats.has(p.material)) mats.set(p.material, `mat${mats.size + 1}`);
    if (p.material.map || p.material.color.getHex() !== 0xc9ccd1) fancy = true;
    lines.push(`o ${safe(p.name)}`);
    for (let i = 0; i < p.pos.length; i += 3) lines.push(`v ${num(p.pos[i])} ${num(p.pos[i + 1])} ${num(p.pos[i + 2])}` + (p.color ? ` ${num(toSRGB(p.color[i]))} ${num(toSRGB(p.color[i + 1]))} ${num(toSRGB(p.color[i + 2]))}` : ''));
    if (p.uv) { const m = p.material.map; for (let i = 0; i < p.uv.length; i += 2) lines.push(`vt ${num(p.uv[i])} ${num(m && !m.flipY ? 1 - p.uv[i + 1] : p.uv[i + 1])}`); }
    if (p.normal) for (let i = 0; i < p.normal.length; i += 3) lines.push(`vn ${num(p.normal[i])} ${num(p.normal[i + 1])} ${num(p.normal[i + 2])}`);
    lines.push(`usemtl ${mats.get(p.material)}`);
    for (const q of polygons(p)) lines.push('f ' + q.map(i => `${i + v + 1}/${p.uv ? i + vt + 1 : ''}${p.normal ? '/' + (i + vn + 1) : ''}`.replace(/\/$/, '')).join(' '));
    v += p.pos.length / 3; if (p.uv) vt += p.uv.length / 2; if (p.normal) vn += p.normal.length / 3;
  }
  if (!fancy) return { blob: new Blob([lines.join('\n') + '\n'], { type: 'text/plain' }), ext: 'obj' };
  const mtl = [];
  for (const [m, id] of mats) {
    const c = m.map ? [1, 1, 1] : m.color.getRGB({}, THREE.SRGBColorSpace), k = m.map ? c : [c.r, c.g, c.b];
    mtl.push(`newmtl ${id}`, `Kd ${k.map(num).join(' ')}`, `Pr ${num(m.roughness ?? 1)}`, `Pm ${num(m.metalness ?? 0)}`, `d ${num(m.opacity ?? 1)}`);
    if (m.map) { files[`${id}.png`] = [await texturePNG(m.map), { level: 0 }]; mtl.push(`map_Kd ${id}.png`); }
  }
  files[`${safe(name)}.mtl`] = strToU8(mtl.join('\n') + '\n');
  files[`${safe(name)}.obj`] = strToU8(`mtllib ${safe(name)}.mtl\n${lines.join('\n')}\n`);
  return { blob: new Blob([zipSync(files)], { type: 'application/zip' }), ext: 'obj.zip' };
}

function threeMF(list) {
  const esc = s => s.replace(/[<>&"']/g, c => `&#${c.charCodeAt(0)};`), res = [], items = []; let id = 1;
  for (const p of list) {
    const flat = flatten([p]), fc = faceColours([p], flat), w = weld(p.pos, p.idx), pal = new Map(), cg = id++, oid = id++, tris = [];
    for (let f = 0; f < flat.idx.length / 3; f++) {
      // 5 bits a channel is plenty for filament and keeps the palette short.
      const hex = '#' + [0, 1, 2].map(a => Math.round(Math.round(Math.min(1, fc[f * 3 + a]) * 31) / 31 * 255).toString(16).padStart(2, '0')).join('').toUpperCase() + 'FF';
      if (!pal.has(hex)) pal.set(hex, pal.size);
      const [a, b, c] = w.idx.subarray(f * 3, f * 3 + 3);
      if (a !== b && b !== c && a !== c) tris.push(`<triangle v1="${a}" v2="${b}" v3="${c}" pid="${cg}" p1="${pal.get(hex)}"/>`);
    }
    const vs = []; for (let i = 0; i < w.pos.length; i += 3) vs.push(`<vertex x="${num(w.pos[i])}" y="${num(w.pos[i + 1])}" z="${num(w.pos[i + 2])}"/>`); // welded: slicers need shared vertices
    res.push(`<m:colorgroup id="${cg}">${[...pal.keys()].map(h => `<m:color color="${h}"/>`).join('')}</m:colorgroup>`,
      `<object id="${oid}" type="model" name="${esc(p.name)}" pid="${cg}" pindex="0"><mesh><vertices>${vs.join('')}</vertices><triangles>${tris.join('')}</triangles></mesh></object>`);
    items.push(`<item objectid="${oid}"/>`);
  }
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  return new Blob([zipSync({
    '[Content_Types].xml': strToU8(xml + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>'),
    '_rels/.rels': strToU8(xml + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'),
    '3D/3dmodel.model': strToU8(`${xml}<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02"><resources>${res.join('')}</resources><build>${items.join('')}</build></model>`),
  })], { type: 'model/3mf' });
}

// mmPerUnit: real size of one model unit. Returns { blob, ext }.
export async function exportModel(root, format, { name = 'model', mmPerUnit = 1 } = {}) {
  const spec = EXPORTS[format], s = mmPerUnit / spec.mm;
  if (format === 'glb' || format === 'usdz') {
    const copy = root.userData.rigged ? cloneSkinned(root) : root.clone(); copy.animations = root.animations || [];
    const out = new THREE.Group(); out.name = safe(name); copy.scale.multiplyScalar(s); out.add(copy); out.animations = copy.animations; out.userData.rigged = !!root.userData.rigged;
    for (const o of [...copy.children]) if (!o.visible) copy.remove(o);
    out.updateMatrixWorld(true);
    if (format === 'glb') return { blob: new Blob([await toGLB(out)], { type: 'model/gltf-binary' }), ext: 'glb' };
    copy.traverse(o => { if (o.isMesh) { o.material = o.material.clone(); o.material.side = THREE.FrontSide; } });
    return { blob: new Blob([await new USDZExporter().parseAsync(out)], { type: 'model/vnd.usdz+zip' }), ext: 'usdz' };
  }
  const list = scaled(parts(root), s, spec.zUp);
  if (!list.length) throw new Error('Every part is hidden, so there is nothing to export.');
  if (format === 'stl') return { blob: stl(list), ext: 'stl' };
  if (format === 'ply') return { blob: ply(list), ext: 'ply' };
  if (format === 'obj') return obj(list, name);
  if (format === '3mf') return { blob: threeMF(list), ext: '3mf' };
  if (format === 'fbx') {
    const tex = new Map();
    for (const p of list) if (p.material.map && !tex.has(p.material.map)) tex.set(p.material.map, await texturePNG(p.material.map));
    return { blob: new Blob([writeFBX(list.map(p => ({ ...p, polygons: polygons(p) })), tex)], { type: 'application/octet-stream' }), ext: 'fbx' };
  }
}
