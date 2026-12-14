#!/usr/bin/env node
process.env.STORAGE_TEST = '1';
/*
| Digital product files: node test/files-test.js
|
| A sold file is stored byte for byte, never leaves this disk, and downloads only
| through a signed /media/files/ link as an attachment.
*/
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'files-'));
const dirs = {
  TUS_DIR: 'tus',
  JOBS_DIR: 'jobs',
  VIDEOS_DIR: 'videos',
  THUMBS_DIR: 'thumbnails',
  AUDIO_DIR: 'audio',
  IMAGES_DIR: 'images',
  PRIVATE_VIDEOS_DIR: 'private/videos',
  PRIVATE_AUDIO_DIR: 'private/audio',
  PRIVATE_IMAGES_DIR: 'private/images',
  PRIVATE_FILES_DIR: 'private/files',
  PENDING_VIDEOS_DIR: 'pending/videos',
  PENDING_AUDIO_DIR: 'pending/audio',
  PENDING_IMAGES_DIR: 'pending/images',
  PENDING_THUMBS_DIR: 'pending/thumbnails',
  PENDING_FILES_DIR: 'pending/files',
};
Object.entries(dirs).forEach(([key, rel]) => {
  fs.mkdirSync(path.join(root, rel), { recursive: true });
  process.env[key] = path.join(root, rel);
});
process.env.UPLOAD_API_KEY = 'upload-key';
process.env.MEDIA_SIGNING_SECRET = 'signing-secret';
process.env.PUBLIC_BASE_URL = 'http://storage.test';
process.env.MAX_FILE_BYTES = '4096';
process.env.S5_ENABLED = 'true';
process.env.S5_NODE_URL = 'http://127.0.0.1:9';
process.env.S5_AUTH_TOKEN = 'tok';
process.env.S5_TYPES = 'image,video,audio';
process.env.SIA_ENABLED = 'false';
process.env.SCAN_ENABLED = 'false';

const config = require('../src/config');
const jobs = require('../src/services/jobs');
const s5 = require('../src/services/s5');
const sia = require('../src/services/sia');
const app = require('../src/app');

const pushed = [];
s5.putFile = async (args) => { pushed.push(['s5', args]); return { cid: 'zX', bytes: 1 }; };
sia.put = async (backend, args) => { pushed.push(['sia', args]); return { ref: args.name, bytes: 1 }; };

let passed = 0;
const check = (name, cond) => {
  assert.ok(cond, `FAILED: ${name}`);
  passed += 1;
  console.log(`  ok  ${name}`);
};

const meta = (fields) => Object.entries(fields)
  .map(([k, v]) => `${k} ${Buffer.from(v).toString('base64')}`)
  .join(',');

const server = http.createServer(app);
let base;

async function create(fields, size) {
  return fetch(`${base}/files`, {
    method: 'POST',
    headers: {
      'tus-resumable': '1.0.0',
      'upload-length': String(size),
      'upload-metadata': meta(fields),
      'x-upload-key': 'upload-key',
    },
  });
}

async function upload(fields, bytes) {
  const created = await create(fields, bytes.length);
  assert.strictEqual(created.status, 201, `create: ${created.status} ${await created.text()}`);
  const done = await fetch(created.headers.get('location'), {
    method: 'PATCH',
    headers: {
      'tus-resumable': '1.0.0',
      'upload-offset': '0',
      'content-type': 'application/offset+octet-stream',
      'x-upload-key': 'upload-key',
    },
    body: bytes,
  });
  return { id: created.headers.get('location').split('/').pop(), done };
}

async function untilReady(id) {
  for (let i = 0; i < 100; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const res = await fetch(`${base}/files/${id}/status`, { headers: { 'x-upload-key': 'upload-key' } });
    // eslint-disable-next-line no-await-in-loop
    const body = await res.json();
    if (!['uploading', 'queued', 'processing', 'scanning'].includes(body.state)) return body;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('never finished');
}

const sign = (objectPath, exp) => crypto.createHmac('sha256', 'signing-secret')
  .update(`${objectPath}|${exp}`).digest('hex');

async function main() {
  await new Promise((r) => server.listen(0, r));
  // The tus server builds its Location from PUBLIC_BASE_URL.
  config.PUBLIC_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  base = config.PUBLIC_BASE_URL;

  const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), crypto.randomBytes(1000)]);
  const { id, done } = await upload({ kind: 'files', filename: 'My Book.pdf', filetype: 'application/pdf', owner: 'alice' }, pdf);
  check('the upload is accepted', done.status === 204);
  check('the status url is under /files', done.headers.get('x-status-url') === `${base}/files/${id}/status`);

  const status = await untilReady(id);
  check('it becomes ready', status.state === 'ready');
  check('the url is the signed /media/files form', status.url === `${base}/media/files/${id}.pdf`);
  check('status reports the stored size', status.bytes === pdf.length);

  const stored = path.join(config.PRIVATE_FILES_DIR, `${id}.pdf`);
  check('stored byte for byte', fs.readFileSync(stored).equals(pdf));
  check('the tus upload is cleaned up', !fs.existsSync(path.join(config.TUS_DIR, id)));
  check('nothing went to S5 or Sia', pushed.length === 0);
  const job = await jobs.get(id);
  check('the job is private', job.visibility === 'private' && job.mirror_state === 'skipped');

  const unsigned = await fetch(`${base}/media/files/${id}.pdf`);
  check('no signature, no file', unsigned.status === 403);

  const exp = Math.floor(Date.now() / 1000) + 600;
  const dl = await fetch(`${base}/media/files/${id}.pdf?exp=${exp}&sig=${sign(`files/${id}.pdf`, exp)}`);
  const body = Buffer.from(await dl.arrayBuffer());
  check('a signed link downloads it', dl.status === 200 && body.equals(pdf));
  check('as an attachment with the original name', dl.headers.get('content-disposition') === 'attachment; filename="My Book.pdf"');
  check('never cached', dl.headers.get('cache-control') === 'private, no-store');

  const old = Math.floor(Date.now() / 1000) - 1;
  const expired = await fetch(`${base}/media/files/${id}.pdf?exp=${old}&sig=${sign(`files/${id}.pdf`, old)}`);
  check('an expired link is refused', expired.status === 403);

  check('not on the CDN route', (await fetch(`${base}/cdn/files/${id}.pdf`)).status === 404);
  const flip = await fetch(`${base}/media/files/${id}.pdf/visibility`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-upload-key': 'upload-key' },
    body: JSON.stringify({ visibility: 'public' }),
  });
  check('cannot be made public', flip.status === 409);

  // --- what is refused ---
  check('an unlisted extension is 415', (await create({ kind: 'files', filename: 'x.exe', filetype: 'application/x-msdownload' }, 10)).status === 415);
  check('a mismatched type is 415', (await create({ kind: 'files', filename: 'x.pdf', filetype: 'image/png' }, 10)).status === 415);
  check('over MAX_FILE_BYTES is 413', (await create({ kind: 'files', filename: 'x.pdf', filetype: 'application/pdf' }, 5000)).status === 413);
  check('a pdf without kind=files is still 415', (await create({ filename: 'x.pdf', filetype: 'application/pdf' }, 10)).status === 415);
  check('a font the browser could not type is accepted', (await create({ kind: 'files', filename: 'f.woff2', filetype: '' }, 10)).status === 201);

  // --- scanning image product files ---
  config.SCAN_UPLOADS = true;
  const scan = require('../src/services/scan');
  const scanned = [];
  const realScan = scan.scanFile;
  scan.scanFile = async (args) => {
    scanned.push(args);
    return { verdict: scan.VERDICT.CLEAN, provider: 'stub', score: 0, labels: [] };
  };
  const sharp = require('sharp');
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#f00' } }).png().toBuffer();
  const img = await upload({ kind: 'files', filename: 'art.png', filetype: 'image/png' }, png);
  check('an image product file is scanned', (await untilReady(img.id)).state === 'ready' && scanned.length === 1);
  const fake = await upload({ kind: 'files', filename: 'fake.png', filetype: 'image/png' }, Buffer.from('not an image'));
  check('an undecodable one still finishes, unscanned', (await untilReady(fake.id)).state === 'ready' && scanned.length === 1);
  const book = await upload({ kind: 'files', filename: 'b.pdf', filetype: 'application/pdf' }, pdf);
  check('a pdf is not sent to the image scanner', (await untilReady(book.id)).state === 'ready' && scanned.length === 1);
  scan.scanFile = realScan;
  config.SCAN_UPLOADS = false;

  // --- a hostile name ---
  const odd = await upload({ kind: 'files', filename: '../../etc/"pass"\nwd.txt', filetype: 'text/plain' }, Buffer.from('hi'));
  await untilReady(odd.id);
  const oddExp = Math.floor(Date.now() / 1000) + 600;
  const oddDl = await fetch(`${base}/media/files/${odd.id}.txt?exp=${oddExp}&sig=${sign(`files/${odd.id}.txt`, oddExp)}`);
  check('a hostile name loses its path and quotes', oddDl.headers.get('content-disposition') === 'attachment; filename="passwd.txt"');

  // --- delete ---
  const del = (file, headers = {}) => fetch(`${base}/media/files/${file}`, {
    method: 'DELETE',
    headers: { 'x-upload-key': 'upload-key', ...headers },
  });
  check('delete needs the upload key', (await fetch(`${base}/media/files/${id}.pdf`, { method: 'DELETE' })).status === 401);
  check('delete with the wrong extension is 404', (await del(`${id}.zip`)).status === 404);
  check('another user cannot delete it', (await del(`${id}.pdf`, { 'x-delete-owner': 'mallory' })).status === 403);
  check('the owner can', (await del(`${id}.pdf`, { 'x-delete-owner': 'alice' })).status === 200);
  check('the bytes are gone', !fs.existsSync(stored));
  check('the record is gone', !(await jobs.get(id)));
  const after = Math.floor(Date.now() / 1000) + 600;
  check('an old signed link stops working', (await fetch(`${base}/media/files/${id}.pdf?exp=${after}&sig=${sign(`files/${id}.pdf`, after)}`)).status === 403);
  check('deleting again is 404', (await del(`${id}.pdf`)).status === 404);
  const imageId = '01J00000000000000000000MGA';
  await jobs.create(imageId, { state: 'ready', media_type: 'image', ext: '.webp' });
  check('other media is not deletable through this route', (await del(`${imageId}.webp`)).status === 404);

  server.close();
  fs.rmSync(root, { recursive: true, force: true });
  console.log(`${passed} checks passed`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
