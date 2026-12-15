# Sia SDK driver

```
storage API -> @siafoundation/sia-storage -> indexer (sia.storage) + Sia hosts
```

An alternative to s3d for putting files on Sia. The driver uses the official
`@siafoundation/sia-storage` SDK. Data is encrypted and erasure-coded **on this
server** and sent straight to hosts; the indexer only keeps the object's
metadata and slab map. No s3d container is involved on this path.

It is a switch, `SIA_DRIVER=s3d|sdk`. `s3d` stays the default.

| | s3d | sdk |
|---|---|---|
| Talks to | s3d container (S3 API) | indexer + hosts, in-process |
| Object name | S3 key (`public/images/<ULID>.webp`) | opaque object id; our key is in encrypted metadata |
| Needs a container | yes | no |
| S5 can use it | yes | no |

S5 still needs s3d, so s3d stays up and its settings stay required while S5 or
any old s3d object exists. Both can be readable at once: new uploads go to the
driver `SIA_DRIVER` names, and each existing job is read, restored and deleted
through the backend that stored it (`storage_backend`).

## Requirements

- **Native addon.** On Node the SDK is a native N-API addon, not WASM. It needs
  glibc Linux (x64 or arm64) or macOS. **Alpine (musl) does not work.**
- **Optional dependencies must install.** The addon ships as a platform-specific
  optional package, so never `npm ci --omit=optional`.
- **Node** as in `.nvmrc` (22).
- **One connected-app slot** on the Sia account. The free plan has 3, and s3d
  uses one, so check before connecting.

The addon is loaded lazily, so installs that stay on s3d never load it.

## Connect

One time, from the app directory on the server:

```bash
node scripts/sia-sdk-connect.js
```

1. It prints an approval URL. Open it in a browser and approve. The script waits.
2. It asks for the recovery phrase. **First-time setup only: leave it blank for a
   new account key**, and it generates and prints a 12-word phrase. If this app is
   already registered, the script requires the original phrase, rejects a blank
   or non-matching one, and exits. `--new-key` overrides that, but objects stored
   under the old key become unreadable under the new one.
3. **Write the phrase down and keep it off the server.** It is never stored.
4. It prints `SIA_SDK_APP_KEY=<hex>`. Put that line in `.env`.

Then prove it works with a live round trip:

```bash
node scripts/sia-sdk-connect.js --check
```

`--check` uploads 1 MiB of random bytes, downloads them, compares hashes,
deletes the object and prints the account quota. It uses one slab of quota;
deleting only unpins the object, and the space is reclaimed once unused slabs
are pruned (the server prunes hourly, and the indexer applies its own cutoff). This is the only check against a real indexer; the unit tests
use a fake SDK.

## Turn it on

In `.env`:

```bash
SIA_ENABLED=true
SIA_DRIVER=sdk
SIA_SDK_APP_KEY=<from connect>
```

```bash
pm2 restart storage-api --update-env
```

Suggested rollout, so a problem shows up on the least valuable data first:

1. `SIA_MIRROR_TYPES=none`. Only documents go to the SDK. Create one, then run
   `node scripts/sia-sdk-status.js --flush` (this costs a slab) and confirm the
   job has `storage_backend: 'sia_sdk'` and an id in `sia_key`.
2. Delete the local copy and `GET` the document. It should restore and pass the
   hash check.
3. Delete the document and confirm `sia_sdk:deleted` in the purge result.
4. Run `scripts/storage-verify.js`. Old s3d jobs should still verify.
5. After a day, run `scripts/sia-sdk-status.js` and confirm the packer flushed.
6. Then set `SIA_MIRROR_TYPES=image` (or more types). That covers new uploads
   only. Back up existing ones with `node scripts/storage-backfill.js --backend sia_sdk`
   (`--dry-run` first). Without `--backend`, it also pushes public media to S5 for good.

## Product files

Paid product files are backed up only when `SIA_MIRROR_TYPES` includes `file`.
They go to the write backend under `private/files/<id><ext>` (never the seller's
filename), never to S5, and `DELETE /media/files/:file` removes the Sia copy and
returns the purge report as `storage`.

## Restore on miss

If a job has no CID, its local file is missing and its slot is `published` with a
key on a readable backend, `/cdn` and signed `/media` download it back to the
same path and serve it, after the usual auth checks. Concurrent requests share
one download. The restore is checked against `sha256` when the job has one
(documents), else against `size` for product files; images and video are not
checked, since their stored size differs from the upload. A failed restore is a
normal 404 (403 on `/media`), logged as a warning.

## How objects are recorded

Job records are unchanged JSON. For SDK jobs:

| Field | Value |
|---|---|
| `storage_backend`, `thumb_backend` | `sia_sdk`; each slot records its own backend, so a thumbnail and its video can differ after a driver switch |
| `sia_key`, `sia_thumb_key` | the indexer's object id (hex), not a path |
| `mirror_state` / `thumb_state` | `packing` while waiting for a slab, then `published` |

Objects have no paths, so our path-style name (`public/images/<ULID>.webp`) is
stored in the object's encrypted metadata as JSON with `contentType` and `size`.
That is how `--orphans` matches objects back to jobs.

Jobs with no `storage_backend` of `sia_sdk` are treated as s3d, so everything
written before this driver keeps working.

## Packing and quota

A slab is 40 MiB of data. **A 1-byte object costs a whole slab** of quota unless
it shares one. We have seen this already with s3d: tiny flushes put 2.2 GB of
real data against a 50 GB plan.

So files are not uploaded straight away. Their slot is marked `packing` and the
packer collects them. An object can span slabs, so a batch of N bytes uses
ceil(N / 40 MiB) slabs, whatever the file sizes. A flush is due when the batch
fills those slabs at least 90%, or when the oldest file has waited
`SIA_SDK_PACK_MAX_AGE_HOURS`. Padding is therefore under 10%, plus at most one
partial slab per age flush.

| Setting | Default | Meaning |
|---|---|---|
| `SIA_SDK_SLAB_BYTES` | 41943040 | data per slab, the unit quota is charged in |
| `SIA_SDK_PACK_MAX_AGE_HOURS` | 24 | flush anyway once the oldest waiting file is this old |
| `SIA_SDK_DIRECT_MIN_BYTES` | 0 (off) | files at least this big skip the queue and upload alone, paying for their own last slab |

Only the server flushes automatically: on boot, on the hourly tick, and as soon
as an upload fills the queued slabs 90%. A flush runs only
when one of the two conditions is met. Scripts that publish
(`storage-backfill.js`, `storage-verify.js --fix`) never flush; their files wait
for the server. All waiting files go up as one packed upload; each object is
pinned and recorded (job set to `published`) before the next one is pinned; if
the record fails, the object is withdrawn from Sia. Flushes take an
exclusive lock file (`.sia-pack.lock`, beside `JOBS_DIR`) holding the pid, so
the server and `sia-sdk-status.js --flush` cannot pack the same slots; a second
flush reports `busy`, and a lock left by a dead process, by our own pid (a leftover from before a
restart), or older than 6 hours is taken over.

A re-published slot keeps its old object until the new one is recorded, then the
old one is deleted. The hourly tick queues a flush on the publish lane that
also prunes unused slabs while holding the lock, which is when deleted objects'
space is actually reclaimed. Only slabs unused for 24 hours are pruned, so
in-flight or very recent uploads are never touched.

New documents and small files have only the local copy until the packer
flushes, the same trade-off as s3d's daily flush.

The local copy stays on disk until flushed, and `/cdn` serves it meanwhile, so
users see nothing. If a local file has vanished before its flush, the slot is
marked `orphaned`. If a slot fails in a flush it becomes `failed` with the error in
`mirror_error`; the hourly retry sweep re-queues it as `packing` with a fresh
timestamp, so one bad file does not make every later flush due.

```bash
node scripts/sia-sdk-status.js            # quota, files waiting, oldest age, flush due?
node scripts/sia-sdk-status.js --flush    # flush now, even under one slab
node scripts/sia-sdk-status.js --orphans  # objects on Sia that no job references
```

Exit code is 1 when a flush fails or orphans are found, 2 on an error or when
the SDK is not configured, so cron can alert on it. `--flush` under a slab
wastes quota; use it before a move or when something must be on Sia now, not
as a routine.

## Back these up

| What | Why |
|---|---|
| `SIA_SDK_APP_KEY` | Lets this server reconnect. Lose it and you must run connect again, approve, and enter the **same** recovery phrase; a different phrase makes a different key that cannot read the old objects. |
| the recovery phrase | Never on the server. Keep it off-box. Without it, a lost app key means the data is unreachable. |
| `SIA_SDK_APP_ID` | Part of key derivation. **Never change it** once objects exist. Leave the default unless you are forking. |
| `JOBS_DIR` | holds every object id |

## Switching back, and rollback

Set `SIA_DRIVER=s3d` and restart. SDK jobs stay readable, restorable and
deletable for as long as `SIA_SDK_APP_KEY` is set, because the driver follows
each job's `storage_backend`. Files still `packing` keep going to the SDK on the
next flush; without the key they stay queued until it is restored.

**Switching never migrates existing objects**, in either direction. Objects are
scoped to an app key, and s3d uses its own app id, so neither can read the
other's. Moving data means downloading and re-uploading; there is no script
for that yet.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `sia_sdk_not_registered` | the indexer does not know this app key for this app id | wrong `SIA_SDK_APP_KEY`, or `SIA_SDK_APP_ID` changed. Re-run connect with the original phrase. |
| `sia_not_configured` | a driver call ran without `SIA_ENABLED`, `SIA_SDK_APP_KEY`, `SIA_SDK_INDEXER_URL` or a valid 32-byte `SIA_SDK_APP_ID` (64 hex chars) | fix `.env`. With `SIA_DRIVER=sdk` and these unset, uploads silently stay on local disk. |
| error loading the native addon at first use | musl/Alpine, unsupported platform, or optional deps skipped | reinstall with optional deps on glibc Linux or macOS |
| slots stay `packing` | slabs under 90% full and not yet `SIA_SDK_PACK_MAX_AGE_HOURS` old, or the server has not run its hourly tick | `sia-sdk-status.js` shows waiting bytes and "flush due"; `failed` slots carry `mirror_error`; `--flush` to force (`busy` means another flush holds the lock) |
| slot `orphaned`, "local file missing" | the local file was removed while waiting | restore the file and `retry`, or accept the loss |
| `head` reports a job missing | the indexer returns 404 for the object; the driver maps this to "absent" so verify and restore can react | run `storage-verify.js`; restore from local copy if one exists |
| `--orphans` lists objects | a crash between pin and the job update, or a job deleted mid-upload | confirm by `name`, then remove the object by id |

## Known limits

- The SDK is pre-1.0 (breaking changes between releases), so `package.json` pins
  exactly `0.2.0`. Upgrade deliberately and re-run `--check`.
- No public gateway. Nothing serves SDK objects to third parties; they are
  served from local disk through `/cdn`, and the Sia copy is a backup and
  restore source. `publicUrl` is therefore always the local URL.
- Visibility changes need no move. Objects are encrypted and private either
  way; access is enforced by our routes.
- The live round trip has only been exercised by `--check` and by the rollout
  above, not by the automated tests.
