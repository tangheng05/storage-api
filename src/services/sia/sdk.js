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
  const tmpPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.restore`);
  await pipeline(Readable.fromWeb(sdk.download(obj)), fs.createWriteStream(tmpPath));
  await fsp.rename(tmpPath, filePath);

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

// Objects are encrypted and private either way; access is enforced by our routes.
async function setVisibility({ ref }) {
  return { ref };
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
  head,
  getToFile,
  remove,
  setVisibility,
  account,
  useClient,
};
