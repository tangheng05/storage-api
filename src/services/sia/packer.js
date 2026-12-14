const fsp = require('fs/promises');

const config = require('../../config');
const jobs = require('../jobs');
const queue = require('../queue');
const logger = require('../logger');
const mirror = require('../mirror');
const sia = require('./index');
const sdk = require('./sdk');

// Small SDK uploads wait here until they fill a slab (or get old enough that
// waiting costs more than the padding), then go up as one packed upload.

const BACKEND = 'sia_sdk';

let scheduled = false;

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
    } catch {
      // Left null: flush marks it orphaned.
    }
  }));
  return entries;
}

function due(entries) {
  const total = entries.reduce((sum, e) => sum + (e.bytes || 0), 0);
  if (total >= config.SIA_SDK_PACK_MIN_BYTES) return true;
  const oldest = Math.min(...entries.map((e) => Date.parse(e.since) || Date.now()));
  return Date.now() - oldest >= config.SIA_SDK_PACK_MAX_AGE_HOURS * 60 * 60 * 1000;
}

function withdraw(ref) {
  return sia.remove(BACKEND, ref).catch((err) => {
    logger.error({ ref, err: err.message }, 'packed object left on Sia for a deleted job, remove it manually');
  });
}

// Never throws: it runs on the publish lane and from a script.
async function flush({ force = false } = {}) {
  const outcome = { state: 'idle', published: 0, failed: 0, orphaned: 0 };
  try {
    const entries = await collect();
    if (!entries.length) return outcome;
    if (!force && !due(entries)) return { ...outcome, state: 'waiting' };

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

    let results;
    try {
      results = await sdk.putPacked(present);
    } catch (err) {
      results = present.map(() => ({ error: err }));
    }

    for (let i = 0; i < present.length; i += 1) {
      const { id, slot } = present[i];
      const fields = mirror.SLOTS[slot];
      const { ref, error } = results[i];
      if (error) {
        outcome.failed += 1;
        logger.error({ id, slot, err: error.message }, 'packed upload failed, will retry');
        // eslint-disable-next-line no-await-in-loop
        await jobs.patch(id, { [fields.error]: error.message }).catch(() => {});
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const patched = await jobs.patch(id, {
        [fields.key]: ref,
        [fields.state]: 'published',
        [fields.error]: null,
        [fields.since]: null,
      });
      if (!patched) {
        logger.warn({ id, slot }, 'job deleted during a packed upload, withdrawn');
        // eslint-disable-next-line no-await-in-loop
        await withdraw(ref);
        continue;
      }
      outcome.published += 1;
    }
    if (outcome.published) {
      logger.info({ files: outcome.published, failed: outcome.failed }, 'packed upload finished');
    }
    return { ...outcome, state: outcome.failed && !outcome.published ? 'failed' : 'flushed' };
  } catch (err) {
    logger.error({ err: err.message }, 'packer flush failed');
    return { ...outcome, state: 'failed' };
  }
}

// One pending flush at a time. A slot whose 'packing' patch lands after the
// flush has looked is picked up by the next publish or the hourly tick.
function schedule() {
  if (scheduled) return;
  scheduled = true;
  queue.push(() => {
    scheduled = false;
    return flush();
  }, queue.PUBLISH_LANE);
}

module.exports = { collect, due, flush, schedule };
