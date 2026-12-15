#!/usr/bin/env node
/*
| Sia SDK account quota and the packing queue.
|
|   node scripts/sia-sdk-status.js            # quota, files waiting for a slab, whether a flush is due
|   node scripts/sia-sdk-status.js --flush    # upload the waiting files now, even under one slab
|   node scripts/sia-sdk-status.js --orphans  # objects on Sia that no job references
|
| Exits 1 when a flush fails or orphans are found, so cron can alert on it.
*/
const config = require('../src/config');
const jobs = require('../src/services/jobs');
const mirror = require('../src/services/mirror');
const sdk = require('../src/services/sia/sdk');
const packer = require('../src/services/sia/packer');

const FLUSH = process.argv.includes('--flush');
const ORPHANS = process.argv.includes('--orphans');

const MiB = 1024 * 1024;

function formatBytes(value) {
  const bytes = Number(value);
  if (bytes >= 1024 * MiB) return `${(bytes / (1024 * MiB)).toFixed(2)} GiB`;
  return `${(bytes / MiB).toFixed(2)} MiB`;
}

function formatField(key, value) {
  if (/bytes|data|storage|size/i.test(key)) return formatBytes(value);
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === 'object') return value.name || JSON.stringify(value);
  return value;
}

function formatAge(ms) {
  const hours = ms / 3600000;
  return hours >= 1 ? `${hours.toFixed(1)}h` : `${Math.round(ms / 60000)}m`;
}

async function printOrphans() {
  const known = new Set();
  await jobs.findOther(null, (job) => {
    Object.values(mirror.SLOTS).forEach((fields) => {
      if (job[fields.key]) known.add(job[fields.key]);
    });
    return false;
  });
  const orphans = (await sdk.listObjects()).filter((o) => !known.has(o.id));
  console.log(`${orphans.length} object(s) on Sia that no job references`);
  orphans.forEach((o) => console.log(`  ${o.id}  ${formatBytes(o.bytes)}  ${o.name || '(unnamed)'}`));
  return orphans.length;
}

async function main() {
  if (!sdk.enabled()) {
    console.error('The Sia SDK is not configured (SIA_ENABLED, SIA_SDK_APP_KEY). Nothing to report.');
    process.exit(2);
  }

  const acct = await sdk.account();
  console.log('account');
  Object.entries(acct).forEach(([key, value]) => {
    console.log(`  ${key}: ${formatField(key, value)}`);
  });

  const entries = await packer.collect();
  const bytes = entries.reduce((sum, e) => sum + (e.bytes || 0), 0);
  console.log(`\npacking: ${entries.length} file(s), ${formatBytes(bytes)} waiting`);
  if (entries.length) {
    const slabs = Math.max(1, Math.ceil(bytes / config.SIA_SDK_SLAB_BYTES));
    const fill = bytes / (slabs * config.SIA_SDK_SLAB_BYTES);
    console.log(`  would use: ${slabs} slab(s), ${Math.round(fill * 100)}% full`);
    const oldest = Math.min(...entries.map((e) => Date.parse(e.since) || Date.now()));
    console.log(`  oldest: ${formatAge(Date.now() - oldest)}`);
    console.log(`  flush due: ${packer.due(entries) ? 'yes' : 'no'}`);
  }

  let failed = false;
  if (FLUSH) {
    const result = await packer.flush({ force: true });
    if (result.state === 'busy') console.log('\nflush: busy, another flush holds the lock (.sia-pack.lock)');
    else console.log(`\nflush: ${result.state}, ${result.published} published, ${result.failed} failed, ${result.orphaned} orphaned`);
    failed = result.state === 'failed';
  }

  let orphans = 0;
  if (ORPHANS) {
    console.log('');
    orphans = await printOrphans();
  }

  process.exit(failed || orphans ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
