#!/usr/bin/env node
process.env.STORAGE_TEST = '1';
// .obao rebuild: node test/bao-test.js. The root must equal BLAKE3, and the outboard
// must be sized as S5 writes it (8 + 64 per parent, none for one 256 KiB group).
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { blake3 } = require('@noble/hashes/blake3');
const { outboardOf, GROUP } = require('../src/services/bao');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bao-'));
let passed = 0;

(async () => {
  for (const size of [0, 1, 1024, 1025, GROUP - 1, GROUP, GROUP + 1, 3 * GROUP + 7, 5 * GROUP]) {
    const file = path.join(dir, `f${size}`);
    const data = crypto.randomBytes(size);
    fs.writeFileSync(file, data);
    const { hash, outboard } = await outboardOf(file);
    assert.ok(Buffer.from(blake3(data)).equals(hash), `hash mismatch at ${size}`);
    const groups = Math.max(1, Math.ceil(size / GROUP));
    if (groups === 1) assert.strictEqual(outboard, null, `no outboard at ${size}`);
    else {
      assert.strictEqual(outboard.length, 8 + 64 * (groups - 1), `outboard size at ${size}`);
      assert.strictEqual(Number(outboard.readBigUInt64LE(0)), size);
    }
    passed += 1;
  }
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`${passed} checks passed`);
})().catch((err) => { console.error(err.message); process.exit(1); });
