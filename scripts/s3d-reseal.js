#!/usr/bin/env node
/*
| Re-upload s3d objects sealed under a previous app key. After `s3d login` on a
| new sia.storage account, every object uploaded before it fails with "invalid
| object signature". The S5 node will not re-store them (it dedupes by hash), so
| the bytes go straight into s3d from local disk, each checked against its key.
|
|   node scripts/s3d-reseal.js --before 2026-12-10T04:50:00Z            # dry run
|   node scripts/s3d-reseal.js --before 2026-12-10T04:50:00Z --apply
|
| --before is when the new login happened; --db defaults to /var/lib/s3d/s3d.db.
*/
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('../src/config');
const jobs = require('../src/services/jobs');
const mirror = require('../src/services/mirror');
const s5 = require('../src/services/s5');
const s5blob = require('../src/services/s5blob');
const sia = require('../src/services/sia/s3d');
const { outboardOf } = require('../src/services/bao');

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const APPLY = args.includes('--apply');
const DB = flag('--db', '/var/lib/s3d/s3d.db');
const BEFORE = flag('--before', null);
const LIMIT = parseInt(flag('--limit', '0'), 10) || Infinity;

function oldKeys(cutoff) {
  const db = new DatabaseSync(DB, { readOnly: true });
  try {
    return db.prepare(`
      SELECT o.name AS key FROM objects o
      JOIN sia_objects s ON s.id = o.sia_object_id
      WHERE o.is_latest AND NOT o.is_delete_marker AND s.created_at < ?
      ORDER BY o.name`).all(cutoff).map((r) => r.key);
  } finally {
    db.close();
  }
}

// Blob key -> local file, from every ready job's main file and thumbnail.
function blobSources() {
  const map = new Map();
  for (const job of jobs.listByState(['ready'])) {
    const file = mirror.fileFromJob(job);
    if (job.s5_cid && file) map.set(s5.blobKeyFor(job.s5_cid), mirror.localPathFor(job, file));
    if (job.s5_thumb_cid && job.thumbnail_url) {
      const thumb = path.basename(new URL(job.thumbnail_url).pathname);
      map.set(s5.blobKeyFor(job.s5_thumb_cid), path.join(config.THUMBS_DIR, thumb));
    }
  }
  return map;
}

async function reseal(key, sources) {
  const doc = /^private\/documents\/([0-9A-HJKMNP-TV-Z]{26}\.json)$/.exec(key);
  if (doc) {
    const filePath = path.join(config.DOCUMENTS_DIR, doc[1]);
    if (!fs.existsSync(filePath)) return 'no_local';
    if (APPLY) await sia.put({ name: key, filePath });
    return 'resealed';
  }

  const blob = /^(1\/[A-Za-z0-9_-]+)(\.obao)?$/.exec(key);
  if (!blob) return 'unknown_key';
  const filePath = sources.get(blob[1]);
  if (!filePath || !fs.existsSync(filePath)) return 'no_local';

  const { hash, outboard, size } = await outboardOf(filePath);
  if (!hash.equals(Buffer.from(blob[1].slice(2), 'base64url').subarray(1))) return 'hash_mismatch';
  if (blob[2] && !outboard) return 'unknown_key';
  if (APPLY) {
    await s5blob.putObject(blob[2]
      ? { key, body: outboard, length: outboard.length }
      : { key, body: fs.createReadStream(filePath), length: size });
  }
  return 'resealed';
}

async function main() {
  const cutoff = Math.floor(new Date(Number(BEFORE) * 1000 || BEFORE).getTime() / 1000);
  if (!Number.isFinite(cutoff)) {
    console.error('--before <ISO time or unix seconds> is required');
    process.exit(2);
  }
  const keys = oldKeys(cutoff).slice(0, LIMIT === Infinity ? undefined : LIMIT);
  const sources = blobSources();
  console.log(`${keys.length} object(s) sealed before ${new Date(cutoff * 1000).toISOString()}${APPLY ? '' : ' (dry run)'}`);

  const tally = {};
  for (const key of keys) {
    let result;
    try {
      // eslint-disable-next-line no-await-in-loop
      result = await reseal(key, sources);
    } catch (err) {
      result = 'error';
      console.log(`  ${key}  ${err.message}`);
    }
    tally[result] = (tally[result] || 0) + 1;
    if (result !== 'resealed' && result !== 'error') console.log(`  ${key}  ${result}`);
  }
  console.log(tally);
  process.exit(tally.error || tally.hash_mismatch ? 1 : 0);
}

main();
