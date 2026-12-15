const fsp = require('fs/promises');
const path = require('path');

const config = require('../../config');
const jobs = require('../jobs');
const queue = require('../queue');
const logger = require('../logger');
const mirror = require('../mirror');
const sia = require('./index');
const sdk = require('./sdk');

// Queues SDK uploads until the batch fills its slabs or ages out. Objects span slabs, so only the total matters.

const BACKEND = 'sia_sdk';

// Flushed batches waste under 10% of the slabs they are charged for.
const FILL = 0.9;

const PRUNE_MIN_AGE_MS = 24 * 60 * 60 * 1000;

const LOCK_PATH = path.join(path.dirname(config.JOBS_DIR), '.sia-pack.lock');

let scheduled = false;
let pruneNext = false;
let started = false;
let queuedBytes = 0;

// Every 'packing' slot with its local file size; bytes is null when the file is gone.
async function collect() {
  const entries = [];
  const sizes = [];
  jobs.listByState(['ready']).forEach((job) => {
    Object.entries(mirror.SLOTS).forEach(([slot, fields]) => {
      if (job[fields.state] !== 'packing') return;
      const target = mirror.slotTarget(job, slot);
      if (!target) return;
      entries.push({
        job,
        id: job.id,
        slot,
        filePath: target.filePath,
        name: sia.buildKey({ kind: target.kind, file: target.file, visibility: job.visibility || 'public' }),
        since: job[fields.since] || job.updated_at || job.created_at,
        bytes: null,
      });
      sizes.push(entries[entries.length - 1]);
    });
  });
  await Promise.all(sizes.map(async (entry) => {
    try {
      Object.assign(entry, { bytes: (await fsp.stat(entry.filePath)).size });
    } catch (err) {
      // Left null only when the file is gone, so flush orphans it; any other error waits for the next flush.
      if (err.code !== 'ENOENT') Object.assign(entry, { skip: true });
    }
  }));
  return entries.filter((entry) => !entry.skip);
}

const totalBytes = (entries) => entries.reduce((sum, e) => sum + (e.bytes || 0), 0);

function slabsFull(total) {
  const charged = Math.ceil(total / config.SIA_SDK_SLAB_BYTES) * config.SIA_SDK_SLAB_BYTES;
  return total > 0 && total >= charged * FILL;
}

function due(entries) {
  if (slabsFull(totalBytes(entries))) return true;
  const oldest = Math.min(...entries.map((e) => Date.parse(e.since) || Date.now()));
  return Date.now() - oldest >= config.SIA_SDK_PACK_MAX_AGE_HOURS * 60 * 60 * 1000;
}

function withdraw(ref) {
  return sia.remove(BACKEND, ref).catch((err) => {
    logger.error({ ref, err: err.message }, 'packed object left on Sia for a deleted job, remove it manually');
  });
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// A flush that outlives this is wedged, whatever its pid says.
const LOCK_MAX_AGE_MS = 6 * 60 * 60 * 1000;

// An empty lock may be one another process has opened but not yet written its pid to.
async function justCreated() {
  const stat = await fsp.stat(LOCK_PATH).catch(() => null);
  return !!stat && Date.now() - stat.mtimeMs < 60 * 1000;
}

async function tooOld() {
  const stat = await fsp.stat(LOCK_PATH).catch(() => null);
  return !!stat && Date.now() - stat.mtimeMs > LOCK_MAX_AGE_MS;
}

// Exclusive across processes: the server and `sia-sdk-status.js --flush` must not pack the same slots twice.
async function acquireLock() {
  await fsp.mkdir(path.dirname(LOCK_PATH), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const handle = await fsp.open(LOCK_PATH, 'wx');
      // eslint-disable-next-line no-await-in-loop
      await handle.writeFile(String(process.pid));
      // eslint-disable-next-line no-await-in-loop
      await handle.close();
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      // eslint-disable-next-line no-await-in-loop
      const pid = parseInt(await fsp.readFile(LOCK_PATH, 'utf8').catch(() => ''), 10);
      // Flushes in one process are serialized, so our own pid is a leftover from before a restart.
      // eslint-disable-next-line no-await-in-loop
      const held = pid ? pid !== process.pid && alive(pid) && !(await tooOld()) : await justCreated();
      if (held) return false;
      // eslint-disable-next-line no-await-in-loop
      await fsp.rm(LOCK_PATH, { force: true });
    }
  }
  return false;
}

// Never throws: it runs on the publish lane and from a script.
async function flush({ force = false, prune = false } = {}) {
  const outcome = { state: 'idle', published: 0, failed: 0, orphaned: 0 };
  let locked = false;
  try {
    locked = await acquireLock();
    if (!locked) return { ...outcome, state: 'busy' };
    const result = await pack(outcome, force);
    if (prune) await pruneSlabs();
    return result;
  } catch (err) {
    logger.error({ err: err.message }, 'packer flush failed');
    return { ...outcome, state: 'failed' };
  } finally {
    if (locked) await releaseLock();
  }
}

// Never removes a lock another process took over after ours went stale.
async function releaseLock() {
  const pid = parseInt(await fsp.readFile(LOCK_PATH, 'utf8').catch(() => ''), 10);
  if (pid === process.pid) await fsp.rm(LOCK_PATH, { force: true });
}

// Under the flush lock, so no upload is in flight; the cutoff also spares slabs from very recent ones.
async function pruneSlabs() {
  try {
    await sdk.prune(new Date(Date.now() - PRUNE_MIN_AGE_MS));
  } catch (err) {
    logger.error({ err: err.message }, 'sia slab prune failed');
  }
}

async function pack(outcome, force) {
  const entries = await collect();
  queuedBytes = 0;
  if (!entries.length) return outcome;
  if (!force && !due(entries)) {
    queuedBytes = totalBytes(entries);
    return { ...outcome, state: 'waiting' };
  }

  const present = [];
  for (const entry of entries) {
    if (entry.bytes !== null) {
      present.push(entry);
      continue;
    }
    const fields = mirror.SLOTS[entry.slot];
    // eslint-disable-next-line no-await-in-loop
    await jobs.patch(entry.id, {
      [fields.state]: 'orphaned',
      [fields.error]: 'local file missing, nothing to upload',
      [fields.since]: null,
    });
    logger.warn({ id: entry.id, slot: entry.slot }, 'packing skipped, local file missing');
    outcome.orphaned += 1;
  }
  if (!present.length) return { ...outcome, state: 'flushed' };

  // Recorded the moment each object is pinned, so a crash loses at most the one in flight.
  const record = async (i, { ref }) => {
    const { id, slot, job } = present[i];
    const fields = mirror.SLOTS[slot];
    const patch = {
      [fields.backend]: BACKEND,
      [fields.key]: ref,
      [fields.state]: 'published',
      [fields.error]: null,
      [fields.since]: null,
    };
    let patched = null;
    try {
      patched = await jobs.patch(id, patch);
    } catch (err) {
      logger.error({ id, slot, ref, err: err.message }, 'could not record a packed object, withdrawing it');
    }
    if (!patched) {
      logger.warn({ id, slot, ref }, 'packed object not recorded (job gone or patch failed), withdrawn');
      await withdraw(ref);
      return;
    }
    try {
      await mirror.dropReplaced(job, slot, patch);
    } catch (err) {
      logger.error({ id, slot, err: err.message }, 'could not drop the replaced object');
    }
    outcome.published += 1;
  };

  let results;
  try {
    results = await sdk.putPacked(present, record);
  } catch (err) {
    results = present.map(() => ({ error: err }));
  }

  for (let i = 0; i < present.length; i += 1) {
    const { id, slot } = present[i];
    const fields = mirror.SLOTS[slot];
    const { error } = results[i];
    if (!error) continue;
    outcome.failed += 1;
    logger.error({ id, slot, err: error.message }, 'packed upload failed, will retry');
    // Out of the due set; the hourly retry sweep re-queues it with a fresh `since`.
    // eslint-disable-next-line no-await-in-loop
    await jobs.patch(id, {
      [fields.state]: 'failed',
      [fields.error]: error.message,
      [fields.since]: null,
    }).catch(() => {});
  }
  if (outcome.published) {
    logger.info({ files: outcome.published, failed: outcome.failed }, 'packed upload finished');
  }
  return { ...outcome, state: outcome.failed && !outcome.published ? 'failed' : 'flushed' };
}

// One pending flush at a time. A slot whose 'packing' patch lands after the
// flush has looked is picked up by the next flush or the hourly tick.
function schedule({ prune = false } = {}) {
  if (!started) return;
  pruneNext = pruneNext || prune;
  if (scheduled) return;
  scheduled = true;
  queue.push(() => {
    scheduled = false;
    const wantPrune = pruneNext;
    pruneNext = false;
    return flush({ prune: wantPrune });
  }, queue.PUBLISH_LANE);
}

// Called per queued file: a flush is only worth queueing once the slabs are nearly full.
// Age-based flushes are left to the hourly tick, so no upload scans every job.
function note(bytes) {
  if (!started) return;
  queuedBytes += bytes;
  if (slabsFull(queuedBytes)) schedule();
}

// Flush what is due, then release the space of deleted objects, all on the publish lane.
function tick() {
  if (!sia.readable(BACKEND)) return;
  schedule({ prune: true });
}

// Server only: scripts that publish must never flush on their own.
function start() {
  if (started) return;
  started = true;
  if (sia.readable(BACKEND)) schedule();
  setInterval(tick, 60 * 60 * 1000).unref();
}

module.exports = { collect, due, flush, schedule, note, start, tick };
