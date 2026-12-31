// AI generation through public Hugging Face Spaces, called straight from the browser.
// The image or prompt is sent to the Space; nothing goes through a server of ours.
import { GradioClient, gradioFile } from '../vendor/lib.js';

export const ENGINES = {
  trellis2: { label: 'TRELLIS.2 (best quality)', by: 'Microsoft, MIT licence', space: 'microsoft/TRELLIS.2' },
  hunyuan: { label: 'Hunyuan3D 2.1', by: 'Tencent, non-commercial licence', space: 'tencent/Hunyuan3D-2.1' },
};
export const TEXT_SPACE = 'black-forest-labs/FLUX.1-schnell';
export const MULTI = { space: 'tencent/Hunyuan3D-2mv', by: 'Tencent, non-commercial licence' };

const clean = e => {
  const m = String(e?.message || e?.original_msg || e || 'Unknown error');
  if (/illegal duration|GPU duration|maximum allowed/i.test(m)) return new Error('This engine needs more GPU time than your Hugging Face account allows. Try Hunyuan3D, or use a token from a PRO account.');
  if (/quota|exceeded/i.test(m)) return new Error('The free AI quota is used up for now. Add a Hugging Face token under AI access for a larger quota, or try later.');
  if (/fetch|network|Could not resolve|connect/i.test(m)) return new Error('Could not reach the AI service. Check your connection, or try the other engine.');
  return new Error('The AI service reported: ' + m.slice(0, 240));
};

async function connect(space, token, say) {
  say(`Connecting to ${space}…`);
  return GradioClient.connect(space, { ...(token ? { token } : {}), events: ['status', 'data'] });
}

async function call(app, endpoint, args, say, signal) {
  const job = app.submit(endpoint, args), stop = () => job.cancel();
  signal?.addEventListener('abort', stop);
  try {
    let data = null;
    for await (const m of job) {
      if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
      if (m.type === 'data') data = m.data;
      if (m.type === 'status') {
        if (m.stage === 'error') throw new Error(m.message || 'The job failed.');
        if (m.stage === 'pending') say(m.position > 0 ? `In the queue, ${m.position} ahead of you…` : 'Queued…');
        if (m.stage === 'generating' || m.progress_data?.length) { const p = m.progress_data?.at(-1); say(p?.desc ? `${p.desc}${p.length ? ` ${p.index}/${p.length}` : ''}` : 'Generating…'); }
        if (m.stage === 'complete') break;
      }
    }
    return data;
  } finally { signal?.removeEventListener('abort', stop); }
}

function findFile(x, pattern) {
  if (!x) return null;
  if (typeof x === 'object' && typeof x.url === 'string' && pattern.test(x.path || x.url)) return x.url;
  if (typeof x === 'object') for (const v of Object.values(x)) { const r = findFile(v, pattern); if (r) return r; }
  return null;
}
async function download(data, pattern, token) {
  const files = Array.isArray(data) ? [...data].reverse() : data, url = findFile(files, pattern);
  if (!url) throw new Error('No file came back.');
  const r = await fetch(url, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
  if (!r.ok) throw new Error(`Download failed (${r.status}).`);
  return r.blob();
}

export async function imageTo3D(blob, { engine, token, detail, faces, texture, say, signal }) {
  const seed = Math.floor(Math.random() * 1e6);
  try {
    const app = await connect(ENGINES[engine].space, token, say);
    if (engine === 'trellis2') {
      await app.predict('/start_session', {}).catch(() => {});
      say('Removing the background…');
      const cut = await call(app, '/preprocess_image', { input: gradioFile(blob) }, say, signal);
      const data = await call(app, '/generate_glb', { image: cut[0], seed, resolution: { fast: '512', standard: '1024', high: '1536' }[detail],
        ss_guidance_strength: 7.5, ss_guidance_rescale: 0.7, ss_sampling_steps: 12, ss_rescale_t: 5, shape_slat_guidance_strength: 7.5, shape_slat_guidance_rescale: 0.5, shape_slat_sampling_steps: 12, shape_slat_rescale_t: 3,
        tex_slat_guidance_strength: 1, tex_slat_guidance_rescale: 0, tex_slat_sampling_steps: 12, tex_slat_rescale_t: 3, decimation_target: Math.min(500000, Math.max(100000, faces)), texture_size: 2048 }, say, signal);
      return await download(data, /\.glb/i, token);
    }
    return await hunyuan(app, { image: gradioFile(blob) }, { seed, detail, texture, say, signal, token });
  } catch (e) { if (e.name === 'AbortError') throw e; throw clean(e); }
}

async function hunyuan(app, images, { seed, detail, texture, say, signal, token }) {
  const args = { image: null, mv_image_front: null, mv_image_back: null, mv_image_left: null, mv_image_right: null, ...images,
    steps: detail === 'fast' ? 10 : 30, guidance_scale: 5, seed, octree_resolution: { fast: 196, standard: 256, high: 384 }[detail], check_box_rembg: true, num_chunks: 8000, randomize_seed: false };
  return download(await call(app, texture ? '/generation_all' : '/shape_generation', args, say, signal), /\.glb/i, token);
}

export async function viewsTo3D(blobs, { token, detail, texture, say, signal }) {
  try {
    const app = await connect(MULTI.space, token, say);
    return await hunyuan(app, { caption: '', ...Object.fromEntries(Object.entries(blobs).filter(([k]) => k !== 'top').map(([k, b]) => [`mv_image_${k}`, gradioFile(b)])) }, { seed: 1234, detail, texture, say, signal, token });
  } catch (e) { if (e.name === 'AbortError') throw e; throw clean(e); }
}

export async function textToImage(prompt, { token, say, signal }) {
  try {
    const app = await connect(TEXT_SPACE, token, say);
    return await download(await call(app, '/infer', { prompt, seed: 0, randomize_seed: true, width: 1024, height: 1024, num_inference_steps: 4 }, say, signal), /\.(png|webp|jpe?g)/i, token);
  } catch (e) { if (e.name === 'AbortError') throw e; throw clean(e); }
}
