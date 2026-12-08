// Tests for the laptop-framed clip in server.js. Run with: node tests/flow-frame.test.mjs
// Like the job-gate test, it lifts the block between the "flow magnet frame" markers out of
// server.js and runs that exact code. It needs ffmpeg and ffprobe on the machine, nothing else:
// no Hyperbrowser, no Cloudinary, no R2.
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const src = fsSync.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
const block = src.match(/\/\/ ---- flow magnet frame: begin[^\n]*\n([\s\S]*?)\/\/ ---- flow magnet frame: end ----/);
if (!block) throw new Error('flow magnet frame markers not found in server.js');
const { frameLaptopMp4, findCoverEnd, FRAME_CANVAS } = new Function('spawn', block[1] + '\nreturn { frameLaptopMp4, findCoverEnd, FRAME_CANVAS };')(spawn);

const framePng = fileURLToPath(new URL('../assets/laptop-frame-wide.png', import.meta.url));
const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'frame-'));
const probe = (file, entries) => spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', entries, '-of', 'csv=p=0', file], { encoding: 'utf8' }).stdout.trim();
let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' (' + detail + ')' : ''}`); if (!ok) failed++; };

// the laptop picture itself
check('laptop picture is in assets/', fsSync.existsSync(framePng));
check('laptop picture is 1080x1094', probe(framePng, 'stream=width,height') === `${FRAME_CANVAS.w},${FRAME_CANVAS.h}`, probe(framePng, 'stream=width,height'));

// a stand-in recording: 8 seconds, 1920x1080, with sound (the framed clip must have none)
const rec = path.join(dir, 'rec.mp4');
const made = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=8', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', rec]);
check('stand-in recording made', made.status === 0, String(made.stderr || '').slice(-200));

const out = path.join(dir, 'framed.mp4');
await frameLaptopMp4(rec, out, 3, framePng);
check('framed clip is 1080x1094', probe(out, 'stream=width,height') === '1080,1094', probe(out, 'stream=width,height'));
const dur = parseFloat(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out], { encoding: 'utf8' }).stdout);
check('framed clip skips the first 3 seconds (about 5s left)', dur > 4.7 && dur < 5.3, `${dur.toFixed(2)}s`);
const audio = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', out], { encoding: 'utf8' }).stdout.trim();
check('framed clip has no sound', audio === '');
check('framed clip is H.264, yuv420p', probe(out, 'stream=codec_name,pix_fmt') === 'h264,yuv420p', probe(out, 'stream=codec_name,pix_fmt'));

// a pixel on the page background, outside the laptop, keeps the page colour (#15112B is dark)
// and a pixel inside the screen shows the recording (the test pattern is bright)
const px = (x, y) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-ss', '1', '-i', out, '-frames:v', '1', '-vf', `crop=2:2:${x}:${y},scale=1:1`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer' }); return [...r.stdout.subarray(0, 3)]; };
const screen = px(540, 330);
check('the recording shows inside the laptop screen', Math.max(...screen) > 60, `rgb ${screen.join(',')}`);

let threw = false;
try { await frameLaptopMp4(path.join(dir, 'missing.mp4'), path.join(dir, 'x.mp4'), 0, framePng); } catch { threw = true; }
check('a missing recording is reported as an error', threw);

// finding where the cover ends: a stand-in recording that shows a "cover" (a block in the middle,
// white margins left and right) for 3 seconds, then a full-width picture for 5 seconds
const cov = path.join(dir, 'cover.mp4');
const mk = spawnSync('ffmpeg', ['-y', '-v', 'error',
  '-f', 'lavfi', '-i', 'color=c=white:size=1920x1080:rate=30:duration=3',
  '-f', 'lavfi', '-i', 'color=c=0x336699:size=600x700:rate=30:duration=3',
  '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=5',
  '-filter_complex', '[0:v][1:v]overlay=(W-w)/2:(H-h)/2[c];[c][2:v]concat=n=2:v=1:a=0[v]',
  '-map', '[v]', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', cov]);
check('stand-in cover recording made', mk.status === 0, String(mk.stderr || '').slice(-200));
const seen = await findCoverEnd(cov);
check('cover check: sees the cover at the start', seen.coverSeen === true);
check('cover check: finds the turn at 3 seconds', seen.turnedAt >= 2.75 && seen.turnedAt <= 3.25, `${seen.turnedAt}s of ${seen.samples} looks`);
const none = await findCoverEnd(rec);
check('cover check: a recording with no cover says so', none.coverSeen === false && none.turnedAt === null);
let threw2 = false;
try { await findCoverEnd(path.join(dir, 'missing.mp4')); } catch { threw2 = true; }
check('cover check: a missing recording is reported as an error', threw2);

fsSync.rmSync(dir, { recursive: true, force: true });
if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
console.log('all flow-frame checks passed');
