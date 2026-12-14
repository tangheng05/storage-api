#!/usr/bin/env node
/*
| Register this service with a Sia indexer, or check an existing registration.
|
|   node scripts/sia-sdk-connect.js           # approve in a browser, print SIA_SDK_APP_KEY
|   node scripts/sia-sdk-connect.js --check   # round-trip a 1 MiB object with the configured key
|
| The recovery phrase and app key are only printed, never written to disk.
*/
const crypto = require('crypto');
const readline = require('readline/promises');

const USAGE = `Usage: node scripts/sia-sdk-connect.js [--check | --new-key | --help]

  (no flag)  Request approval from the indexer, register, and print SIA_SDK_APP_KEY.
             If this app is already registered, the original recovery phrase is required.
  --new-key  Allow a new app key for an app that is already registered. WARNING: objects
             stored under the old key become unreadable under the new one.
  --check    Upload, download, verify and delete a 1 MiB object using SIA_SDK_APP_KEY.
             Temporarily uses one slab of quota; deleting the object only unpins it, and
             the space is reclaimed once unused slabs are pruned (the server does this hourly).
  --help     Show this message.`;

const MiB = 1024 * 1024;

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

function formatBytes(value) {
  const bytes = Number(value);
  if (bytes >= 1024 * MiB) return `${(bytes / (1024 * MiB)).toFixed(2)} GiB`;
  return `${(bytes / MiB).toFixed(2)} MiB`;
}

async function loadSdk() {
  const sia = require('@siafoundation/sia-storage');
  await sia.initSia();
  return sia;
}

async function connect(newKey) {
  // Required lazily so --help works without the service's required env vars.
  const config = require('../src/config');
  const { appMetadata } = require('../src/services/sia/sdk');
  const sia = await loadSdk();
  const builder = new sia.Builder(config.SIA_SDK_INDEXER_URL, appMetadata());

  await builder.requestConnection();
  console.log(`Open this URL and approve:\n\n  ${builder.responseUrl()}\n`);
  await builder.waitForApproval();
  console.log('Approved.\n');

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const reconnecting = builder.reconnecting();
  let phrase;
  try {
    phrase = (await rl.question(reconnecting
      ? 'Recovery phrase this app was first registered with: '
      : 'Recovery phrase (leave blank to generate a new one): ')).trim();
  } finally {
    rl.close();
  }

  if (reconnecting && !phrase && !newKey) {
    fail('this app is already registered, so the original recovery phrase is required (or pass --new-key).');
  }
  if (phrase) {
    sia.validateRecoveryPhrase(phrase);
    if (reconnecting && !newKey && !(await builder.matchesExistingAppKey(phrase))) {
      fail('this phrase does not match the key already registered for this app (or pass --new-key, which orphans existing objects).');
    }
  }
  if (!phrase) {
    phrase = sia.generateRecoveryPhrase();
    console.log(`\n  ${phrase}\n\nWrite this down and keep it off the server. It is never stored.\n`);
  }

  const sdk = await builder.register(phrase);
  const key = sdk.appKey().export().toString('hex');
  console.log(`SIA_SDK_APP_KEY=${key}\n`);
  console.log('Put the line above in .env, then run this script with --check.');
}

async function check() {
  const config = require('../src/config');
  const { appMetadata } = require('../src/services/sia/sdk');
  if (!config.SIA_SDK_APP_KEY) fail('SIA_SDK_APP_KEY is not set. Run this script without flags first.');

  const sia = await loadSdk();
  const builder = new sia.Builder(config.SIA_SDK_INDEXER_URL, appMetadata());
  const sdk = await builder.connected(new sia.AppKey(Buffer.from(config.SIA_SDK_APP_KEY, 'hex')));
  if (!sdk) fail('app key not registered with this indexer for this app id');

  console.log('Note: this check temporarily uses one slab of quota; it is reclaimed once unused slabs are pruned, not on delete.\n');
  let passed = true;
  const step = (name, ok, detail = '') => {
    passed = passed && ok;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
    return ok;
  };

  const account = await sdk.account();
  step('account', true, `${formatBytes(account.pinnedData)} used, ${formatBytes(account.remainingStorage)} remaining of ${formatBytes(account.maxPinnedData)}`);

  const data = crypto.randomBytes(MiB);
  const hash = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
  let id;

  try {
    const object = await sdk.upload(new sia.PinnedObject(), new Blob([data]).stream());
    object.updateMetadata(Buffer.from(JSON.stringify({ name: 'sia-sdk-connect-check', contentType: 'application/octet-stream', size: data.length })));
    await sdk.pinObject(object);
    id = object.id();
    step('upload and pin', true, id);

    const fetched = await sdk.object(id);
    const downloaded = Buffer.from(await new Response(sdk.download(fetched)).arrayBuffer());
    step('download', hash(downloaded) === hash(data), `${downloaded.length} bytes, sha256 ${hash(downloaded) === hash(data) ? 'matches' : 'differs'}`);
  } catch (err) {
    step('upload/download', false, err.message);
  }

  if (id) {
    try {
      await sdk.deleteObject(id);
      step('delete', true);
    } catch (err) {
      step('delete', false, err.message);
    }
    const stillThere = await sdk.object(id).then(() => true, () => false);
    step('object gone after delete', !stillThere);
  }

  console.log(passed ? '\nAll checks passed.' : '\nSome checks failed.');
  process.exit(passed ? 0 : 1);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) return console.log(USAGE);
  if (args.includes('--check')) return check();
  return connect(args.includes('--new-key'));
}

main().catch((err) => fail(err.message));
