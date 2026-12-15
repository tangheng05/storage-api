#!/usr/bin/env node
/*
| Sia SDK driver test: node test/sia-sdk-test.js (no framework, just run it).
| Drives src/services/sia/sdk.js, the facade and src/services/mirror.js against
| an in-memory fake of the SDK. Proves our side of the contract -- refs,
| metadata, round trips, purge, outage fallback, routing of old jobs -- NOT that
| a real indexer behaves this way; scripts/sia-sdk-connect.js --check does that.
*/
process.env.STORAGE_TEST = '1';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { Readable } = require('stream');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sia-sdk-jobs-'));
process.env.JOBS_DIR = path.join(tmp, 'jobs');
process.env.DOCUMENTS_DIR = path.join(tmp, 'documents');
process.env.SIA_PUBLIC_BASE_URL = 'https://s3d.example';
process.env.UPLOAD_API_KEY = process.env.UPLOAD_API_KEY || 'sia-test';
process.env.SIA_ENABLED = 'true';
process.env.SIA_DRIVER = 'sdk';
process.env.SIA_SDK_APP_KEY = crypto.randomBytes(32).toString('hex');
process.env.SIA_S3_ENDPOINT = 'http://127.0.0.1:9';
process.env.SIA_S3_BUCKET = 'serey';
process.env.SIA_S3_ACCESS_KEY = 'ak';
process.env.SIA_S3_SECRET_KEY = 'sk';
process.env.S5_ENABLED = 'false';
// Every test file is at least this big, so it uploads directly instead of waiting to be packed.
process.env.SIA_SDK_DIRECT_MIN_BYTES = '1';

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
let passed = 0;
const check = (name, cond) => {
  assert.ok(cond, `FAILED: ${name}`);
  passed += 1;
  console.log(`  ${String(passed).padStart(2)}. ${name}`);
};

function fakeSdk() {
  const objects = new Map();
  let counter = 0;
  const fake = {
    down: false,
    objects,
    uploads: 0,
    pruned: 0,
    async pruneSlabs(before) {
      fake.pruned += 1;
      fake.pruneBefore = before;
    },
    guard() {
      if (fake.down) throw new Error('app error: indexer unreachable');
    },
    async uploadPath(obj, filePath) {
      fake.guard();
      fake.uploads += 1;
      const bytes = fs.readFileSync(filePath);
      counter += 1;
      const id = sha256(Buffer.concat([bytes, Buffer.from(String(counter))]));
      const entry = { id, bytes, metadata: null };
      return {
        id: () => id,
        size: () => BigInt(bytes.length),
        updateMetadata: (m) => { entry.metadata = JSON.parse(m.toString()); },
        entry,
      };
    },
    async pinObject(obj) {
      fake.guard();
      objects.set(obj.id(), obj.entry);
    },
    async object(id) {
      fake.guard();
      const entry = objects.get(id);
      if (!entry) throw new Error(`app error: Api(404, "object ${id} not found")`);
      return { id: () => id, size: () => BigInt(entry.bytes.length), entry };
    },
    download(obj) {
      return Readable.toWeb(Readable.from([obj.entry.bytes]));
    },
    async deleteObject(id) {
      fake.guard();
      if (!objects.delete(id)) throw new Error(`app error: Api(404, "object ${id} not found")`);
    },
    async account() {
      return { pinnedData: 5n, remainingStorage: 10n, maxPinnedData: 15n };
    },
  };
  return fake;
}

async function main() {
  const sia = require('../src/services/sia');
  const mirror = require('../src/services/mirror');
  const sdk = require('../src/services/sia/sdk');
  const s3d = require('../src/services/sia/s3d');

  const fake = fakeSdk();
  sdk.useClient(fake);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sia-sdk-test-'));
  const ID = '01J0000000000000000000000A';
  const doc = path.join(dir, `${ID}.json`);
  const docBytes = Buffer.from(JSON.stringify({ hello: 'world', pad: 'x'.repeat(500) }));
  fs.writeFileSync(doc, docBytes);

  check('writeBackend is sia_sdk', sia.writeBackend() === 'sia_sdk');
  check('driver is enabled', sia.enabled() === true);

  const pub = await mirror.publish({
    id: ID, kind: 'documents', mediaType: 'document', file: `${ID}.json`, filePath: doc,
  });
  const id = pub.patch.sia_key;
  check('patch records the sia_sdk backend', pub.patch.storage_backend === 'sia_sdk');
  check('sia_key is the object id', fake.objects.has(id));
  check('state is published', pub.patch.mirror_state === 'published');
  check('no public url for sia_sdk', pub.url === null);
  const meta = fake.objects.get(id).metadata;
  check('metadata carries name, contentType and size', meta.name === sia.buildKey({ kind: 'documents', file: `${ID}.json` })
    && meta.contentType === 'application/json; charset=utf-8' && meta.size === docBytes.length);

  const img = path.join(dir, `${ID}.webp`);
  fs.writeFileSync(img, Buffer.from('webp-ish '.repeat(30)));
  const priv = await mirror.publish({
    id: ID, kind: 'images', mediaType: 'image', file: `${ID}.webp`, filePath: img, visibility: 'private',
  });
  check('private image publishes to sia_sdk', priv.patch.storage_backend === 'sia_sdk'
    && priv.patch.mirror_state === 'published');

  check('head reports the size', (await sia.head('sia_sdk', id)).bytes === docBytes.length);
  check('head of an unknown id is null', (await sia.head('sia_sdk', 'ab'.repeat(32))) === null);

  const back = path.join(dir, 'restored', 'doc.json');
  const got = await sia.getToFile('sia_sdk', { ref: id, filePath: back });
  check('getToFile restores identical bytes', sha256(fs.readFileSync(back)) === sha256(docBytes)
    && got.bytes === docBytes.length);

  const moved = await sia.setVisibility('sia_sdk', { ref: id, kind: 'documents', file: `${ID}.json`, visibility: 'public' });
  check('setVisibility keeps the same ref', moved.ref === id);

  const acct = await sdk.account();
  check('account converts bigints to numbers', acct.pinnedData === 5 && acct.maxPinnedData === 15);

  await mirror.purge({ ...pub.patch, id: ID, media_type: 'document' }).then((report) => {
    check('purge reports sia_sdk:deleted', JSON.stringify(report).includes('sia_sdk:deleted'));
  });
  check('purged object is gone', (await sia.head('sia_sdk', id)) === null);
  await sia.remove('sia_sdk', id);
  check('removing a missing object does not throw', true);

  fake.down = true;
  const failed = await mirror.publish({
    id: ID, kind: 'documents', mediaType: 'document', file: `${ID}.json`, filePath: doc,
  });
  check('outage is recorded as failed, not thrown', failed.patch.mirror_state === 'failed');
  check('outage leaves no key and no url', !failed.patch.sia_key && failed.url === null);
  await assert.rejects(sia.head('sia_sdk', id), /indexer unreachable/);
  check('head rethrows non-404 errors', true);
  fake.down = false;

  const calls = [];
  const orig = { head: s3d.head, getToFile: s3d.getToFile, remove: s3d.remove };
  s3d.head = async (ref) => { calls.push(['head', ref]); return { bytes: 1 }; };
  s3d.getToFile = async ({ ref }) => { calls.push(['get', ref]); return { bytes: 1 }; };
  s3d.remove = async (ref) => { calls.push(['remove', ref]); };
  const oldKey = 'private/documents/x.json';
  await sia.head('s3d', oldKey);
  await sia.getToFile('s3d', { ref: oldKey, filePath: path.join(dir, 'x.json') });
  await sia.remove('s3d', oldKey);
  check('old s3d jobs still dispatch to s3d', calls.map((c) => c[0]).join() === 'head,get,remove'
    && calls.every((c) => c[1] === oldKey));

  calls.length = 0;
  await sia.head('s5', oldKey);
  check('an s5 job with a sia_key routes to s3d', calls.length === 1 && sia.backendOf('s5') === 's3d');
  Object.assign(s3d, orig);

  // Per-slot backends, replaced objects, failed publishes and forced retries.
  const jobsSvc = require('../src/services/jobs');
  const config = require('../src/config');
  fs.mkdirSync(config.JOBS_DIR, { recursive: true });
  fs.mkdirSync(config.DOCUMENTS_DIR, { recursive: true });
  const s3dCalls = [];
  Object.assign(s3d, {
    remove: async (ref) => { s3dCalls.push(['remove', ref]); },
    setVisibility: async ({ ref, kind, file, visibility }) => {
      s3dCalls.push(['move', ref]);
      return { ref: sia.buildKey({ kind, file, visibility }) };
    },
  });

  const mixed = { id: ID, storage_backend: 'sia_sdk', sia_key: 'main-key', sia_thumb_key: 'public/thumbnails/x.jpg', thumb_backend: 's3d' };
  check('slotBackend reads each slot\'s own backend', mirror.slotBackend(mixed, 'main') === 'sia_sdk'
    && mirror.slotBackend(mixed, 'thumb') === 's3d');
  check('a legacy thumb is always s3d', mirror.slotBackend({ storage_backend: 'sia_sdk' }, 'thumb') === 's3d'
    && mirror.slotBackend({ thumb_backend: 'sia_sdk' }, 'thumb') === 'sia_sdk'
    && mirror.slotBackend({}, 'main') === 's3d');
  const legacy = { id: ID, storage_backend: 'sia_sdk', sia_key: 'gone', sia_thumb_key: 'public/thumbnails/legacy.jpg' };
  s3dCalls.length = 0;
  const legacyPurge = await mirror.purge(legacy);
  check('a legacy thumb under an sdk main is purged on s3d', legacyPurge.thumb === 's3d:deleted'
    && s3dCalls.some((c) => c[0] === 'remove' && c[1] === 'public/thumbnails/legacy.jpg'));
  const mainObj = await sia.put('sia_sdk', { name: 'n', filePath: doc });
  const purged = await mirror.purge({ ...mixed, sia_key: mainObj.ref });
  check('purge deletes the thumb on its own backend', purged.thumb === 's3d:deleted' && purged.main === 'sia_sdk:deleted'
    && s3dCalls.some((c) => c[0] === 'remove' && c[1] === 'public/thumbnails/x.jpg')
    && (await sia.head('sia_sdk', mainObj.ref)) === null);

  const SW = '01J0000000000000000000000B';
  const swFile = `${SW}.json`;
  fs.writeFileSync(path.join(config.DOCUMENTS_DIR, swFile), docBytes);
  const swOldKey = `private/documents/${swFile}`;
  await jobsSvc.create(SW, {
    state: 'ready', media_type: 'document', visibility: 'private', url: `http://x/documents/${swFile}`,
    storage_backend: 's3d', sia_key: swOldKey, mirror_state: 'failed',
  });
  s3dCalls.length = 0;
  await mirror.retry(SW);
  const switched = await jobsSvc.get(SW);
  check('retry after a driver switch moves the slot to sia_sdk', switched.storage_backend === 'sia_sdk'
    && switched.sia_key !== swOldKey && fake.objects.has(switched.sia_key));
  check('the replaced s3d object is removed on s3d', s3dCalls.length === 1
    && s3dCalls[0][0] === 'remove' && s3dCalls[0][1] === swOldKey);

  fake.down = true;
  await jobsSvc.patch(SW, { mirror_state: 'failed' });
  await mirror.retry(SW);
  fake.down = false;
  const kept = await jobsSvc.get(SW);
  check('a failed publish keeps the last good key and backend', kept.mirror_state === 'failed'
    && kept.sia_key === switched.sia_key && kept.storage_backend === 'sia_sdk' && /unreachable/.test(kept.mirror_error));
  const noCopy = await mirror.publish({
    id: SW, kind: 'documents', mediaType: 'document', file: swFile, filePath: doc, visibility: 'private',
  });
  check('a publish with no existing copy still publishes', noCopy.patch.mirror_state === 'published');

  await jobsSvc.patch(SW, { mirror_state: 'published', mirror_error: null });
  const uploads = fake.uploads;
  await mirror.retry(SW, { force: true });
  check('a forced retry of a live sdk object does not re-upload', fake.uploads === uploads
    && (await jobsSvc.get(SW)).sia_key === switched.sia_key);
  fake.objects.delete(switched.sia_key);
  await mirror.retry(SW, { force: true });
  const reuploaded = await jobsSvc.get(SW);
  check('a forced retry re-uploads when the object is gone', fake.uploads === uploads + 1
    && reuploaded.sia_key !== switched.sia_key && fake.objects.has(reuploaded.sia_key));
  fs.appendFileSync(path.join(config.DOCUMENTS_DIR, swFile), ' ');
  await mirror.retry(SW, { force: true });
  const resized = await jobsSvc.get(SW);
  check('a forced retry re-uploads when the local size drifted, dropping the old object', fake.uploads === uploads + 2
    && resized.sia_key !== reuploaded.sia_key && !fake.objects.has(reuploaded.sia_key));
  const since = new Date(Date.now() - 3600 * 1000).toISOString();
  await jobsSvc.patch(SW, { mirror_state: 'packing', packing_since: since });
  await mirror.retry(SW, { force: true });
  check('a forced retry leaves a packing slot to the packer', fake.uploads === uploads + 2
    && (await jobsSvc.get(SW)).packing_since === since);

  // SIA_DRIVER=sdk but the sdk unusable: existing s3d objects must still move and serve.
  const MV = '01J0000000000000000000000C';
  await jobsSvc.create(MV, {
    state: 'ready', media_type: 'image', visibility: 'public', url: `http://x/images/${MV}.webp`,
    storage_backend: 's3d', sia_key: `public/images/${MV}.webp`, mirror_state: 'published',
  });
  config.SIA_SDK_APP_KEY = '';
  s3dCalls.length = 0;
  const media = require('../src/routes/media');
  const moved2 = await media.reconcileSia({ id: MV, kind: 'images', file: `${MV}.webp`, target: 'private' });
  check('reconcileSia still moves s3d objects when the sdk is unusable', sia.enabled() === false
    && s3dCalls.length === 1 && moved2.sia_key === `private/images/${MV}.webp`);
  check('s3d public urls and anyReadable ignore the write driver', sia.anyReadable() === true
    && mirror.publicUrl('s3d', 'images', 'a.webp') === 'https://s3d.example/images/a.webp');
  config.SIA_SDK_APP_KEY = process.env.SIA_SDK_APP_KEY;

  const sdkJob = '01J0000000000000000000000D';
  await jobsSvc.create(sdkJob, {
    state: 'ready', media_type: 'image', visibility: 'public', url: `http://x/images/${sdkJob}.webp`,
    storage_backend: 'sia_sdk', sia_key: 'abc', mirror_state: 'published',
  });
  const sdkMove = await media.reconcileSia({ id: sdkJob, kind: 'images', file: `${sdkJob}.webp`, target: 'private' });
  check('reconcileSia ignores sdk objects', JSON.stringify(sdkMove) === '{}'
    && (await jobsSvc.get(sdkJob)).mirror_state === 'published');

  const cutoff = new Date(Date.now() - 1000);
  await sdk.prune(cutoff);
  check('sdk.prune passes the cutoff to pruneSlabs', fake.pruned === 1 && fake.pruneBefore === cutoff);

  process.env.SIA_SDK_APP_KEY = '';
  ['../src/config', '../src/services/sia/sdk', '../src/services/sia'].forEach((m) => {
    delete require.cache[require.resolve(m)];
  });
  check('no app key means no write backend', require('../src/services/sia').writeBackend() === null);

  console.log(`\n${passed} checks passed`);
  fs.rmSync(tmp, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
