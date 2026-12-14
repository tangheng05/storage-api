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

process.env.UPLOAD_API_KEY = process.env.UPLOAD_API_KEY || 'sia-test';
process.env.SIA_ENABLED = 'true';
process.env.SIA_DRIVER = 'sdk';
process.env.SIA_SDK_APP_KEY = crypto.randomBytes(32).toString('hex');
process.env.SIA_S3_ENDPOINT = 'http://127.0.0.1:9';
process.env.SIA_S3_BUCKET = 'serey';
process.env.SIA_S3_ACCESS_KEY = 'ak';
process.env.SIA_S3_SECRET_KEY = 'sk';
process.env.S5_ENABLED = 'false';
// Every test file is bigger than this, so it uploads directly instead of waiting to be packed.
process.env.SIA_SDK_PACK_MIN_BYTES = '1';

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
    guard() {
      if (fake.down) throw new Error('app error: indexer unreachable');
    },
    async uploadPath(obj, filePath) {
      fake.guard();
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

  process.env.SIA_SDK_APP_KEY = '';
  ['../src/config', '../src/services/sia/sdk', '../src/services/sia'].forEach((m) => {
    delete require.cache[require.resolve(m)];
  });
  check('no app key means no write backend', require('../src/services/sia').writeBackend() === null);

  console.log(`\n${passed} checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
