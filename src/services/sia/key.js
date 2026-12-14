// Keys mirror the on-disk layout: <visibility>/<kind>/<ULID>.<ext>.
function buildKey({ kind, file, visibility = 'public' }) {
  return `${visibility}/${kind}/${file}`;
}

module.exports = { buildKey };
