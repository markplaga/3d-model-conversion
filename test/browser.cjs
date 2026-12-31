// End-to-end check in a real browser. Usage: node test/browser.cjs [formats|edit|create] [screenshot-dir]
// With no section named, all three run side by side.
const { chromium } = require('playwright'), http = require('http'), fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..'), only = process.argv[2], shots = process.argv[3];
if (!only || only === 'all') {
  const { spawn } = require('child_process');
  Promise.all(['formats', 'edit', 'create'].map(k => new Promise(r => spawn(process.execPath, [__filename, k, ...(shots ? [shots] : [])], { stdio: 'inherit' }).on('exit', r)))).then(c => process.exit(c.some(Boolean) ? 1 : 0));
  return;
}
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };
const server = http.createServer((q, r) => { const f = path.join(root, q.url.split(/[?#]/)[0].replace(/\/$/, '/index.html')); fs.readFile(f, (e, d) => { r.writeHead(e ? 404 : 200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' }); r.end(d); }); });
let failed = 0; const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) failed++; };
(async () => {
  await new Promise(r => server.listen(0, r)); const url = `http://localhost:${server.address().port}/#debug`;
  const b = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] }), p = await b.newPage({ viewport: { width: 1360, height: 820 }, acceptDownloads: true });
  p.setDefaultTimeout(90000);
  p.on('pageerror', e => ok(false, 'page error: ' + e.message)); p.on('console', m => { if (m.type() === 'error') ok(false, 'console: ' + m.text()); });
  const idle = async () => { await p.waitForTimeout(150); await p.waitForFunction(() => document.getElementById('busy').hidden); };
  const tool = n => p.click(`#rail button:has-text("${n}")`), btn = async n => { await p.click(`.panel button:has-text("${n}")`); await idle(); };
  const shot = async n => { if (shots) { await p.waitForTimeout(400); await p.screenshot({ path: path.join(shots, n + '.png') }); } };
  const info = () => p.evaluate(() => { const l = myParts(); return { parts: l.length, faces: l.reduce((s, x) => s + x.idx.length / 3, 0), quads: l.every(x => x.quads), stats: l.map(x => analyse(x.pos, x.idx)).map(({ openEdges, volume, bounds }) => ({ openEdges, volume, size: bounds.size })) }; });
  const near = (a, b, t) => Math.abs(a - b) <= t * Math.abs(b);
  await p.goto(url); await shot('01-empty');

  if (only !== 'create') { await p.click('#sample'); await idle(); await shot('02-sample'); }
  if (only === 'formats') {
  // Every export format, read back in.
  const trip = await p.evaluate(async () => {
    const out = {}, size = l => { const b = [1e9, 1e9, 1e9, -1e9, -1e9, -1e9]; for (const q of l) for (let i = 0; i < q.pos.length; i++) { b[i % 3] = Math.min(b[i % 3], q.pos[i]); b[i % 3 + 3] = Math.max(b[i % 3 + 3], q.pos[i]); } return [b[3] - b[0], b[4] - b[1], b[5] - b[2]]; };
    const src = myParts(), s0 = size(src), f0 = src.reduce((s, x) => s + x.idx.length / 3, 0);
    for (const f of ['glb', 'fbx', 'obj', 'stl', '3mf', 'ply', 'usdz']) {
      try {
        const e = await exportModel(sampleFigure(), f, { name: 'Test figure', mmPerUnit: 100 }); let file = new File([e.blob], 'x.' + e.ext), side = [file];
        if (e.ext === 'obj.zip') { const { unzipSync } = await import('/vendor/lib.js'), z = unzipSync(new Uint8Array(await e.blob.arrayBuffer())); side = Object.entries(z).map(([n, d]) => new File([d], n)); file = side.find(x => x.name.endsWith('.obj')); }
        const r = await importFile(file, side), l = parts(r.root); out[f] = { ext: e.ext, ratio: size(l).map((x, i) => x * r.mmPerUnit / (s0[i] * 100)), faces: l.reduce((s, x) => s + x.idx.length / 3, 0) / f0, colours: new Set(l.map(x => x.color ? 'v' : x.material.color.getHexString())).size, volume: l.reduce((s, x) => s + analyse(x.pos, x.idx).volume, 0) > 0 };
      } catch (e) { out[f] = { error: e.stack }; }
    }
    return out;
  });
  for (const [f, r] of Object.entries(trip)) ok(!r.error && r.ratio.every(x => near(x, 1, .01)) && near(r.faces, 1, .06) && r.volume && (f === 'stl' || f === 'ply' || f === '3mf' || r.colours >= 4), `round trip ${f} ${r.error || JSON.stringify(r)}`);

  }
  if (only === 'edit') {
  // Rig first, since the sample opens there.
  await btn('Place joints'); await shot('03-joints'); await btn('Bind skeleton'); await shot('04-rigged');
  const rig = await p.evaluate(async () => { const e = await exportModel(S.root, 'glb', { mmPerUnit: 100 }), r = await importFile(new File([e.blob], 'r.glb')); let bones = 0; r.root.traverse(o => { if (o.isBone) bones++; }); return { rigged: !!r.root.userData.rigged, clips: r.root.animations.map(a => a.name), bones, size: e.blob.size }; });
  ok(/163|162/.test(await p.textContent('#stats')), 'size readout survives rigging'); ok(rig.rigged && rig.clips.length === 6 && rig.bones === 20, 'rigged GLB keeps skeleton and motions ' + JSON.stringify(rig));
  await p.click('.panel li:has-text("Wave")'); await shot('05-wave'); await p.click('#undo'); await idle();
  ok(!(await p.evaluate(() => S.root.userData.rigged)), 'undo removes the rig');

  await tool('Retopo'); await btn('Rebuild as quads'); let i = await info(); await tool('Retopo'); await p.click('#modes button:has-text("Wireframe")'); await shot('06-quads');
  ok(i.quads && near(i.faces / 2, 5000, .12) && i.stats[0].openEdges === 0, `quad retopo ${i.faces / 2} quads, ${i.stats[0].openEdges} open`);
  await p.click('#modes button:has-text("Material")');
  await p.click('.seg button:has-text("Triangles")'); await p.evaluate(() => { opt.poly = 2000; render(); }); await btn('Reduce triangles'); i = await info(); ok(near(i.faces, 2000, .15), `triangle retopo ${i.faces}`);
  await p.click('#undo'); await idle();

  await tool('Parts'); await btn('Find parts'); await shot('07-parts'); const n = await p.evaluate(() => S.draft.names.length); ok(n >= 4 && n <= 12, `found ${n} parts`);
  const box = await p.locator('#view').boundingBox(); await p.click('.panel label.check:has-text("Paint boundaries")'); const before = await p.evaluate(() => S.draft.label.join());
  await p.evaluate(() => { S.draft.brush = 1; }); await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await p.mouse.down(); await p.mouse.move(box.x + box.width / 2 + 12, box.y + box.height / 2 + 12, { steps: 3 }); await p.mouse.up();
  await p.evaluate(() => { S.draft.brush = 2; }); await p.mouse.down(); await p.mouse.up(); ok(before !== await p.evaluate(() => S.draft.label.join()), 'brush repaints a boundary');
  await btn('Save parts'); i = await info(); ok(i.parts >= 4 && i.stats.every(s => s.openEdges === 0), `saved ${i.parts} closed parts ${i.stats.map(s => s.openEdges)}`);
  await p.locator('.panel input[type=range]').last().fill('60'); await shot('08-spread'); 

  await tool('Texture'); await p.click('.swatches button:has-text("Gold")'); await idle(); await shot('09-gold'); await p.click('#undo'); await idle();
  await tool('UV'); await btn('Unwrap'); i = await info(); await shot('10-uv'); // Still in the UV check preview: tools must see the real texture, not the checker.
  await p.evaluate(() => busy('', async () => { window.seen = myParts().every(x => x.material.map.image.width === 1024); })); ok(await p.evaluate(() => seen), 'preview shading never leaks into tools');
  await p.evaluate(() => view.clearLook()); ok(await p.evaluate(() => S.root.children.every(c => c.geometry.attributes.uv && c.material.map)), 'unwrap bakes colours into a texture');
  const sel = await p.evaluate(async () => { const o = {}; for (const f of ['fbx', 'obj', 'glb']) { const e = await exportModel(S.root, f, {}); let file = new File([e.blob], 'x.' + e.ext), side = [file]; if (e.ext === 'obj.zip') { const { unzipSync } = await import('/vendor/lib.js'); side = Object.entries(unzipSync(new Uint8Array(await e.blob.arrayBuffer()))).map(([n, d]) => new File([d], n)); file = side.find(x => x.name.endsWith('.obj')); } const l = parts((await importFile(file, side)).root); o[f] = l.length > 0 && l.every(x => x.material.map?.image?.width === 1024); } return o; });
  for (const f in sel) ok(sel[f], `${f} keeps the texture`);
  await tool('Repair'); await btn('Check model'); await shot('11-repair'); await btn('Smooth'); await btn('Turn X 90°'); ok(true, 'repair tools run');

  }
  if (only === 'create') {
  // Image to 3D, all local methods, from a drawn picture.
  const png = await p.evaluate(() => { const c = document.createElement('canvas'); c.width = c.height = 400; const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 400, 400); x.fillStyle = '#e8a33d'; x.beginPath(); x.ellipse(190, 220, 120, 80, 0, 0, 7); x.fill(); x.beginPath(); x.arc(290, 140, 55, 0, 7); x.fill(); x.fillStyle = '#d2542c'; x.beginPath(); x.moveTo(338, 125); x.lineTo(385, 145); x.lineTo(338, 160); x.fill(); x.fillStyle = '#222'; x.beginPath(); x.arc(305, 128, 8, 0, 7); x.fill(); x.fillStyle = '#b97420'; x.beginPath(); x.ellipse(170, 215, 60, 35, .3, 0, 7); x.fill(); return c.toDataURL().split(',')[1]; });
  const img = { name: 'duck.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') };
  await tool('Create'); await p.setInputFiles('.panel .drop input', img);
  for (const m of ['inflate', 'extrude', 'relief']) { await p.selectOption('.panel select', m); await btn('Create model'); i = await info(); ok(i.stats[0].openEdges === 0 && i.stats[0].volume > 0 && i.quads, `image to 3D: ${m}, ${i.faces / 2} quads`); await shot('12-' + m); }
  await p.selectOption('.panel select', 'trellis2'); await shot('13-ai');
  await p.click('.seg button:has-text("Multi-view")'); for (const k of [0, 2, 4]) await p.setInputFiles(`.slots .slot:nth-child(${k + 1}) input`, img).catch(e => ok(false, e.message)); await btn('Create model'); i = await info(); ok(i.stats[0].openEdges === 0 && i.stats[0].volume > 0, 'multi-view to 3D'); await shot('14-views');
  // A long box whose top picture lies sideways: it must be turned, keeping the red nose at the front.
  const pics = await p.evaluate(() => { const d = (w, h, nose) => { const c = document.createElement('canvas'); c.width = c.height = 400; const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 400, 400); x.fillStyle = '#2050c0'; x.fillRect(200 - w / 2, 200 - h / 2, w, h); if (nose) { x.fillStyle = '#d02020'; x.fillRect(200 - w / 2, 200 - h / 2, 60, h); } return c.toDataURL().split(',')[1]; }; return [d(150, 100), null, d(300, 100, true), null, d(300, 150, true)]; });
  for (const [k, d] of pics.entries()) if (d) await p.setInputFiles(`.slots .slot:nth-child(${k + 1}) input`, { name: 'v.png', mimeType: 'image/png', buffer: Buffer.from(d, 'base64') });
  await p.evaluate(() => { delete S.views.back; delete S.views.right; }); await btn('Create model');
  const nose = await p.evaluate(() => { const q = myParts()[0], c = q.material.map.image, x = c.getContext('2d'), at = z => { let best = 1e9, v = 0; for (let i = 0; i < q.pos.length / 3; i++) { if (q.normal[i * 3 + 1] < .95) continue; const e = Math.hypot(q.pos[i * 3], q.pos[i * 3 + 2] - z); if (e < best) { best = e; v = i; } } return [...x.getImageData(q.uv[v * 2] * c.width, q.uv[v * 2 + 1] * c.height, 1, 1).data]; }; return { front: at(.42), back: at(-.42), note: document.getElementById('toast').textContent }; });
  ok(nose.front[0] > 150 && nose.back[2] > 150 && /turned/.test(nose.note), 'sideways top picture is turned ' + JSON.stringify(nose));
  const wide = () => p.evaluate(async () => { const b = await createImageBitmap(S.views.front); return b.width; }), src = await p.evaluate(() => S.views.front.size);
  await p.click('.slot:nth-child(1) button'); await p.waitForFunction(n => S.views.front.size !== n, src); ok(await wide() === 400, 'rotate button turns a picture');

  await tool('Export'); await p.click('.formats label:has-text("3MF")'); await shot('15-export'); const [dl] = await Promise.all([p.waitForEvent('download'), p.click('.panel button:has-text("Export 3MF")')]); ok(dl.suggestedFilename().endsWith('.3mf'), 'download ' + dl.suggestedFilename()); await idle();
  const cube = 'o c\nv 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nv 0 0 1\nv 1 0 1\nv 1 1 1\nv 0 1 1\nf 1 4 3 2\nf 5 6 7 8\nf 1 2 6 5\nf 2 3 7 6\nf 3 4 8 7\nf 4 1 5 8\n';
  await p.setInputFiles('.panel label.btn input', ['a', 'b', 'bad'].map(n => ({ name: n + '.obj', mimeType: '', buffer: Buffer.from(n === 'bad' ? 'nothing' : cube) })));
  const [z] = await Promise.all([p.waitForEvent('download'), p.click('.panel button:has-text("Convert all")')]); await idle(); ok(z.suggestedFilename() === 'converted-3mf.zip' && /2 of 3/.test(await p.textContent('#toast')), 'batch convert reports the bad file');

  await tool('Library'); await p.waitForSelector('.asset'); await shot('16-library'); const count = await p.locator('.asset').count(); ok(count >= 4, `${count} saved models`);
  await p.reload(); await tool('Library'); await p.waitForSelector('.asset'); await p.click('.asset:last-child > button'); await idle(); ok(await p.evaluate(() => !!S.root), 'reopens after reload');
  await p.setViewportSize({ width: 390, height: 844 }); await tool('Export'); await shot('17-phone'); ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'phone layout fits');
  }
  await b.close(); server.close(); console.log(failed ? `${only}: ${failed} failed` : `${only}: all passed`); process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
