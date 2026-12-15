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

  // --- backed up to Sia (opt-in) ---
  const store = new Map();
  const removed = [];
  let downloads = 0;
  sia.writeBackend = () => 'sia_sdk';
  sia.readable = () => true;
  sia.put = async (backend, args) => {
    pushed.push(['sia', args]);
    store.set(args.name, fs.readFileSync(args.filePath));
    return { ref: args.name, bytes: 1 };
  };
  sia.remove = async (backend, ref) => { removed.push(ref); store.delete(ref); };
  sia.getToFile = async (backend, { ref, filePath }) => {
    downloads += 1;
    await new Promise((r) => setTimeout(r, 30));
    if (!store.has(ref)) throw new Error('not found');
    fs.writeFileSync(filePath, store.get(ref));
    return { bytes: store.get(ref).length };
  };
  const signed = (file, kind = 'files') => {
    const e = Math.floor(Date.now() / 1000) + 600;
    return `${base}/media/${kind}/${file}?exp=${e}&sig=${sign(`${kind}/${file}`, e)}`;
  };

  pushed.length = 0;
  config.S5_TYPES = ['image', 'video', 'audio', 'file'];
  const off = await upload({ kind: 'files', filename: 'off.pdf', filetype: 'application/pdf' }, pdf);
  await untilReady(off.id);
  check('without SIA_MIRROR_TYPES=file a sold file stays local', pushed.length === 0
    && (await jobs.get(off.id)).mirror_state === 'skipped');

  config.SIA_MIRROR_TYPES = ['image', 'file'];
  config.SIA_SDK_DIRECT_MIN_BYTES = 1;
  const on = await upload({ kind: 'files', filename: 'Secret Name.pdf', filetype: 'application/pdf' }, pdf);
  await untilReady(on.id);
  const onJob = await jobs.get(on.id);
  check('with it, the file goes to the write backend only', pushed.length === 1 && pushed[0][0] === 'sia'
    && !onJob.s5_cid && onJob.storage_backend === 'sia_sdk' && onJob.mirror_state === 'published');
  check('the key is the stored name, not the seller filename', onJob.sia_key === `private/files/${on.id}.pdf`);

  // --- restore on miss ---
  const onPath = path.join(config.PRIVATE_FILES_DIR, `${on.id}.pdf`);
  fs.rmSync(onPath);
  check('no signature, no restore', (await fetch(`${base}/media/files/${on.id}.pdf`)).status === 403 && downloads === 0);
  const burst = await Promise.all([1, 2, 3, 4].map(() => fetch(signed(`${on.id}.pdf`))));
  const bodies = await Promise.all(burst.map(async (r) => Buffer.from(await r.arrayBuffer())));
  check('a signed download restores the file', burst.every((r) => r.status === 200)
    && bodies.every((b) => b.equals(pdf)) && fs.readFileSync(onPath).equals(pdf));
  check('a burst downloads it once', downloads === 1);
  check('no temp files left behind', fs.readdirSync(config.PRIVATE_FILES_DIR).every((f) => !f.includes('.restoring-')));

  fs.rmSync(onPath);
  const key = onJob.sia_key;
  const kept = store.get(key);
  store.delete(key);
  check('missing on Sia is still refused', (await fetch(signed(`${on.id}.pdf`))).status === 403 && !fs.existsSync(onPath));
  store.set(key, Buffer.concat([kept, Buffer.from('x')]));
  check('a wrong size is refused and not kept', (await fetch(signed(`${on.id}.pdf`))).status === 403 && !fs.existsSync(onPath));
  store.set(key, kept);

  // Public, non-S5 image through /cdn, and the private-job guard on the same route.
  const pubId = '01J00000000000000000000PBA';
  const pubBytes = crypto.randomBytes(300);
  const pubPath = path.join(config.IMAGES_DIR, `${pubId}.webp`);
  await jobs.create(pubId, {
    state: 'ready', media_type: 'image', ext: '.webp', visibility: 'public', url: `x/${pubId}.webp`,
    storage_backend: 'sia_sdk', sia_key: 'public/images/pub.webp', mirror_state: 'published',
  });
  store.set('public/images/pub.webp', pubBytes);
  const cdn = await fetch(`${base}/cdn/images/${pubId}.webp`);
  check('the CDN restores a public non-S5 file', cdn.status === 200
    && Buffer.from(await cdn.arrayBuffer()).equals(pubBytes) && fs.existsSync(pubPath));
  fs.rmSync(pubPath);
  await jobs.patch(pubId, { mirror_state: 'failed' });
  check('only a published slot is restored', (await fetch(`${base}/cdn/images/${pubId}.webp`)).status === 404);
  await jobs.patch(pubId, { mirror_state: 'published' });
  const before = downloads;
  const privId = '01J00000000000000000000PRV';
  await jobs.create(privId, {
    state: 'ready', media_type: 'image', ext: '.webp', visibility: 'private',
    storage_backend: 'sia_sdk', sia_key: 'private/images/prv.webp', mirror_state: 'published',
  });
  store.set('private/images/prv.webp', pubBytes);
  check('a private job on the CDN is 404 and not restored', (await fetch(`${base}/cdn/images/${privId}.webp`)).status === 404
    && downloads === before);

  // --- delete purges the Sia copy ---
  const delOn = await del(`${on.id}.pdf`);
  const delBody = await delOn.json();
  check('delete withdraws the Sia copy', delOn.status === 200 && removed.includes(key) && !store.has(key));
  check('and reports it', delBody.deleted === on.id && /sia_sdk:deleted/.test(delBody.storage.main));

  server.close();
  fs.rmSync(root, { recursive: true, force: true });
  console.log(`${passed} checks passed`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
