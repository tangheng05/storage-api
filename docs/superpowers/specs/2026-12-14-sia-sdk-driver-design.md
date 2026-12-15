# Sia SDK driver: design

Date: 2026-12-14. Status: implemented on branch `sia-sdk-driver`.

## Context

storage-api mirrors files to Sia through s3d, Sia's S3 gateway, using
`@aws-sdk/client-s3`. Sia now has an official JavaScript SDK,
`@siafoundation/sia-storage`, that talks to an indexer directly. We want it as a
supported option, and the work is intended to be clean enough for Sia's
open-source program.

## Goals

- A config switch, `SIA_DRIVER=s3d|sdk`, with s3d the default.
- New uploads go to the chosen driver. Existing objects keep working through
  the driver that stored them.
- No changes to S5, `/blob` or Arweave.
- Do not repeat the s3d quota problem: tiny uploads must not each cost a slab.
- The user's recovery phrase is never stored.

## Non-goals

- Migrating existing s3d objects to the SDK (they live under a different app
  id and cannot be read by our app key; migration is download and re-upload).
- A public read-through gateway for SDK objects.
- Share links.

## Facts about the SDK that shape the design

- Version 0.2.0, pre-1.0, so pinned exactly. On Node it is a native N-API addon
  (glibc Linux or macOS, no Alpine), loaded lazily.
- Objects have an opaque id and no paths. A name must be kept in encrypted
  object metadata.
- A slab is 40 MiB. A small object still takes one unless uploads are packed
  with `uploadPacked()`.
- One-time registration needs a browser approval and a recovery phrase. At
  runtime only the exported app key is needed.
- s3d uses the same core under its own app id, so the two cannot read each
  other's objects.

## Driver contract and facade

`src/services/sia/` holds the drivers and a facade:

- `s3d.js`: the previous `sia.js`, moved without behaviour change.
- `sdk.js`: the SDK driver. A lazy singleton reconnects with
  `Builder(...).connected(AppKey)`; a null result throws
  `sia_sdk_not_registered`.
- `packer.js`: batches small uploads (below).
- `index.js`: the facade all callers use.

Each driver exposes `enabled`, `put({ name, filePath })` returning
`{ ref, bytes }`, `head(ref)` returning `{ bytes }` or null, `getToFile`,
`remove` (idempotent) and `setVisibility`. `ref` is the S3 key for s3d and the
object id for the SDK. For the SDK, `setVisibility` returns the same ref.

The facade functions take the job's `storage_backend` first. `writeBackend()`
maps `SIA_DRIVER` to `s3d` or `sia_sdk`, or null when that driver is not
enabled. A stored backend that is not a known Sia backend resolves to s3d, so
jobs written before the SDK existed need no migration.

## Job record fields

No schema change; jobs are JSON files.

- `storage_backend` gains `'sia_sdk'`.
- `sia_key` and `sia_thumb_key` hold the object id for those jobs.
- Each slot has its own backend (`storage_backend`, `thumb_backend`); reads and
  deletes use `mirror.slotBackend`, which treats a thumbnail without
  `thumb_backend` as s3d (before the SDK driver it could only be s3d's), never
  as `storage_backend`.
- A failed publish leaves an existing slot's backend and key alone; a
  successful re-publish deletes the object it replaced.
- A slot state `packing` (with `packing_since` / `thumb_packing_since`) means
  the file is local and queued for a packed upload.
- Delete reports `<backend>:deleted`, so s3d jobs still report `s3d:deleted`.

Our path-style name, content type and size are written to the object's metadata
as JSON so objects on Sia can be matched back to jobs.

## Packing

Documents go through packing too: new documents and small files have only the
local copy until the packer flushes, as with s3d's daily flush.

Every SDK upload gets state `packing` and waits, unless
`SIA_SDK_DIRECT_MIN_BYTES` is set and the file is at least that big. Objects
span slabs, so the packer uploads the batch together once it fills its last
slab (`SIA_SDK_SLAB_BYTES`, 40 MiB) at least 90%, or the oldest has waited
`SIA_SDK_PACK_MAX_AGE_HOURS` (default 24). It runs on the single-concurrency
publish lane and takes an exclusive lock file (`.sia-pack.lock` beside
`JOBS_DIR`), so the server and the status script cannot flush at once. Only the
server schedules flushes (`packer.start()`): on boot, hourly, and when
`packer.note(bytes)` sees the queued total reach a nearly full last slab. The hourly tick queues a flush that, still holding the lock, calls
`pruneSlabs(before)` with `before` 24 hours ago, which reclaims the space of
deleted objects without touching in-flight or very recent uploads. A lock is
taken over if it holds our own pid or is over 6 hours old.

Each object is pinned and its job patched to `published` before the next is
pinned (`putPacked`'s `onPinned`); a failed or null patch withdraws the object.
A crash loses at most the object in flight. Objects pinned but unrecorded can be
found with `scripts/sia-sdk-status.js --orphans` (live objects whose id no job
references). A job deleted during an upload has its object removed. A missing
local file marks the slot `orphaned`; a slot that fails in a flush becomes
`failed` with the error in `mirror_error`, and the retry sweep re-queues it with
a fresh `packing_since`. The local copy is served until the flush, so
waiting is invisible to users. The trade-off (delay against padded slabs)
matches the daily flush we already run for s3d.

## Key and credential handling

- The recovery phrase is printed once by `scripts/sia-sdk-connect.js` and never
  stored or logged by the app.
- Only the exported app key is kept, as `SIA_SDK_APP_KEY` in `.env`.
- `SIA_SDK_APP_ID` is fixed 32 bytes (hex) and part of key derivation. It
  defaults to a constant for this app and must not change once objects exist;
  forks should set their own.
- Losing the app key means re-approving and entering the same phrase.

## Alternatives considered

- **Keep only s3d.** No new code, but no SDK option, and every object goes
  through a gateway container.
- **Replace s3d with the SDK.** Rejected: the S5 node speaks S3 and needs s3d,
  and s3d objects cannot be read by the SDK's app key.
- **A separate storage backend per media type.** More code and config for no
  current need; one global switch plus per-job `storage_backend` covers it.
- **Share s3d's app key with the SDK.** Unsafe, and not supported by the key
  scoping.

## Testing

- `test/sia-sdk-test.js` runs the driver and mirror against a fake SDK injected
  with `useClient`: publish, head, restore, purge, not-found as null, outage as
  `failed`, and old s3d jobs still dispatching to s3d under `SIA_DRIVER=sdk`.
- `test/sia-packer-test.js` covers threshold and age flushes, missing files,
  failed flushes (slots become `failed`), the lock, `note`/`start` scheduling,
the hourly prune, and `recoverOnBoot` leaving `packing` alone.
- Existing s3d tests are unchanged apart from the import path.
- The fake does not prove behaviour against a real indexer. That is checked
  with `node scripts/sia-sdk-connect.js --check` (upload, download, hash
  compare, delete) and the staged rollout below.

## Rollout

1. `SIA_DRIVER=sdk` with `SIA_MIRROR_TYPES=none`: only documents use the SDK.
2. Verify a document's job record, restore from Sia after deleting the local
   copy, delete, and `scripts/storage-verify.js` for old s3d jobs.
3. Check `scripts/sia-sdk-status.js` after a day to confirm the packer flushed.
4. Enable image types.

Rollback is `SIA_DRIVER=s3d`; SDK jobs stay readable while `SIA_SDK_APP_KEY` is
set. Operator steps are in `deploy/SIA-SDK.md`.
