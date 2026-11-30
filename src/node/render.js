// Video rendering for agents (Node only). The plan's ASS script (src/video.js) is burned onto a solid
// background with ffmpeg's subtitles filter (libass), plus a silent stereo track so every platform accepts
// the file. Needs an ffmpeg built with libass and libx264 (most distro packages are).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { buildAss, sceneBackgrounds, W, H } from '../video.js';

const run = (bin, args, opts) => new Promise((resolve, reject) => {
  execFile(bin, args, { timeout: 300000, maxBuffer: 8 * 1024 * 1024, ...opts }, (err, _out, stderr) => {
    if (err) reject(new Error(`ffmpeg failed: ${String(stderr || err.message).trim().split('\n').slice(-3).join(' ')}`));
    else resolve();
  });
});

/** Does this ffmpeg have what rendering needs? Cached per binary. */
const caps = new Map();
export async function renderSupport(bin) {
  if (!bin) return { ok: false, reason: 'Set FFMPEG_PATH to an ffmpeg with libass and libx264 to render agent videos.' };
  if (caps.has(bin)) return caps.get(bin);
  const out = await new Promise((resolve) => execFile(bin, ['-hide_banner', '-filters'], { timeout: 20000 }, (err, so) => resolve(err ? '' : String(so))));
  const enc = await new Promise((resolve) => execFile(bin, ['-hide_banner', '-encoders'], { timeout: 20000 }, (err, so) => resolve(err ? '' : String(so))));
  const r = !out ? { ok: false, reason: `Could not run ffmpeg at ${bin}.` }
    : !/\bsubtitles\b/.test(out) ? { ok: false, reason: 'This ffmpeg has no subtitles filter (built without libass). Install a build with libass.' }
      : !/\blibx264\b/.test(enc) ? { ok: false, reason: 'This ffmpeg has no libx264 encoder. Install a build with libx264.' }
        : { ok: true, reason: null };
  caps.set(bin, r);
  return r;
}

/**
 * Render a normalized plan to an MP4. Returns the file's bytes (the caller stores them as media).
 * @param {{ffmpegPath:string, plan:object, font?:string, fontsDir?:string}} o
 */
export async function renderVideo({ ffmpegPath, plan, font, fontsDir }) {
  const sup = await renderSupport(ffmpegPath);
  if (!sup.ok) throw new Error(sup.reason);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'postlite-render-'));
  try {
    fs.writeFileSync(path.join(dir, 'v.ass'), buildAss(plan, { font }));
    const bgs = sceneBackgrounds(plan);
    // Paths inside a filter graph need escaping; run in the temp dir and use relative names instead.
    const sub = `subtitles=v.ass${fontsDir ? `:fontsdir=${fontsDir.replace(/[\\':,]/g, '\\$&')}` : ''}`;
    const inputs = bgs.flatMap((b) => ['-f', 'lavfi', '-i', `color=c=${b.color.slice(1)}:s=${W}x${H}:r=30:d=${b.seconds.toFixed(2)}`]);
    const graph = `${bgs.map((_, i) => `[${i}:v]`).join('')}concat=n=${bgs.length}:v=1:a=0,${sub}[v]`;
    await run(ffmpegPath, [
      '-y', '-v', 'error', ...inputs,
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
      '-filter_complex', graph, '-map', '[v]', '-map', `${bgs.length}:a`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-r', '30',
      '-c:a', 'aac', '-b:a', '96k', '-shortest', '-movflags', '+faststart',
      'out.mp4',
    ], { cwd: dir });
    return new Uint8Array(fs.readFileSync(path.join(dir, 'out.mp4')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
