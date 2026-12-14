const config = require('../../config');
const { buildKey } = require('./key');

// Sia backends by the name stored in a job's storage_backend. Each driver
// exposes enabled, put, head, getToFile, remove and setVisibility.
const BACKENDS = {
  s3d: require('./s3d'),
  sia_sdk: require('./sdk'),
};

const DRIVER_BACKENDS = { s3d: 's3d', sdk: 'sia_sdk' };

// Where new objects go, or null when Sia is off or the configured driver is unavailable.
function writeBackend() {
  const backend = DRIVER_BACKENDS[config.SIA_DRIVER];
  return backend && BACKENDS[backend] && BACKENDS[backend].enabled() ? backend : null;
}

function enabled() {
  return writeBackend() !== null;
}

function isSia(backend) {
  return Object.prototype.hasOwnProperty.call(BACKENDS, backend);
}

// A sia_key on a job without a Sia storage_backend predates the SDK driver, so it is s3d's.
function backendOf(backend) {
  return isSia(backend) ? backend : 's3d';
}

function driver(backend) {
  return BACKENDS[backendOf(backend)];
}

// Reads and deletes of existing objects work whatever SIA_DRIVER says now.
function readable(backend) {
  return driver(backend).enabled();
}

// True if any registered driver can serve existing objects, whatever SIA_DRIVER says.
function anyReadable() {
  return Object.values(BACKENDS).some((d) => d.enabled());
}

module.exports = {
  buildKey,
  writeBackend,
  enabled,
  isSia,
  backendOf,
  driver,
  readable,
  anyReadable,
  put: (backend, args) => driver(backend).put(args),
  head: (backend, ref) => driver(backend).head(ref),
  getToFile: (backend, args) => driver(backend).getToFile(args),
  remove: (backend, ref) => driver(backend).remove(ref),
  setVisibility: (backend, args) => driver(backend).setVisibility(args),
};
