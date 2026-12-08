// Tests for the R2 save and the "what goes in the answer" rules in server.js.
// Run with: node tests/flow-finish.test.mjs
// It lifts the block between the "flow magnet finish" markers out of server.js and runs that
// exact code with stand-ins for ffmpeg and R2, so it needs no keys and no network.
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const src = fsSync.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
const block = src.match(/\/\/ ---- flow magnet finish: begin[^\n]*\n([\s\S]*?)\/\/ ---- flow magnet finish: end ----/);
if (!block) throw new Error('flow magnet finish markers not found in server.js');

let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' (' + detail + ')' : ''}`); if (!ok) failed++; };

// Build the lifted code with chosen stand-ins.
function load({ r2Enabled = true, frameFails = false, uploadFails = false } = {}) {
  const PREVIEWS_DIR = fsSync.mkdtempSync(path.join(os.tmpdir(), 'finish-'));
  const sent = [];
  const gate = { held: 0, max: 0 };
  const deps = {
    fs, path, PREVIEWS_DIR,
    console: { log() {}, warn() {}, error() {} },
    R2_ENABLED: r2Enabled,
    R2_BUCKET: 'test-bucket',
    R2_PUBLIC_URL: 'https://pub.example',
    R2_PREFIX: 'flow-guide',
    LAPTOP_FRAME_PNG: '/nowhere/frame.png',
    PutObjectCommand: class { constructor(input) { this.input = input; } },
    r2: { send: async (cmd) => { if (uploadFails) throw new Error('AccessDenied'); sent.push(cmd.input); return {}; } },
    transcodeGate: {
      acquire: async () => { gate.held++; gate.max = Math.max(gate.max, gate.held); },
      release: () => { gate.held--; },
    },
    frameLaptopMp4: async (inPath, outPath) => {
      if (frameFails) throw new Error('ffmpeg frame exit 1');
      await fs.writeFile(outPath, Buffer.alloc(300 * 1024, 1));
    },
    probeDuration: async () => 38.2,
  };
  const names = Object.keys(deps);
  const make = new Function(...names, block[1] + '\nreturn { uploadToR2, finishForFlowMagnet, readFrameOptions, flowMagnetAnswer };');
  return Object.assign(make(...names.map((n) => deps[n])), { PREVIEWS_DIR, sent, gate });
}

async function plainVideo(dir, jobId) {
  const p = path.join(dir, `${jobId}.mp4`);
  await fs.writeFile(p, Buffer.alloc(500 * 1024, 2));
  return p;
}

// 1. frame asked for, R2 on: only the framed clip is saved to R2
{
  const m = load();
  const log = {};
  const outPath = await plainVideo(m.PREVIEWS_DIR, 'job1');
  const extra = await m.finishForFlowMagnet({ jobId: 'job1', outPath, frame: 'laptop', frameSkipSec: 3.9, log });
  check('framed: one file saved to R2', m.sent.length === 1, `${m.sent.length}`);
  check('framed: it is the framed clip, under the job name', m.sent[0] && m.sent[0].Key === 'flow-guide/job1-framed.mp4', m.sent[0] && m.sent[0].Key);
  check('framed: sent as a video to the right bucket', m.sent[0] && m.sent[0].ContentType === 'video/mp4' && m.sent[0].Bucket === 'test-bucket');
  check('framed: answer carries the R2 address', extra.framedUrl === 'https://pub.example/flow-guide/job1-framed.mp4', extra.framedUrl);
  check('framed: the plain recording is not saved to R2', extra.r2Url === null);
  check('framed: the ffmpeg queue was used and given back', m.gate.max === 1 && m.gate.held === 0);
  const ans = m.flowMagnetAnswer({ ...extra, log }, 'https://worker.example', 'job1');
  check('framed: answer says storage r2', ans.storage === 'r2' && ans.framedMp4Url === extra.framedUrl && ans.framedError === null && ans.r2Error === null);
}

// 2. no frame, R2 on: the plain video is saved to R2
{
  const m = load();
  const log = {};
  const outPath = await plainVideo(m.PREVIEWS_DIR, 'job2');
  const extra = await m.finishForFlowMagnet({ jobId: 'job2', outPath, frame: undefined, frameSkipSec: 3.9, log });
  check('plain: saved to R2 under the job name', m.sent.length === 1 && m.sent[0].Key === 'flow-guide/job2.mp4', m.sent[0] && m.sent[0].Key);
  check('plain: no framed clip made', extra.framedPath === null && extra.framedUrl === null && m.gate.max === 0);
  check('plain: answer carries the R2 address', extra.r2Url === 'https://pub.example/flow-guide/job2.mp4');
}

// 3. the frame step fails: nothing is thrown, nothing is saved, the answer says so
{
  const m = load({ frameFails: true });
  const log = {};
  const outPath = await plainVideo(m.PREVIEWS_DIR, 'job3');
  let threw = false; let extra;
  try { extra = await m.finishForFlowMagnet({ jobId: 'job3', outPath, frame: 'laptop', frameSkipSec: 3.9, log }); } catch { threw = true; }
  check('frame fails: no error thrown', !threw);
  check('frame fails: nothing saved to R2', m.sent.length === 0);
  check('frame fails: the ffmpeg queue was given back', m.gate.held === 0);
  const ans = m.flowMagnetAnswer({ ...extra, log }, 'https://worker.example', 'job3');
  check('frame fails: answer has no framed address and names the error', ans.framedMp4Url === null && /ffmpeg/.test(ans.framedError || '') && ans.storage === 'local', JSON.stringify(ans));
}

// 4. the R2 save fails: nothing is thrown, the answer points at the worker's own copy and says "local"
{
  const m = load({ uploadFails: true });
  const log = {};
  const outPath = await plainVideo(m.PREVIEWS_DIR, 'job4');
  let threw = false; let extra;
  try { extra = await m.finishForFlowMagnet({ jobId: 'job4', outPath, frame: 'laptop', frameSkipSec: 3.9, log }); } catch { threw = true; }
  check('save fails: no error thrown', !threw);
  const ans = m.flowMagnetAnswer({ ...extra, log }, 'https://worker.example', 'job4');
  check('save fails: answer points at the worker copy', ans.framedMp4Url === 'https://worker.example/previews/job4_framed.mp4', ans.framedMp4Url);
  check('save fails: answer says storage local and names the error', ans.storage === 'local' && ans.r2Error === 'AccessDenied', JSON.stringify(ans));
}

// 5. R2 off: a framed clip is still made, and the answer points at the worker's own copy
{
  const m = load({ r2Enabled: false });
  const log = {};
  const outPath = await plainVideo(m.PREVIEWS_DIR, 'job5');
  const extra = await m.finishForFlowMagnet({ jobId: 'job5', outPath, frame: 'laptop', frameSkipSec: 3.9, log });
  check('R2 off: nothing sent', m.sent.length === 0);
  check('R2 off: framed clip made locally', extra.framedPath && fsSync.existsSync(extra.framedPath));
  let threw = false;
  try { await m.uploadToR2(outPath, 'x.mp4'); } catch { threw = true; }
  check('R2 off: a direct save is refused', threw);
}

// 6. reading the caller's two optional fields
{
  const m = load();
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  check('options: frame laptop', same(m.readFrameOptions({ frame: 'laptop' }), { frame: 'laptop', frameSkipSec: undefined }));
  check('options: unknown frame is ignored', m.readFrameOptions({ frame: 'tablet' }).frame === undefined);
  check('options: skip seconds as number or text', m.readFrameOptions({ frameSkipSec: 4 }).frameSkipSec === 4 && m.readFrameOptions({ frameSkipSec: '4.5' }).frameSkipSec === 4.5);
  check('options: bad skip seconds are ignored', m.readFrameOptions({ frameSkipSec: 'soon' }).frameSkipSec === undefined && m.readFrameOptions({ frameSkipSec: null }).frameSkipSec === undefined);
  check('options: nothing sent', same(m.readFrameOptions(undefined), { frame: undefined, frameSkipSec: undefined }));
}

if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
console.log('all flow-finish checks passed');
