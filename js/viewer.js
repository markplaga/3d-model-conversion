import { THREE, OrbitControls, RoomEnvironment } from '../vendor/lib.js';
import { parts } from './model.js';

export class Viewer {
  constructor(canvas) {
    this.canvas = canvas;
    const r = this.r = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
    r.setPixelRatio(Math.min(devicePixelRatio, 2)); r.toneMapping = THREE.NeutralToneMapping; r.shadowMap.enabled = true;
    this.scene = new THREE.Scene();
    this.scene.environment = new THREE.PMREMGenerator(r).fromScene(new RoomEnvironment(), 0.04).texture; this.scene.environmentIntensity = 0.55;
    this.camera = new THREE.PerspectiveCamera(35, 1, 0.01, 100);
    this.controls = new OrbitControls(this.camera, canvas); this.controls.enableDamping = true;
    const key = this.key = new THREE.DirectionalLight(0xfff4e6, 2.2); key.castShadow = true; key.shadow.mapSize.set(2048, 2048); key.shadow.radius = 5; key.shadow.bias = -0.0005; key.shadow.normalBias = 0.02;
    this.scene.add(key, key.target);
    // The holder scales any model to about one unit so camera, lights and grid never change.
    this.holder = new THREE.Group(); this.scene.add(this.holder);
    this.grid = new THREE.GridHelper(4, 40, 0x7d858c, 0xb4babf); this.grid.material.transparent = true; this.grid.material.opacity = 0.55; this.scene.add(this.grid);
    this.floor = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.ShadowMaterial({ opacity: 0.16 })); this.floor.rotation.x = -Math.PI / 2; this.floor.receiveShadow = true; this.scene.add(this.floor);
    this.overlay = new THREE.Group(); this.holder.add(this.overlay);
    this.mode = 'full'; this.clock = new THREE.Clock(); this.ray = new THREE.Raycaster(); this.home();
    new ResizeObserver(() => this.resize()).observe(canvas.parentElement); this.resize();
    r.setAnimationLoop(() => this.tick());
  }
  home() { this.camera.position.set(1.15, 0.95, 2.1); this.controls.target.set(0, 0.42, 0); this.controls.update(); }
  resize() { const { clientWidth: w, clientHeight: h } = this.canvas.parentElement; if (!w || !h) return; this.r.setSize(w, h, false); this.camera.aspect = w / h; this.camera.fov = w < h ? 46 : 35; this.camera.updateProjectionMatrix(); }
  tick() { const dt = this.clock.getDelta(); this.mixer?.update(dt); if (this.spin) this.holder.rotation.y += dt * 0.5; this.controls.update(); this.r.render(this.scene, this.camera); }

  show(root, { refit = true } = {}) {
    this.stop(); this.clearLook();
    if (this.root) this.holder.remove(this.root);
    this.root = root;
    if (root) { this.holder.add(root); root.traverse(o => { if (o.isMesh) o.castShadow = o.receiveShadow = true; }); if (refit) this.fit(); }
    this.look(this.mode);
  }
  fit() {
    this.holder.scale.setScalar(1); this.holder.position.set(0, 0, 0); this.holder.rotation.y = 0; this.holder.updateMatrixWorld(true);
    const b = new THREE.Box3().setFromObject(this.root), s = b.getSize(new THREE.Vector3()), c = b.getCenter(new THREE.Vector3()), k = 1 / (Math.max(s.x, s.y, s.z) || 1);
    this.holder.scale.setScalar(k); this.offset = new THREE.Vector3(-c.x, -b.min.y, -c.z);
    this.root.parent.position.copy(this.offset).multiplyScalar(k);
    this.key.position.set(1.2, 2.4, 1.6); Object.assign(this.key.shadow.camera, { left: -1.2, right: 1.2, top: 1.2, bottom: -1.2, near: 0.5, far: 6 }); this.key.shadow.camera.updateProjectionMatrix();
    this.height = s.y * k;
    this.controls.target.y = this.height * 0.48;
  }
  clearLook() {
    this.overlay.clear();
    this.swapped?.forEach(([m, mat]) => { m.material = mat; }); this.swapped = [];
  }
  // Shading modes never touch the model's own materials.
  look(mode) {
    this.mode = mode; this.clearLook();
    if (!this.root) return;
    const swap = f => this.root.traverse(o => { if (o.isMesh) { this.swapped.push([o, o.material]); o.material = f(o); } });
    if (mode === 'clay' || mode === 'wire') { const m = new THREE.MeshStandardMaterial({ color: 0xd3d0ca, roughness: 0.85, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 }); swap(() => m); }
    if (mode === 'normals') { const m = new THREE.MeshNormalMaterial({ side: THREE.DoubleSide }); swap(() => m); }
    if (mode === 'checker') { this.checker ??= checker(); const m = new THREE.MeshStandardMaterial({ map: this.checker, roughness: .8, side: THREE.DoubleSide }), plain = new THREE.MeshStandardMaterial({ color: 0xb98f8a, roughness: .9 }); swap(o => o.geometry.attributes.uv ? m : plain); }
    if (mode === 'wire') this.wire();
  }
  wire() {
    const line = new THREE.LineBasicMaterial({ color: 0x20303c, transparent: true, opacity: 0.55 });
    for (const p of parts(this.root)) {
      const e = [], q = p.quads ? 6 : 3, seen = new Set(), n = p.pos.length / 3;
      for (let f = 0; f < p.idx.length; f += q) {
        const v = q === 6 ? [p.idx[f], p.idx[f + 1], p.idx[f + 2], p.idx[f + 5]] : [p.idx[f], p.idx[f + 1], p.idx[f + 2]];
        v.forEach((a, i) => { const b = v[(i + 1) % v.length], k = a < b ? a * n + b : b * n + a; if (!seen.has(k)) { seen.add(k); e.push(a, b); } });
      }
      const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(p.pos, 3)); g.setIndex(e);
      // parts() bakes world transforms, so undo the holder's.
      const l = new THREE.LineSegments(g, line); l.matrixAutoUpdate = false; l.matrix.copy(this.holder.matrixWorld).invert(); this.overlay.add(l);
    }
  }
  stop() { this.mixer?.stopAllAction(); this.mixer = null; this.root?.traverse(o => { if (o.isSkinnedMesh) o.skeleton.pose(); }); }
  play(clip) {
    this.stop(); if (!clip) return;
    this.look(this.mode === 'wire' ? 'clay' : this.mode); this.mixer = new THREE.AnimationMixer(this.root); this.mixer.clipAction(clip).play();
  }
  cast(ev, objects) {
    const b = this.canvas.getBoundingClientRect();
    this.ray.setFromCamera(new THREE.Vector2((ev.clientX - b.left) / b.width * 2 - 1, 1 - (ev.clientY - b.top) / b.height * 2), this.camera);
    return this.ray.intersectObjects(objects, true)[0];
  }
  thumb(size = 256) {
    const { r, camera } = this, old = r.getSize(new THREE.Vector2()), pr = r.getPixelRatio(), pos = camera.position.clone(), q = camera.quaternion.clone(), a = camera.aspect, f = camera.fov, g = this.grid.visible;
    this.grid.visible = false; r.setPixelRatio(1); r.setSize(size, size, false); camera.aspect = 1; camera.fov = 32; camera.position.set(1.15, .5 + this.height * .6, 2.1); camera.lookAt(0, this.height * .48, 0); camera.updateProjectionMatrix();
    r.render(this.scene, camera); const url = this.canvas.toDataURL('image/webp', 0.8);
    this.grid.visible = g; r.setPixelRatio(pr); r.setSize(old.x, old.y, false); camera.aspect = a; camera.fov = f; camera.position.copy(pos); camera.quaternion.copy(q); camera.updateProjectionMatrix();
    return url;
  }
}
function checker() {
  const c = document.createElement('canvas'); c.width = c.height = 512; const x = c.getContext('2d');
  for (let j = 0; j < 16; j++) for (let i = 0; i < 16; i++) { x.fillStyle = (i + j) % 2 ? '#f2efe8' : `hsl(${i * 22} 55% ${38 + j * 2}%)`; x.fillRect(i * 32, j * 32, 32, 32); }
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; return t;
}
