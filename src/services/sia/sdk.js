const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const config = require('../../config');
const { contentTypeFor } = require('./content-type');

// Sia via the official @siafoundation/sia-storage SDK. Objects have no paths:
// the id the indexer returns is the ref, and our name rides in encrypted metadata.

let clientPromise = null;

function appId() {
  const id = Buffer.from(config.SIA_SDK_APP_ID, 'hex');
  return id.length === 32 ? id : null;
}

function enabled() {
  return !!(config.SIA_ENABLED && config.SIA_SDK_APP_KEY && config.SIA_SDK_INDEXER_URL && appId());
}

// What the indexer shows on its approval screen; shared with scripts/sia-sdk-connect.js.
function appMetadata() {
  const id = appId();
  if (!id) throw new Error('SIA_SDK_APP_ID must be 64 hex characters (32 bytes)');
  return {
    id,
    name: config.SIA_SDK_APP_NAME,
    description: config.SIA_SDK_APP_DESCRIPTION,
    serviceUrl: config.SIA_SDK_SERVICE_URL,
  };
}

async function connect() {
  // Lazy so s3d-only installs never load the native addon.
  // eslint-disable-next-line global-require
  const sia = require('@siafoundation/sia-storage');
  await sia.initSia();
  const builder = new sia.Builder(config.SIA_SDK_INDEXER_URL, appMetadata());
  const sdk = await builder.connected(new sia.AppKey(Buffer.from(config.SIA_SDK_APP_KEY, 'hex')));
  if (!sdk) throw new Error('sia_sdk_not_registered');
  return sdk;
}

function client() {
  if (!clientPromise) {
    clientPromise = connect().catch((err) => {
      clientPromise = null;
      throw err;
    });
  }
  return clientPromise;
}

// Test seam: a fake replaces the real client, null restores it.
function useClient(fake) {
  clientPromise = fake ? Promise.resolve(fake) : null;
}

// The SDK throws plain Errors; a missing object reads `app error: Api(404, "...")`.
function isNotFound(err) {
  return /\bApi\(404,/.test(err && err.message);
}

async function put({ name, filePath }) {
  if (!enabled()) throw new Error('sia_not_configured');
  const { size } = await fsp.stat(filePath);
  const sdk = await client();

  // eslint-disable-next-line global-require
  const { PinnedObject } = require('@siafoundation/sia-storage');
  const obj = await sdk.uploadPath(new PinnedObject(), filePath);
  obj.updateMetadata(Buffer.from(JSON.stringify({ name, contentType: contentTypeFor(name), size })));
  await sdk.pinObject(obj);
  return { ref: obj.id(), bytes: size };
}

/*
| Small files sharing slabs. finalize() returns objects in add order and a
| failed add registers none, so objects line up with the entries that were added.
| Each result is { ref, bytes } or { error }: objects pinned before a failure
| must still be recorded, or they leak quota: onPinned(i, result) runs after each pin.
*/
async function putPacked(entries, onPinned) {
  if (!enabled()) throw new Error('sia_not_configured');
  const sdk = await client();
  const packed = sdk.uploadPacked();
  const results = new Array(entries.length);
  const added = [];

  let objects;
  try {
    for (let i = 0; i < entries.length; i += 1) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await packed.addPath(entries[i].filePath);
        added.push(i);
      } catch (error) {
        results[i] = { error };
      }
    }
    objects = await packed.finalize();
  } catch (err) {
    packed.cancel();
    throw err;
  }
  if (objects.length !== added.length) {
    throw new Error(`packed upload returned ${objects.length} objects for ${added.length} files`);
  }

  for (let k = 0; k < added.length; k += 1) {
    const i = added[k];
    const obj = objects[k];
    const bytes = Number(obj.size());
    try {
      const { name } = entries[i];
      obj.updateMetadata(Buffer.from(JSON.stringify({ name, contentType: contentTypeFor(name), size: bytes })));
      // eslint-disable-next-line no-await-in-loop
      await sdk.pinObject(obj);
      results[i] = { ref: obj.id(), bytes };
    } catch (error) {
      results[i] = { error };
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    if (onPinned) await onPinned(i, results[i]);
  }
  return results;
}

// null when absent -- proves the backup is present, not merely recorded.
async function head(ref) {
  if (!enabled()) throw new Error('sia_not_configured');
  const sdk = await client();
  try {
    const obj = await sdk.object(ref);
    return { bytes: Number(obj.size()) };
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

async function getToFile({ ref, filePath }) {
  if (!enabled()) throw new Error('sia_not_configured');
  const sdk = await client();
  const obj = await sdk.object(ref);

  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  // Temp name then rename, so an interrupted restore cannot leave a truncated file.
  const tmpPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}-${Date.now()}.restore`);
  try {
    await pipeline(Readable.fromWeb(sdk.download(obj)), fs.createWriteStream(tmpPath));
    await fsp.rename(tmpPath, filePath);
  } finally {
    await fsp.rm(tmpPath, { force: true });
  }

  const { size } = await fsp.stat(filePath);
  return { bytes: size };
}

async function remove(ref) {
  if (!enabled()) throw new Error('sia_not_configured');
  const sdk = await client();
  try {
    await sdk.deleteObject(ref);
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
}

// Deleting an object only unpins it; its space comes back once unused slabs are pruned.
async function prune(before) {
  if (!enabled()) throw new Error('sia_not_configured');
  await (await client()).pruneSlabs(before);
}

// Objects are encrypted and private either way; access is enforced by our routes.
async function setVisibility({ ref }) {
  return { ref };
}

// Every live object with the name we stored in its metadata, from the indexer's change feed.
async function listObjects() {
  if (!enabled()) throw new Error('sia_not_configured');
  const sdk = await client();
  const live = new Map();
  const page = 500;
  let cursor = null;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const events = await sdk.objectEventSummaries(cursor, page);
    events.forEach((event) => {
      if (event.deleted || !event.object) {
        live.delete(event.id);
        return;
      }
      let name = null;
      try {
        ({ name = null } = JSON.parse(event.object.metadata.toString()));
      } catch {
        // Not ours: metadata another app wrote.
      }
      live.set(event.id, { id: event.id, name, bytes: Number(event.object.size) });
    });
    if (events.length < page) return [...live.values()];
    const last = events[events.length - 1];
    cursor = { id: last.id, after: last.updatedAt };
  }
}

async function account() {
  const info = await (await client()).account();
  return Object.fromEntries(
    Object.entries(info).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v]),
  );
}

module.exports = {
  enabled,
  appMetadata,
  put,
  putPacked,
  head,
  getToFile,
  remove,
  prune,
  setVisibility,
  account,
  listObjects,
  useClient,
};
