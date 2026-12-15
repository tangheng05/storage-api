const fsp = require('fs/promises');
const path = require('path');

const config = require('../config');
const jobs = require('./jobs');
const queue = require('./queue');
const sia = require('./sia');
const s5 = require('./s5');
const s5blob = require('./s5blob');
const logger = require('./logger');
const { exists } = require('../utils/fs');

// Backend routing by visibility: public -> S5 (content addressed, impossible
// to retract), premium -> Sia (private, real delete). A CID is the
// permission, so content-addressed media can never be paywalled -- media.js
// refuses to make a public file premium, and processor.js scans S5 stricter.

// Per-slot: a video and its thumbnail are separate objects and one can fail
// without the other. Sharing a key left deleted videos' thumbnails live.
const SLOTS = {
  main: {
    cid: 's5_cid',
    key: 'sia_key',
    backend: 'storage_backend',
    state: 'mirror_state',
    error: 'mirror_error',
    since: 'packing_since',
  },
  thumb: {
    cid: 's5_thumb_cid',
    key: 'sia_thumb_key',
    backend: 'thumb_backend',
    state: 'thumb_state',
    error: 'thumb_error',
    since: 'thumb_packing_since',
  },
};

// null means local disk only, which is a supported state.
function backendFor({ mediaType, visibility = 'public' }) {
  // Sold files are private: Sia when opted in, never S5, whose CID is a permanent public grant.
  if (mediaType === 'file') return config.SIA_MIRROR_TYPES.includes('file') ? sia.writeBackend() : null;
  // Before the visibility branch so no flag combination sends text to S5,
  // which can never erase anything.
  if (mediaType === 'document') return sia.writeBackend();
  if (visibility === 'private') {
    return config.SIA_MIRROR_TYPES.includes(mediaType) ? sia.writeBackend() : null;
  }
  if (s5.enabled() && config.S5_TYPES.includes(mediaType)) return 's5';
  if (config.SIA_MIRROR_TYPES.includes(mediaType)) return sia.writeBackend();
  return null;
}

function targetsS5({ mediaType, visibility = 'public' }) {
  return backendFor({ mediaType, visibility }) === 's5';
}

// Separate from isImmutable on purpose: deferring where the bytes go must not
// relax what the scanner judged them against.
function deferred({ mediaType, visibility = 'public', defer }) {
  if (!targetsS5({ mediaType, visibility })) return false;
  return defer === undefined ? config.S5_PROMOTE_ON_PUBLISH : !!defer;
}

// Picks the scanner's thresholds. Only ever true for S5.
const isImmutable = targetsS5;

// Null unless S5_EXPOSE_CID: a CID handed to a client can be fetched from any
// S5 node forever with no route back, so exposing it can't be undone later.
// A forever job is the exception: its CID is already public in the Arweave
// data item's tags, and the main API needs it for the chain record.
function publicCid(job) {
  if (!job || job.visibility === 'private') return null;
  if (!config.S5_EXPOSE_CID && !job.arweave_id) return null;
  return job.s5_cid || null;
}

// Opt-in via SIA_PUBLIC_BASE_URL; without it the push is backup-only and the
// URL stays local. S5 has no such mode.
function s3dServing() {
  return sia.readable('s3d') && !!config.SIA_PUBLIC_BASE_URL;
}

function publicUrl(backend, kind, file) {
  if (backend === 's5') return `${config.MEDIA_CDN_BASE_URL}/${kind}/${file}`;
  if (backend === 's3d' && s3dServing()) return `${config.SIA_PUBLIC_BASE_URL}/${kind}/${file}`;
  return null;
}

// `url` null means caller keeps its local one; a backend failure is never
// fatal since the local file is already written and the boot sweep retries.
async function publish({
  id, kind, mediaType, file, filePath, visibility = 'public', slot = 'main',
  force = false, defer, current = null,
}) {
  const fields = SLOTS[slot];
  const backend = backendFor({ mediaType, visibility });

  if (!backend) {
    return { url: null, patch: { [fields.state]: 'skipped' } };
  }

  // Already the URL S5 will serve, so /promote changes nothing downstream.
  // `force` is /promote itself: without it the deferral would refuse the very
  // push it exists to postpone.
  if (!force && deferred({ mediaType, visibility, defer })) {
    return {
      url: publicUrl('s5', kind, file),
      patch: { [fields.state]: 'deferred', [fields.error]: null },
    };
  }

  const name = backend === 's5' ? null : sia.buildKey({ kind, file, visibility });

  try {
    if (backend === 's5') {
      const { cid, bytes } = await s5.putFile({ filePath });
      logger.info({ id, cid, bytes, slot }, 'published to s5');
      return {
        url: publicUrl('s5', kind, file),
        patch: {
          [fields.backend]: 's5',
          [fields.cid]: cid,
          [fields.state]: 'published',
          [fields.error]: null,
        },
      };
    }

    // A slab costs the same however little is in it, so files wait to share one.
    const { size } = backend === 'sia_sdk' ? await fsp.stat(filePath) : { size: 0 };
    const direct = config.SIA_SDK_DIRECT_MIN_BYTES > 0 && size >= config.SIA_SDK_DIRECT_MIN_BYTES;
    if (backend === 'sia_sdk' && !direct) {
      // eslint-disable-next-line global-require
      require('./sia/packer').note(size);
      return {
        url: null,
        patch: {
          [fields.state]: 'packing',
          [fields.error]: null,
          [fields.since]: new Date().toISOString(),
        },
      };
    }

    const { ref, bytes } = await sia.put(backend, { name, filePath });
    logger.info({ id, key: ref, bytes, slot }, `published to ${backend}`);
    return {
      url: publicUrl(backend, kind, file),
      patch: {
        [fields.backend]: backend,
        [fields.key]: ref,
        [fields.state]: 'published',
        [fields.error]: null,
      },
    };
  } catch (err) {
    logger.error({ id, backend, slot, err: err.message }, 'publish failed, serving locally');
    // An existing copy keeps its backend and key; they still describe the last good one.
    const hasCopy = !!(current && (current[fields.key] || current[fields.cid]));
    return {
      url: backend === 's5' ? publicUrl('s5', kind, file) : null,
      patch: {
        ...(hasCopy ? {} : {
          [fields.backend]: backend,
          // Recorded even on failure so the retry knows where it was headed.
          ...(backend === 's3d' ? { [fields.key]: name } : {}),
        }),
        [fields.state]: 'failed',
        [fields.error]: err.message,
      },
    };
  }
}

// A thumb without thumb_backend predates the SDK driver, so it can only be on s3d.
function slotBackend(job, slot) {
  if (slot === 'thumb') return job.thumb_backend ? sia.backendOf(job.thumb_backend) : 's3d';
  return sia.backendOf(job[SLOTS[slot].backend]);
}

async function presentOnSdk(job, slot, filePath) {
  const key = job[SLOTS[slot].key];
  if (!key || slotBackend(job, slot) !== 'sia_sdk' || !sia.readable('sia_sdk')) return false;
  try {
    const remote = await sia.head('sia_sdk', key);
    return remote !== null && remote.bytes === (await fsp.stat(filePath)).size;
  } catch (err) {
    // Unknown, so assume present rather than upload a duplicate.
    logger.warn({ id: job.id, slot, err: err.message }, 'could not check the existing sdk object');
    return true;
  }
}

// Once `patch` is persisted, removes the object it replaced if that was a different one. Never throws.
async function dropReplaced(job, slot, patch) {
  const fields = SLOTS[slot];
  const oldKey = job[fields.key];
  const newKey = patch[fields.key];
  if (!oldKey || !newKey) return;
  const oldBackend = slotBackend(job, slot);
  if (oldBackend === patch[fields.backend] && oldKey === newKey) return;

  try {
    if (!sia.readable(oldBackend)) throw new Error(`${oldBackend} is not usable`);
    await sia.remove(oldBackend, oldKey);
    logger.info({ id: job.id, key: oldKey, slot }, `replaced object deleted from ${oldBackend}`);
  } catch (err) {
    logger.error(
      { id: job.id, key: oldKey, slot, err: err.message },
      `REPLACED ${oldBackend.toUpperCase()} OBJECT NOT DELETED, remove it manually`,
    );
  }
}

/*
| `states` names the slot states to act on; without it, force means "any slot
| that was ever attempted" (the verify script re-pushing a 'published' slot it
| found missing) and otherwise only 'failed' is retried.
|
| force also bypasses the publish deferral, because a caller reaching here is
| the event the deferral was waiting for.
*/
async function retry(id, { force = false, states = null } = {}) {
  const job = await jobs.get(id);
  if (!job) return;

  for (const slot of ['main', 'thumb']) {
    const fields = SLOTS[slot];
    const state = job[fields.state];
    const wanted = states ? states.includes(state) : (force ? !!state : state === 'failed');
    // The packer owns a packing slot; re-publishing it would only reset its age.
    if (!wanted || state === 'packing') continue;

    const target = slotTarget(job, slot);
    if (!target) continue;
    const { file, filePath } = target;

    // eslint-disable-next-line no-await-in-loop
    if (!(await exists(filePath))) {
      // eslint-disable-next-line no-await-in-loop
      await jobs.patch(id, {
        [fields.state]: 'orphaned',
        [fields.error]: 'local file missing, nothing to upload',
      });
      logger.warn({ id, slot, filePath }, 'publish retry skipped, local file missing');
      continue;
    }

    // A forced re-push of an SDK object still on the indexer would only duplicate it.
    // eslint-disable-next-line no-await-in-loop
    if (force && state === 'published' && (await presentOnSdk(job, slot, filePath))) continue;

    // eslint-disable-next-line no-await-in-loop
    const { patch } = await publish({
      id,
      kind: target.kind,
      mediaType: job.media_type,
      file,
      filePath,
      // The job's own visibility for both slots: a paywalled video's poster
      // frame is paywalled content, and 'public' here put it on S5 for good.
      visibility: job.visibility || 'public',
      slot,
      force,
      current: job,
    });
    // Never recreates: a job deleted during the push gets what it pushed taken back.
    // eslint-disable-next-line no-await-in-loop
    if (!(await jobs.patch(id, patch))) {
      // eslint-disable-next-line no-await-in-loop
      await purge({ ...job, ...patch }).catch(() => {});
      logger.warn({ id, slot }, 'job deleted during a publish retry, withdrawn');
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    await dropReplaced(job, slot, patch);
    logger.info({ id, slot, state: patch[fields.state] }, 'publish retry finished');
  }
}

const KINDS = {
  video: 'videos', audio: 'audio', image: 'images', document: 'documents', file: 'files',
};
function kindFor(mediaType) {
  return KINDS[mediaType] || 'videos';
}

// Where a slot's local file lives, or null when the job does not say.
function slotTarget(job, slot) {
  const file = slot === 'thumb' ? `${job.id}.jpg` : fileFromJob(job);
  if (!file) return null;
  const filePath = slot === 'thumb' ? path.join(config.THUMBS_DIR, file) : localPathFor(job, file);
  if (!filePath) return null;
  return { file, filePath, kind: slot === 'thumb' ? 'thumbnails' : kindFor(job.media_type) };
}

function fileFromJob(job) {
  if (!job || !job.url) return null;
  try {
    return path.basename(new URL(job.url).pathname);
  } catch {
    return null;
  }
}

function localPathFor(job, file) {
  const priv = job.visibility === 'private';
  switch (job.media_type) {
    // One directory: a document has no public variant.
    case 'document':
      return path.join(config.DOCUMENTS_DIR, file);
    case 'file':
      return path.join(config.PRIVATE_FILES_DIR, file);
    case 'image':
      return path.join(priv ? config.PRIVATE_IMAGES_DIR : config.IMAGES_DIR, file);
    case 'audio':
      return path.join(priv ? config.PRIVATE_AUDIO_DIR : config.AUDIO_DIR, file);
    case 'video':
      return path.join(priv ? config.PRIVATE_VIDEOS_DIR : config.VIDEOS_DIR, file);
    default:
      return null;
  }
}

// Capped and on its own lane so a long outage cannot crowd out live uploads.
function recoverOnBoot() {
  if (!sia.enabled() && !s5.enabled()) return;

  // 'orphaned' excluded: its local file is gone, so it would spin every boot.
  const pending = jobs
    .listByState(['ready'])
    // 'pending' is a promote that was enqueued but not finished before restart.
    .filter((job) => ['failed', 'pending'].includes(job.mirror_state)
      || ['failed', 'pending'].includes(job.thumb_state))
    .slice(0, config.PUBLISH_RECOVER_LIMIT);

  if (!pending.length) return;

  logger.info({ count: pending.length }, 'requeueing unfinished publishes');
  pending.forEach((job) => {
    queue.push(
      () => retry(job.id, { force: true, states: ['failed', 'pending'] }),
      queue.PUBLISH_LANE,
    );
  });
}

/*
| Destroys an S5 blob by deleting it from the bucket the node stores it in --
| ours. S5 documents no unpin, but it does not have to: we own the bytes.
|
| Refuses when another job shares the blob. S5 names blobs by their own hash,
| so two identical uploads are one stored object and deleting for one job would
| take the other's bytes with it.
|
| Both objects go: the blob and the .obao verification tree beside it.
*/
async function deleteS5Blob({ id, cid, slot }) {
  if (!config.S5_BLOB_DELETE_ENABLED) return 'delete-disabled';
  if (!s5blob.enabled()) return 'no-blob-store';

  const key = s5.blobKeyFor(cid);
  if (!key) {
    logger.error({ id, cid, slot }, 'cannot derive a blob key from this CID');
    return 'unresolvable';
  }

  let shared;
  try {
    shared = await jobs.usedByOther(cid, id);
  } catch (err) {
    logger.error({ id, cid, slot, err: err.message }, 'could not check whether the blob is shared');
    return 'share-check-failed';
  }
  if (shared) {
    logger.warn({ id, cid, slot }, 'blob kept: another job still uses these bytes');
    return 'shared';
  }

  try {
    await s5blob.deleteObject({ key });
    await s5blob.deleteObject({ key: `${key}.obao` });
    logger.info({ id, cid, key, slot }, 'blob deleted, the CID no longer resolves');
    return 'deleted';
  } catch (err) {
    logger.error({ id, cid, key, slot, err: err.message }, 'blob delete failed, content still fetchable');
    return 'failed';
  }
}

// Per-slot report, not a boolean: the caller has to be able to tell a user what
// actually happened to their bytes. Never throws: a local delete must succeed
// even if a backend is down.
async function purge(job) {
  const report = {};
  if (!job) return report;

  for (const slot of ['main', 'thumb']) {
    const fields = SLOTS[slot];
    const cid = job[fields.cid];
    const key = job[fields.key];

    // Both identifiers are acted on -- a job re-routed between backends keeps the old one.
    const done = [];

    if (cid) {
      // The node's own index; best effort and off by default, since S5
      // documents no route for it. The blob delete below is what matters.
      // eslint-disable-next-line no-await-in-loop
      const unpinned = await s5.unpin(cid);
      if (unpinned === 'unpinned') done.push('s5:unpinned');

      // eslint-disable-next-line no-await-in-loop
      const blob = await deleteS5Blob({ id: job.id, cid, slot });
      done.push(`s5:${blob}`);
      if (blob !== 'deleted' && blob !== 'shared') {
        logger.error(
          { id: job.id, cid, slot, blob },
          'S5 CONTENT NOT RETRACTED, it remains fetchable by CID',
        );
      }
    }

    const backend = slotBackend(job, slot);
    if (key && sia.readable(backend)) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await sia.remove(backend, key);
        done.push(`${backend}:deleted`);
        logger.info({ id: job.id, key, slot }, `deleted from ${backend}`);
      } catch (err) {
        done.push(`${backend}:failed`);
        logger.error(
          { id: job.id, key, slot, err: err.message },
          `${backend.toUpperCase()} OBJECT NOT DELETED, remove it manually`,
        );
      }
    }

    if (done.length) report[slot] = done.join(', ');
  }

  // Not a step that ran: a statement of what cannot be done. Our copies are
  // gone; the data item is not ours to remove, and the caller must say so.
  if (job.arweave_id) report.arweave = `permanent:${job.arweave_id}`;

  return report;
}

module.exports = {
  publicCid,
  publish,
  retry,
  purge,
  slotBackend,
  dropReplaced,
  recoverOnBoot,
  backendFor,
  isImmutable,
  targetsS5,
  deferred,
  publicUrl,
  localPathFor,
  fileFromJob,
  slotTarget,
  kindFor,
  SLOTS,
};
