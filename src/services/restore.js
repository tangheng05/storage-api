const fs = require('fs');
const fsp = require('fs/promises');
const crypto = require('crypto');
const path = require('path');

const mirror = require('./mirror');
const sia = require('./sia');
const logger = require('./logger');

// path -> promise, so a burst of requests for one missing file downloads it once.
const inflight = new Map();

// Bounds what anonymous /cdn requests for many missing files can start.
const MAX_ACTIVE = 2;
const RETRY_AFTER_MS = 10 * 60 * 1000;
const failedAt = new Map();
let active = 0;
const waiting = [];

async function limited(fn) {
  while (active >= MAX_ACTIVE) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { waiting.push(resolve); });
  }
  active += 1;
  try {
    return await fn();
  } finally {
    active -= 1;
    const next = waiting.shift();
    if (next) next();
  }
}

const sha256File = (p) => new Promise((resolve, reject) => {
  const hash = crypto.createHash('sha256');
  fs.createReadStream(p).on('data', (c) => hash.update(c)).on('error', reject)
    .on('end', () => resolve(hash.digest('hex')));
});

async function download(job, slot, filePath) {
  const key = job[mirror.SLOTS[slot].key];
  const backend = mirror.slotBackend(job, slot);
  if (!key || !sia.readable(backend)) return false;

  // Fetched beside the target and renamed in, so a reader never sees half a file.
  const tmp = `${filePath}.restoring-${crypto.randomBytes(4).toString('hex')}`;
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  try {
    await sia.getToFile(backend, { ref: key, filePath: tmp });
    // Only the main slot has a recorded commitment; a file job's size is its stored size.
    if (slot === 'main') {
      const bad = async (reason, expected, got) => {
        logger.error({ id: job.id, key, expected, got }, `restored ${job.media_type} ${reason}`);
        const err = new Error(`restored_${job.media_type}_hash_mismatch`);
        err.status = 502;
        throw err;
      };
      if (job.sha256) {
        const got = await sha256File(tmp);
        if (got !== job.sha256) await bad('does not match its commitment', job.sha256, got);
      } else if (job.media_type === 'file' && job.size) {
        const { size } = await fsp.stat(tmp);
        if (size !== job.size) await bad('has the wrong size', job.size, size);
      }
    }
    await fsp.rename(tmp, filePath);
  } finally {
    await fsp.rm(tmp, { force: true });
  }
  logger.info({ id: job.id, key, slot }, `${job.media_type} restored from ${mirror.slotBackend(job, slot)}`);
  return true;
}

// Throws on a failed download or a mismatch (err.status 502); false when there is nothing to restore from.
function restore(job, slot, filePath) {
  if (!inflight.has(filePath)) {
    const run = limited(() => download(job, slot, filePath)).finally(() => inflight.delete(filePath));
    inflight.set(filePath, run);
  }
  return inflight.get(filePath);
}

// Never throws: the caller answers 404 as it would for any missing file.
async function restoreIfPublished(job, slot, filePath) {
  if (job[mirror.SLOTS[slot].state] !== 'published') return false;
  if (Date.now() - (failedAt.get(filePath) || 0) < RETRY_AFTER_MS) return false;
  try {
    const restored = await restore(job, slot, filePath);
    failedAt.delete(filePath);
    return restored;
  } catch (err) {
    failedAt.set(filePath, Date.now());
    logger.warn({ id: job.id, slot, err: err.message }, 'could not restore the local copy from Sia');
    return false;
  }
}

module.exports = { restore, restoreIfPublished };
