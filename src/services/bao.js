const fs = require('fs');

// BLAKE3 tree internals, which @noble/hashes does not expose. Used to rebuild the
// .obao outboard S5 stores beside a blob: 8-byte LE length, then each parent's
// child CVs (64 bytes) in pre-order, over 256 KiB chunk groups.

const IV = Uint32Array.from([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);
const PERM = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;
const CHUNK = 1024;
const GROUP = 256 * CHUNK;

const rotr = (x, n) => (x >>> n) | (x << (32 - n));

function g(s, a, b, c, d, x, y) {
  s[a] = (s[a] + s[b] + x) | 0; s[d] = rotr(s[d] ^ s[a], 16);
  s[c] = (s[c] + s[d]) | 0; s[b] = rotr(s[b] ^ s[c], 12);
  s[a] = (s[a] + s[b] + y) | 0; s[d] = rotr(s[d] ^ s[a], 8);
  s[c] = (s[c] + s[d]) | 0; s[b] = rotr(s[b] ^ s[c], 7);
}

function compress(cv, m, counter, len, flags) {
  const s = new Uint32Array(16);
  s.set(cv);
  s.set(IV.subarray(0, 4), 8);
  s[12] = counter >>> 0;
  s[13] = Math.floor(counter / 0x100000000);
  s[14] = len;
  s[15] = flags;
  let w = Uint32Array.from(m);
  for (let r = 0; r < 7; r += 1) {
    g(s, 0, 4, 8, 12, w[0], w[1]); g(s, 1, 5, 9, 13, w[2], w[3]);
    g(s, 2, 6, 10, 14, w[4], w[5]); g(s, 3, 7, 11, 15, w[6], w[7]);
    g(s, 0, 5, 10, 15, w[8], w[9]); g(s, 1, 6, 11, 12, w[10], w[11]);
    g(s, 2, 7, 8, 13, w[12], w[13]); g(s, 3, 4, 9, 14, w[14], w[15]);
    w = Uint32Array.from(PERM, (i) => w[i]);
  }
  const out = new Uint32Array(8);
  for (let i = 0; i < 8; i += 1) out[i] = s[i] ^ s[i + 8];
  return out;
}

function words(buf) {
  const m = new Uint32Array(16);
  for (let i = 0; i < 16; i += 1) m[i] = i * 4 < buf.length ? buf.readUInt32LE(i * 4) : 0;
  return m;
}

function chunkCv(data, index, root) {
  let cv = IV;
  const blocks = Math.max(1, Math.ceil(data.length / 64));
  for (let b = 0; b < blocks; b += 1) {
    const block = Buffer.alloc(64);
    const len = data.copy(block, 0, b * 64, Math.min(data.length, b * 64 + 64));
    let flags = b === 0 ? CHUNK_START : 0;
    if (b === blocks - 1) flags |= CHUNK_END | (root ? ROOT : 0);
    cv = compress(cv, words(block), index, len, flags);
  }
  return cv;
}

function parentCv(left, right, root) {
  const m = new Uint32Array(16);
  m.set(left);
  m.set(right, 8);
  return compress(IV, m, 0, 64, PARENT | (root ? ROOT : 0));
}

const largestPow2Below = (n) => 2 ** Math.floor(Math.log2(n - 1));

// CV of a run of node CVs, split as BLAKE3 does: left takes the largest power of two.
function merge(cvs, root, onParent) {
  if (cvs.length === 1) return cvs[0];
  const split = largestPow2Below(cvs.length);
  const slot = onParent ? onParent() : null;
  const left = merge(cvs.slice(0, split), false, onParent);
  const right = merge(cvs.slice(split), false, onParent);
  if (slot) slot.pair = [left, right];
  return parentCv(left, right, root);
}

function groupCv(data, firstChunk, root) {
  const cvs = [];
  const n = Math.max(1, Math.ceil(data.length / CHUNK));
  for (let i = 0; i < n; i += 1) {
    cvs.push(chunkCv(data.subarray(i * CHUNK, (i + 1) * CHUNK), firstChunk + i, root && n === 1));
  }
  return merge(cvs, root);
}

function cvBytes(cv) {
  const b = Buffer.alloc(32);
  cv.forEach((w, i) => b.writeUInt32LE(w, i * 4));
  return b;
}

// The final group stays raw: it is the root when it is the only one.
async function groupCvsOf(filePath) {
  const cvs = [];
  let size = 0;
  let tail = Buffer.alloc(0);
  for await (const piece of fs.createReadStream(filePath, { highWaterMark: GROUP })) {
    size += piece.length;
    tail = tail.length ? Buffer.concat([tail, piece]) : piece;
    while (tail.length > GROUP) {
      cvs.push(groupCv(tail.subarray(0, GROUP), cvs.length * 256, false));
      tail = tail.subarray(GROUP);
    }
  }
  return { cvs, tail, size };
}

// { hash, outboard }: outboard is null when the file fits in one group, as S5 writes none then.
async function outboardOf(filePath) {
  const { cvs, tail, size } = await groupCvsOf(filePath);
  cvs.push(groupCv(tail, cvs.length * 256, cvs.length === 0));
  if (cvs.length === 1) return { hash: cvBytes(cvs[0]), outboard: null, size };

  const slots = [];
  const root = merge(cvs, true, () => { const s = {}; slots.push(s); return s; });
  const header = Buffer.alloc(8);
  header.writeBigUInt64LE(BigInt(size));
  const body = slots.map((s) => Buffer.concat([cvBytes(s.pair[0]), cvBytes(s.pair[1])]));
  return { hash: cvBytes(root), outboard: Buffer.concat([header, ...body]), size };
}

module.exports = { outboardOf, GROUP };
