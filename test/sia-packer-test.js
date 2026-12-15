#!/usr/bin/env node
/*
| Sia SDK packer test: node test/sia-packer-test.js (no framework, just run it).
| Drives mirror.publish and src/services/sia/packer.js against an in-memory
| fake of the SDK's packed upload. Proves when we flush and what we record,
| NOT that a real indexer packs this way; scripts/sia-sdk-status.js --flush does.
*/
process.env.STORAGE_TEST = '1';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sia-packer-test-'));
process.env.UPLOAD_API_KEY = process.env.UPLOAD_API_KEY || 'sia-test';
process.env.SIA_ENABLED = 'true';
process.env.SIA_DRIVER = 'sdk';
process.env.SIA_SDK_APP_KEY = crypto.randomBytes(32).toString('hex');
process.env.SIA_SDK_SLAB_BYTES = '1024';
process.env.SIA_SDK_PACK_MAX_AGE_HOURS = '24';
process.env.JOBS_DIR = path.join(dir, 'jobs');
process.env.DOCUMENTS_DIR = path.join(dir, 'documents');
process.env.S5_ENABLED = 'false';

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
    objects,
    direct: 0,
    packs: [],
    pruned: 0,
    async pruneSlabs(before) {
      fake.pruned += 1;
      fake.pruneBefore = before;
    },
    failFinalize: false,
    onFinalize: null,
    async uploadPath(obj, filePath) {
      fake.direct += 1;
      return fake.make(fs.readFileSync(filePath));
    },
    make(bytes) {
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
    uploadPacked() {
      const files = [];
      const upload = {
        cancelled: false,
        async addPath(p) {
          files.push(fs.readFileSync(p));
        },
        async finalize() {
          if (fake.failFinalize) throw new Error('app error: indexer unreachable');
          if (fake.onFinalize) await fake.onFinalize();
          fake.packs.push(files.length);
          return files.map((b) => fake.make(b));
        },
        cancel() { upload.cancelled = true; },
      };
      fake.lastUpload = upload;
      return upload;
    },
    async pinObject(obj) {
      objects.set(obj.id(), obj.entry);
    },
    async deleteObject(id) {
      if (!objects.delete(id)) throw new Error(`app error: Api(404, "object ${id} not found")`);
    },
    async objectEventSummaries(cursor) {
      if (cursor) return [];
      return [...objects.values()].map((e, i) => ({
        id: e.id,
        deleted: false,
        updatedAt: new Date(i),
        object: { size: BigInt(e.bytes.length), metadata: Buffer.from(JSON.stringify(e.metadata)) },
      }));
    },
  };
  return fake;
}

async function main() {
  const jobs = require('../src/services/jobs');
  const mirror = require('../src/services/mirror');
  const packer = require('../src/services/sia/packer');
  const queue = require('../src/services/queue');
  const sdk = require('../src/services/sia/sdk');
  const config = require('../src/config');

  // Recorded, never run, so no background flush races the checks.
  const pushed = [];
  queue.push = (task, lane) => pushed.push([task, lane]);

  const fake = fakeSdk();
  sdk.useClient(fake);
  fs.mkdirSync(config.JOBS_DIR, { recursive: true });
  fs.mkdirSync(config.DOCUMENTS_DIR, { recursive: true });

  let n = 0;
  // A ready document job whose file is `size` bytes, published the way the route does.
  async function makeDoc(size) {
    n += 1;
    const id = `01J00000000000000000000${String(n).padStart(3, '0')}`;
    const file = `${id}.json`;
    const filePath = path.join(config.DOCUMENTS_DIR, file);
    fs.writeFileSync(filePath, Buffer.alloc(size, n));
    await jobs.create(id, {
      state: 'ready', media_type: 'document', visibility: 'private', url: `http://x/documents/${file}`,
    });
    const { patch } = await mirror.publish({
      id, kind: 'documents', mediaType: 'document', file, filePath, visibility: 'private',
    });
    await jobs.patch(id, patch);
    return { id, file, filePath, patch };
  }
  const slot = async (id) => jobs.get(id);
  const hoursAgo = (h) => new Date(Date.now() - h * 3600 * 1000).toISOString();

  const small = await makeDoc(300);
  check('a small file is marked packing', small.patch.mirror_state === 'packing'
    && !small.patch.sia_key && !('storage_backend' in small.patch));
  packer.note(10 ** 9);
  packer.schedule();
  check('note and schedule do nothing before start', pushed.length === 0);
  check('packing records when it was queued', Date.now() - Date.parse(small.patch.packing_since) < 5000);
  check('nothing is uploaded for a small file', fake.direct === 0 && fake.objects.size === 0);

  const big = await makeDoc(2000);
  check('a file over a slab is packed too', big.patch.mirror_state === 'packing' && fake.direct === 0);

  const fresh = (bytes) => ({ bytes, since: new Date().toISOString() });
  check('due once the last slab is at least 90% full',
    packer.due([fresh(1000)]) && packer.due([fresh(1024)]) && packer.due([fresh(2048)]));
  check('not due while the last slab is mostly empty', !packer.due([fresh(900)]) && !packer.due([fresh(1100)]));

  let result = await packer.flush();
  check('last slab mostly empty and young: no flush', result.state === 'waiting' && fake.packs.length === 0);

  const b = await makeDoc(350);
  const c = await makeDoc(350);
  result = await packer.flush();
  check('last slab nearly full: one packed upload with every file', result.published === 4
    && fake.packs.length === 1 && fake.packs[0] === 4);
  const jobsAfter = await Promise.all([small, big, b, c].map((d) => slot(d.id)));
  const ids = jobsAfter.map((j) => j.sia_key);
  check('all slots published with distinct ids', jobsAfter.every((j) => j.mirror_state === 'published'
    && j.mirror_error === null && j.packing_since === null) && new Set(ids).size === 4
    && ids.every((id) => fake.objects.has(id)));
  check('each id holds its own file and name', [small, big, b, c].every((d, i) => {
    const entry = fake.objects.get(ids[i]);
    return entry.bytes.equals(fs.readFileSync(d.filePath))
      && entry.metadata.name === `private/documents/${d.file}` && entry.metadata.size === entry.bytes.length;
  }));

  const old = await makeDoc(100);
  await jobs.patch(old.id, { packing_since: hoursAgo(25) });
  result = await packer.flush();
  check('under the threshold but old: flushes', result.published === 1 && fake.packs.length === 2);

  const forced = await makeDoc(100);
  check('young single file waits', (await packer.flush()).state === 'waiting');
  result = await packer.flush({ force: true });
  check('force flushes below the threshold', result.published === 1
    && (await slot(forced.id)).mirror_state === 'published');

  const gone = await makeDoc(100);
  fs.rmSync(gone.filePath);
  result = await packer.flush({ force: true });
  const goneJob = await slot(gone.id);
  check('missing local file becomes orphaned', result.orphaned === 1 && goneJob.mirror_state === 'orphaned'
    && !goneJob.sia_key);

  const stuck = await makeDoc(100);
  const before = fake.objects.size;
  fake.failFinalize = true;
  result = await packer.flush({ force: true });
  fake.failFinalize = false;
  const stuckJob = await slot(stuck.id);
  check('a failed packed upload marks the slot failed with the error', result.state === 'failed'
    && stuckJob.mirror_state === 'failed' && /unreachable/.test(stuckJob.mirror_error)
    && stuckJob.packing_since === null && fake.objects.size === before && fake.lastUpload.cancelled);
  await makeDoc(100);
  check('a failed slot does not make the next flush due', (await packer.flush()).state === 'waiting');
  await mirror.retry(stuck.id);
  check('the retry sweep re-queues it as packing with a fresh since', (await slot(stuck.id)).mirror_state === 'packing'
    && Date.now() - Date.parse((await slot(stuck.id)).packing_since) < 5000);
  result = await packer.flush({ force: true });
  check('the next flush picks it up', result.published === 2
    && (await slot(stuck.id)).mirror_state === 'published');

  // Locking: a lock held by another live process, and leftovers that are taken over.
  const lockPath = path.join(dir, '.sia-pack.lock');
  await makeDoc(100);
  fs.writeFileSync(lockPath, '99999999');
  result = await packer.flush({ force: true });
  check('a stale lock is taken over and released', result.published === 1 && !fs.existsSync(lockPath));
  await makeDoc(100);
  fs.writeFileSync(lockPath, String(process.pid));
  const ownLock = await packer.flush({ force: true });
  check('a lock with our own pid is taken over', ownLock.published === 1 && !fs.existsSync(lockPath));
  await makeDoc(100);
  fs.writeFileSync(lockPath, String(process.ppid));
  const stale = new Date(Date.now() - 7 * 60 * 60 * 1000);
  fs.utimesSync(lockPath, stale, stale);
  const oldLock = await packer.flush({ force: true });
  check('a lock older than the max age is taken over even if its pid is alive',
    oldLock.published === 1 && !fs.existsSync(lockPath));
  await makeDoc(100);
  fs.writeFileSync(lockPath, String(process.ppid));
  check('a fresh lock held by another live pid blocks', (await packer.flush({ force: true })).state === 'busy');
  fs.rmSync(lockPath);
  await packer.flush({ force: true });

  // Each object is recorded as soon as it is pinned; a failed record withdraws it.
  const first = await makeDoc(100);
  const second = await makeDoc(100);
  const origPin = fake.pinObject;
  let pins = 0;
  let recordedAtSecondPin = -1;
  fake.pinObject = async (obj) => {
    pins += 1;
    if (pins === 2) {
      const states = await Promise.all([first, second].map((j) => slot(j.id)));
      recordedAtSecondPin = states.filter((j) => j.mirror_state === 'published').length;
    }
    return origPin.call(fake, obj);
  };
  await packer.flush({ force: true });
  fake.pinObject = origPin;
  check('each object is recorded before the next is pinned', recordedAtSecondPin === 1);

  const bad = await makeDoc(100);
  const good = await makeDoc(100);
  const realPatch = jobs.patch;
  const sizeRec = fake.objects.size;
  jobs.patch = async (id, patch) => {
    if (id === bad.id && patch.mirror_state === 'published') throw new Error('disk full');
    return realPatch(id, patch);
  };
  result = await packer.flush({ force: true });
  jobs.patch = realPatch;
  check('a throwing patch withdraws that object and the loop goes on', result.published === 1
    && fake.objects.size === sizeRec + 1 && (await slot(good.id)).mirror_state === 'published'
    && (await slot(bad.id)).mirror_state === 'packing');
  await packer.flush({ force: true });

  const sizeBefore = fake.objects.size;
  const doomed = await makeDoc(100);
  const keeper = await makeDoc(100);
  fake.onFinalize = async () => { await jobs.remove(doomed.id); };
  result = await packer.flush({ force: true });
  fake.onFinalize = null;
  check('a job deleted mid-flight has its object removed', result.published === 1
    && fake.objects.size === sizeBefore + 1 && !(await jobs.get(doomed.id))
    && (await slot(keeper.id)).mirror_state === 'published');

  await makeDoc(100);
  const queued = pushed.length;
  mirror.recoverOnBoot();
  check('recoverOnBoot ignores packing slots', pushed.length === queued);

  packer.start();
  check('start queues the boot flush on the publish lane', pushed.length === 1
    && pushed[0][1] === queue.PUBLISH_LANE);
  await pushed[0][0]();
  await packer.flush({ force: true });
  await makeDoc(100);
  check('a small upload queues nothing', pushed.length === 1);
  packer.note(824);
  packer.note(50);
  check('note queues one flush once the last slab is 90% full', pushed.length === 2);
  await pushed[1][0]();
  packer.note(10);
  check('a flush resyncs the running total with what is really waiting', pushed.length === 2);
  packer.schedule();
  check('schedule queues again once the flush has run', pushed.length === 3);

  await pushed[pushed.length - 1][0]();
  const pre = pushed.length;
  await packer.tick();
  check('the hourly tick queues a flush on the publish lane', pushed.length === pre + 1
    && pushed[pre][1] === queue.PUBLISH_LANE && fake.pruned === 0);
  const prunedBefore = fake.pruned;
  await pushed[pre][0]();
  const age = Date.now() - fake.pruneBefore.getTime();
  check('the queued flush prunes with a 24h cutoff', fake.pruned === prunedBefore + 1
    && Math.abs(age - 24 * 60 * 60 * 1000) < 60 * 1000);
  let lockedDuring = false;
  fake.pruneSlabs = async () => { lockedDuring = fs.existsSync(lockPath); };
  await packer.flush({ prune: true });
  check('prune runs while the lock is held', lockedDuring && !fs.existsSync(lockPath));
  let busyPruned = false;
  fake.pruneSlabs = async () => { busyPruned = true; };
  fs.writeFileSync(lockPath, String(process.ppid));
  check('a busy flush does not prune', (await packer.flush({ prune: true })).state === 'busy' && !busyPruned);
  fs.rmSync(lockPath);
  fake.pruneSlabs = async () => { throw new Error('indexer down'); };
  check('a failing prune never throws', (await packer.flush({ prune: true })).state !== 'failed');

  const listed = await sdk.listObjects();
  check('listObjects returns names from the change feed', listed.length === fake.objects.size
    && listed.every((o) => /^private\/documents\//.test(o.name)));

  const report = await mirror.purge(await slot((await makeDoc(100)).id));
  check('purge of a packing slot has nothing to delete on Sia', JSON.stringify(report) === '{}');

  console.log(`\n${passed} checks passed`);
  fs.rmSync(dir, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
