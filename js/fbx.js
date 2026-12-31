// Minimal binary FBX 7.4 writer: meshes (quads kept), normals, UVs, materials, embedded textures.
const T = { I: 'I', L: 'L', D: 'D', S: 'S', R: 'R', d: 'd', i: 'i', C: 'C' };
const enc = new TextEncoder();
const n = (name, props = [], kids = []) => ({ name, props, kids });
const I = v => [T.I, v], L = v => [T.L, v], D = v => [T.D, v], S = v => [T.S, v], C = v => [T.C, v];

class Out {
  constructor() { this.b = new Uint8Array(1 << 20); this.d = new DataView(this.b.buffer); this.o = 0; }
  need(k) { if (this.o + k > this.b.length) { const b = new Uint8Array(Math.max(this.b.length * 2, this.o + k)); b.set(this.b); this.b = b; this.d = new DataView(b.buffer); } }
  u8(v) { this.need(1); this.d.setUint8(this.o++, v); }
  u32(v) { this.need(4); this.d.setUint32(this.o, v, true); this.o += 4; }
  raw(a) { this.need(a.length); this.b.set(a, this.o); this.o += a.length; }
  prop([t, v]) {
    this.u8(t.charCodeAt(0));
    if (t === 'I') { this.need(4); this.d.setInt32(this.o, v, true); this.o += 4; }
    else if (t === 'C') this.u8(v ? 1 : 0);
    else if (t === 'L') { this.need(8); this.d.setBigInt64(this.o, BigInt(v), true); this.o += 8; }
    else if (t === 'D') { this.need(8); this.d.setFloat64(this.o, v, true); this.o += 8; }
    else if (t === 'S' || t === 'R') { const a = t === 'S' ? enc.encode(v) : v; this.u32(a.length); this.raw(a); }
    else { const w = t === 'd' ? 8 : 4; this.u32(v.length); this.u32(0); this.u32(v.length * w); this.need(v.length * w);
      for (const x of v) { if (w === 8) this.d.setFloat64(this.o, x, true); else this.d.setInt32(this.o, x, true); this.o += w; } }
  }
  node(x) {
    const at = this.o; this.u32(0); this.u32(x.props.length); this.u32(0);
    const nm = enc.encode(x.name); this.u8(nm.length); this.raw(nm);
    const p0 = this.o; x.props.forEach(p => this.prop(p)); this.d.setUint32(at + 8, this.o - p0, true);
    if (x.kids.length) { x.kids.forEach(k => this.node(k)); this.raw(new Uint8Array(13)); }
    this.d.setUint32(at, this.o, true);
  }
}

const P = (name, type, label, flag, ...v) => n('P', [S(name), S(type), S(label), S(flag), ...v]);
const cls = (name, kind) => S(`${name}\x00\x01${kind}`);

export function writeFBX(parts, textures) {
  const objects = [], links = []; let id = 1000000;
  const mats = new Map(), counts = { Geometry: 0, Model: 0, Material: 0, Texture: 0, Video: 0 };
  const link = (a, b, prop) => links.push(n('C', prop ? [S('OP'), L(a), L(b), S(prop)] : [S('OO'), L(a), L(b)]));
  for (const p of parts) {
    if (!mats.has(p.material)) {
      const m = p.material, mid = id++, c = m.map ? { r: 1, g: 1, b: 1 } : m.color.getRGB({}, 'srgb');
      mats.set(m, mid); counts.Material++;
      objects.push(n('Material', [L(mid), cls(`Material${counts.Material}`, 'Material'), S('')], [n('Version', [I(102)]), n('ShadingModel', [S('phong')]), n('MultiLayer', [I(0)]),
        n('Properties70', [], [P('DiffuseColor', 'Color', '', 'A', D(c.r), D(c.g), D(c.b)), P('Shininess', 'Number', '', 'A', D((1 - (m.roughness ?? 1)) ** 2 * 100)), P('ReflectionFactor', 'Number', '', 'A', D(m.metalness ?? 0)), P('Opacity', 'Number', '', 'A', D(m.opacity ?? 1))])]));
      const png = textures.get(m.map);
      if (png) {
        const vid = id++, tid = id++, file = `texture${++counts.Texture}.png`; counts.Video++;
        objects.push(n('Video', [L(vid), cls(file, 'Video'), S('Clip')], [n('Type', [S('Clip')]), n('Properties70', [], [P('Path', 'KString', 'XRefUrl', '', S(file))]), n('UseMipMap', [I(0)]), n('Filename', [S(file)]), n('RelativeFilename', [S(file)]), n('Content', [[T.R, png]])]),
          n('Texture', [L(tid), cls(file, 'Texture'), S('')], [n('Type', [S('TextureVideoClip')]), n('Version', [I(202)]), n('TextureName', [cls(file, 'Texture')]), n('Media', [cls(file, 'Video')]), n('FileName', [S(file)]), n('RelativeFilename', [S(file)]), n('ModelUVTranslation', [D(0), D(0)]), n('ModelUVScaling', [D(1), D(1)])]));
        link(vid, tid); link(tid, mid, 'DiffuseColor');
      }
    }
    const gid = id++, oid = id++, poly = [], nrm = [], uvi = [];
    for (const q of p.polygons) q.forEach((v, i) => { poly.push(i === q.length - 1 ? ~v : v); uvi.push(v); if (p.normal) nrm.push(p.normal[v * 3], p.normal[v * 3 + 1], p.normal[v * 3 + 2]); });
    const flip = p.material.map && !p.material.map.flipY;
    const layers = [], kids = [n('Properties70'), n('GeometryVersion', [I(124)]), n('Vertices', [[T.d, p.pos]]), n('PolygonVertexIndex', [[T.i, poly]])];
    const layer = (name, body) => { kids.push(n(name, [I(0)], [n('Version', [I(101)]), n('Name', [S('')]), ...body])); layers.push(n('LayerElement', [], [n('Type', [S(name)]), n('TypedIndex', [I(0)])])); };
    if (p.normal) layer('LayerElementNormal', [n('MappingInformationType', [S('ByPolygonVertex')]), n('ReferenceInformationType', [S('Direct')]), n('Normals', [[T.d, nrm]])]);
    if (p.uv) layer('LayerElementUV', [n('MappingInformationType', [S('ByPolygonVertex')]), n('ReferenceInformationType', [S('IndexToDirect')]), n('UV', [[T.d, p.uv.map((x, i) => i % 2 && flip ? 1 - x : x)]]), n('UVIndex', [[T.i, uvi]])]);
    if (p.color) { const c = []; for (let i = 0; i < p.color.length; i += 3) c.push(p.color[i], p.color[i + 1], p.color[i + 2], 1); layer('LayerElementColor', [n('MappingInformationType', [S('ByPolygonVertex')]), n('ReferenceInformationType', [S('IndexToDirect')]), n('Colors', [[T.d, c]]), n('ColorIndex', [[T.i, uvi]])]); }
    layer('LayerElementMaterial', [n('MappingInformationType', [S('AllSame')]), n('ReferenceInformationType', [S('IndexToDirect')]), n('Materials', [[T.i, [0]]])]);
    kids.push(n('Layer', [I(0)], [n('Version', [I(100)]), ...layers]));
    objects.push(n('Geometry', [L(gid), cls(p.name, 'Geometry'), S('Mesh')], kids),
      n('Model', [L(oid), cls(p.name, 'Model'), S('Mesh')], [n('Version', [I(232)]), n('Properties70', [], [P('Lcl Translation', 'Lcl Translation', '', 'A', D(0), D(0), D(0)), P('Lcl Scaling', 'Lcl Scaling', '', 'A', D(1), D(1), D(1)), P('DefaultAttributeIndex', 'int', 'Integer', '', I(0))]), n('Shading', [C(true)]), n('Culling', [S('CullingOff')])]));
    counts.Geometry++; counts.Model++;
    link(oid, 0); link(gid, oid); link(mats.get(p.material), oid);
  }
  const int = (k, v) => P(k, 'int', 'Integer', '', I(v)), defs = Object.entries(counts).filter(([, c]) => c);
  const tree = [
    n('FBXHeaderExtension', [], [n('FBXHeaderVersion', [I(1003)]), n('FBXVersion', [I(7400)]), n('EncryptionType', [I(0)]),
      n('CreationTimeStamp', [], [['Version', 1000], ['Year', 2026], ['Month', 1], ['Day', 1], ['Hour', 0], ['Minute', 0], ['Second', 0], ['Millisecond', 0]].map(([k, v]) => n(k, [I(v)]))), n('Creator', [S('3D Model Conversion')])]),
    n('FileId', [[T.R, Uint8Array.from([0x28, 0xb3, 0x2a, 0xeb, 0xb6, 0x24, 0xcc, 0xc2, 0xbf, 0xc8, 0xb0, 0x2a, 0xa9, 0x2b, 0xfc, 0xf1])]]),
    n('CreationTime', [S('1970-01-01 10:00:00:000')]), n('Creator', [S('3D Model Conversion')]),
    n('GlobalSettings', [], [n('Version', [I(1000)]), n('Properties70', [], [int('UpAxis', 1), int('UpAxisSign', 1), int('FrontAxis', 2), int('FrontAxisSign', 1), int('CoordAxis', 0), int('CoordAxisSign', 1), P('UnitScaleFactor', 'double', 'Number', '', D(1)), P('OriginalUnitScaleFactor', 'double', 'Number', '', D(1))])]),
    n('Documents', [], [n('Count', [I(1)]), n('Document', [L(999999), S(''), S('Scene')], [n('Properties70'), n('RootNode', [L(0)])])]), n('References'),
    n('Definitions', [], [n('Version', [I(100)]), n('Count', [I(1 + defs.reduce((s, [, c]) => s + c, 0))]), n('ObjectType', [S('GlobalSettings')], [n('Count', [I(1)])]), ...defs.map(([k, c]) => n('ObjectType', [S(k)], [n('Count', [I(c)])]))]),
    n('Objects', [], objects), n('Connections', [], links),
  ];
  const o = new Out();
  o.raw(enc.encode('Kaydara FBX Binary  ')); o.raw([0, 0x1a, 0]); o.u32(7400);
  tree.forEach(x => o.node(x)); o.raw(new Uint8Array(13));
  o.raw([0xfa, 0xbc, 0xab, 0x09, 0xd0, 0xc8, 0xd4, 0x66, 0xb1, 0x76, 0xfb, 0x83, 0x1c, 0xf7, 0x26, 0x7e]); o.raw(new Uint8Array(4));
  o.raw(new Uint8Array(16 - o.o % 16)); o.u32(7400); o.raw(new Uint8Array(120));
  o.raw([0xf8, 0x5a, 0x8c, 0x6a, 0xde, 0xf5, 0xd9, 0x7e, 0xec, 0xe9, 0x0c, 0xe3, 0x75, 0x8f, 0x29, 0x0b]);
  return o.b.slice(0, o.o);
}
