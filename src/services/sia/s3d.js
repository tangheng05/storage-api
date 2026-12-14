const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const config = require('../../config');
const logger = require('../logger')
const { buildKey } = require('./key');

// Sia s3d via the ordinary S3 SDK -- @siafoundation/indexd-js ships API
// bindings only, no upload/download. Keys keep public/ and private/ apart so a
// future public gateway can be scoped to public/ alone.

let client = null;
let Upload = null;
let commands = null;

function enabled() {
  return (
    config.SIA_ENABLED &&
    !!config.SIA_S3_ENDPOINT &&
    !!config.SIA_S3_BUCKET &&
    !!config.SIA_S3_ACCESS_KEY &&
    !!config.SIA_S3_SECRET_KEY
  );
}

// Every s3d quirk the SDK needs lives here: two callers (this module and
// s5blob.js) need a client against the same gateway with different
// credentials, since s3d scopes buckets to the user that created them.
function buildClient({ endpoint, accessKeyId, secretAccessKey }) {
  // eslint-disable-next-line global-require
  const { S3Client } = require('@aws-sdk/client-s3');
  // eslint-disable-next-line global-require
  const { NodeHttpHandler } = require('@smithy/node-http-handler');
  return new S3Client({
    endpoint,
    region: config.SIA_S3_REGION,
    credentials: { accessKeyId, secretAccessKey },
    // s3d addresses buckets by path, not by DNS subdomain.
    forcePathStyle: true,
    requestHandler: new NodeHttpHandler({
      connectionTimeout: config.SIA_S3_CONNECT_TIMEOUT_MS,
      requestTimeout: config.SIA_S3_REQUEST_TIMEOUT_MS,
    }),
    // s3d is not AWS: if it lacks flexible checksums it rejects the CRC32
    // headers the SDK sends by default. 'when_required' is the way out.
    requestChecksumCalculation: config.SIA_S3_CHECKSUMS,
    responseChecksumValidation: config.SIA_S3_CHECKSUMS,
  });
}

// Lazy so the SDK need not even be installed on a deployment that skips s3d.
function getClient() {
  if (client) return client;
  // eslint-disable-next-line global-require
  commands = require('@aws-sdk/client-s3');
  // eslint-disable-next-line global-require
  ({ Upload } = require('@aws-sdk/lib-storage'));
  client = buildClient({
    endpoint: config.SIA_S3_ENDPOINT,
    accessKeyId: config.SIA_S3_ACCESS_KEY,
    secretAccessKey: config.SIA_S3_SECRET_KEY,
  });
  return client;
}

const CONTENT_TYPES = {
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpeg': 'image/jpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.m4a': 'audio/mp4',
  '.jpg': 'image/jpeg',
  '.json': 'application/json; charset=utf-8',
};

function contentTypeFor(file) {
  return CONTENT_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
}

// lib-storage's Upload rather than PutObject, so a 2GB video becomes a
// multipart upload instead of one request s3d would reject.
async function put({ name, filePath }) {
  if (!enabled()) throw new Error('sia_not_configured');
  const { size } = await fsp.stat(filePath);

  // Must run before `new Upload(...)` resolves the callee, or Upload is still null.
  const s3 = getClient();
  const upload = new Upload({
    client: s3,
    params: {
      Bucket: config.SIA_S3_BUCKET,
      Key: name,
      Body: fs.createReadStream(filePath),
      ContentType: contentTypeFor(name),
      ContentLength: size,
    },
  });

  await upload.done();
  return { ref: name, bytes: size };
}

// null when absent -- proves the backup is present, not merely recorded.
async function head(ref) {
  if (!enabled()) throw new Error('sia_not_configured');
  try {
    const out = await getClient().send(
      new commands.HeadObjectCommand({ Bucket: config.SIA_S3_BUCKET, Key: ref }),
    );
    return { bytes: out.ContentLength };
  } catch (err) {
    if (err.name === 'NotFound' || err.$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
}

async function getToFile({ ref, filePath }) {
  if (!enabled()) throw new Error('sia_not_configured');
  const out = await getClient().send(
    new commands.GetObjectCommand({ Bucket: config.SIA_S3_BUCKET, Key: ref }),
  );

  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  // Temp name then rename, so an interrupted restore cannot leave a truncated
  // file where a valid one is expected.
  const tmpPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.restore`);
  await new Promise((resolve, reject) => {
    const w = fs.createWriteStream(tmpPath);
    out.Body.pipe(w).on('finish', resolve).on('error', reject);
    out.Body.on('error', reject);
  });
  await fsp.rename(tmpPath, filePath);

  const { size } = await fsp.stat(filePath);
  return { bytes: size };
}

async function remove(ref) {
  if (!enabled()) throw new Error('sia_not_configured');
  await getClient().send(
    new commands.DeleteObjectCommand({ Bucket: config.SIA_S3_BUCKET, Key: ref }),
  );
}

// S3 has no rename, so this is a copy then a delete. A failed delete keeps the
// new key and logs: a duplicate costs disk, whereas failing after a successful
// copy would leave the caller thinking nothing moved.
async function setVisibility({ ref, kind, file, visibility }) {
  if (!enabled()) throw new Error('sia_not_configured');
  const toKey = buildKey({ kind, file, visibility });
  if (ref === toKey) return { ref: toKey };

  await getClient().send(
    new commands.CopyObjectCommand({
      Bucket: config.SIA_S3_BUCKET,
      CopySource: `/${config.SIA_S3_BUCKET}/${ref}`,
      Key: toKey,
    }),
  );

  try {
    await remove(ref);
  } catch (err) {
    logger.warn({ fromKey: ref, toKey, err: err.message }, 'sia move copied but old key remains');
  }

  return { ref: toKey };
}

module.exports = {
  buildClient,
  enabled,
  put,
  head,
  getToFile,
  remove,
  setVisibility,
};
