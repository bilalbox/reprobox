# Plan 012 — Activate only complete VM image pairs in OPFS

> Read the entire plan before editing. Run each check in order. Stop and report if a STOP condition applies. Update only your row in `plans/README.md` unless the reviewer maintains it.

**Drift check** — run `git diff --stat efc2bd2..HEAD -- src/workers/opfs-store.ts src/workers/vm-node.ts src/lib/artifact-store.ts src/types/opfs.d.ts tests/opfs-store.test.mjs` and `git status --short --untracked-files=all`. Compare the excerpts with the checkout, including local changes. Record existing changes before starting. Line shifts are fine. Stop for a material mismatch.

## Status

- **Priority** P1
- **Effort** L
- **Risk** MED
- **Depends on** [011-artifact-versions](011-artifact-versions.md)
- **Category** bug · finding #11
- **Planned at** commit `efc2bd2`, 2026-12-17

## Why this matters

A partial disk or mismatched snapshot can be reported ready offline because the fallback only checks file existence. The current write path truncates the last good image first and ignores the returned byte count. An interrupted upgrade can strand a previously working lab.

## Current state

Only base.state and rootfs.img form a bootable pair. The manifest provides compressed SHA-256 and uncompressed lengths for both. Existing sidecars cover compressed data, so they cannot prove raw file completeness. The two VM reads must share one generation. The audited raw pair occupies about 342 MiB.

`src/workers/opfs-store.ts:77-84`

```
    const sync = await handle.createSyncAccessHandle();
    try {
      sync.truncate(0);
      sync.write(data, { at: 0 });
      sync.flush();
    } finally {
      sync.close();
    }
```

`src/workers/opfs-store.ts:136-145`

```
  } catch (err) {
    // Offline fallback: if base.state and rootfs.img are already in OPFS, boot offline
    const hasState = await hasOpfsFile(dir, "base.state");
    const hasRootfs = await hasOpfsFile(dir, "rootfs.img");
    if (hasState && hasRootfs) {
      postMessage({
        type: "ready",
        cachedArtifacts: ["base.state", "rootfs.img"],
      } satisfies OpfsStoreEvent);
      return;
```

`src/workers/opfs-store.ts:220-229`

```
    const fileHandle = await dir.getFileHandle(targetName, { create: true });
    await writeSyncOpfsFile(fileHandle, raw);

    const shaHandle = await dir.getFileHandle(`${targetName}.sha256`, {
      create: true,
    });
    await writeSyncOpfsFile(
      shaHandle,
      new TextEncoder().encode(meta.sha256),
    );
```

`src/workers/vm-node.ts:85-90`

```
async function readOpfsArrayBuffer(name: string): Promise<ArrayBuffer> {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(OPFS_DIR);
  const handle = await dir.getFileHandle(name);
  const file = await handle.getFile();
  return file.arrayBuffer();
```

`src/types/opfs.d.ts:1-8`

```
interface FileSystemSyncAccessHandle {
  close(): void;
  flush(): void;
  getSize(): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  truncate(newSize: number): void;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
}
```

The audited checkout included local changes to `src/App.tsx` and `src/workers/vm-node.ts` plus untracked `src/lib/upload-ready.ts` and `guest/upload.test.mjs`. Preserve that work. A clean checkout at the stamped commit alone lacks the upload probe and test.

## Commands you will need

Run from the repository root with Node 24 and npm. Use `npm ci` in a fresh checkout. `npm run build` runs `cf build` and generates the ignored Cloudflare types needed by `npm run typecheck` (strict TypeScript, no emit). Build first when those declarations are absent. Both must exit 0. No lint script is defined. Use `npm test` for the offline Node suite.

## Scope

**In scope** — edit or create only these paths.

- `src/workers/opfs-store.ts`
- `src/workers/vm-node.ts`
- `src/lib/artifact-store.ts`
- `src/types/opfs.d.ts`
- `tests/opfs-store.test.mjs`

**Out of scope** — No HTTP policy changes, VM format changes, remote storage, destructive migration or automatic deletion of unrecognized directories. Preserve explicit clear behavior.

## Git workflow

Use an isolated branch such as `advisor/012-opfs-generations`. Keep each logical change together. Match the short descriptive subjects in the repository history. Leave unrelated work intact. Do not push, deploy or open a PR.

## Steps

### 1. Validate input and persist complete bytes

Create a typed store module shared by both workers under the existing net-jvm-lab-v1 parent. Validate the two required entries, digest syntax and lengths. Loop sync writes until the returned count covers the buffer, reject zero progress, flush, compare getSize and close in finally. Validate decompressed byte length. Test with a fake implementation of the local OPFS types.

**Verify** with `node --test tests/opfs-store.test.mjs` → partial writes complete, zero-progress and wrong sizes reject, handles always close.

### 2. Commit a generation only after both files pass

Use one origin-scoped lock for writers and shared readers, including clear. Stage a unique directory with both verified images. Write last a small completion record containing format, monotonic sequence, both hashes and expected raw sizes plus a checksum over the record payload. Flush and reread it. Readers ignore incomplete or malformed records and select the newest valid generation. Keep the previous complete generation until activation succeeds. Limit retained generations and clean abandoned staging under the exclusive lock. On quota failure clean only this attempt and preserve the last usable pair.

**Verify** with `npm run typecheck && node --test tests/opfs-store.test.mjs` → interruptions after each write and a full disk never expose half a pair.

### 3. Use the same reader for boot and sync

Resolve both files once per boot and hold the shared lock until both ArrayBuffers are read. Ensure sync ready and offline fallback use identical record validation. If only legacy files exist, retain them. Allow online promotion only when both sidecars match the same fetched manifest and both raw lengths match, otherwise re-fetch. Offline without a trustworthy pair must give a specific reconnect message. Surface unsupported locking rather than silently racing.

**Verify** with `npm test` → offline restart selects a complete prior pair or gives a recoverable error, concurrent boot cannot mix releases.

## Test plan

Use tiny synthetic generations A and B with distinct sizes. Inject a crash after disk, state, first marker bytes and final flush. Exercise missing files, malformed metadata, partial writes, quota refusal, legacy migration, explicit clear, two tabs competing to sync and a boot overlapping cleanup. Test real exported selection and writer functions.

Follow the Node built-in test style in `guest/upload.test.mjs:1–4`. Use `import assert from "node:assert/strict"` and `import test from "node:test"` in ES modules. Clean up listeners and timers with `t.after`.

## Done criteria

- [ ] `node --test tests/opfs-store.test.mjs` exits 0. Readers get A/A or B/B only. Incomplete records never cause a ready event and quota failure leaves A available.
- [ ] `npm test && npm run typecheck && npm run build` exits 0.
- [ ] `git diff --check` exits 0 and `git status --short --untracked-files=all` shows no new changes outside scope except the index row.
- [ ] Record the result in the index or send it to the designated reviewer.

## STOP conditions

If supported target browsers lack shared locking or the storage budget cannot stage one extra generation, report the compatibility or capacity decision. Never delete the last good pair to force a successful install. Stop if the live implementation differs materially from the excerpts, a required change falls outside scope, or a verification still fails after one targeted retry. Report the command and observed failure without private data.

## Maintenance notes

Keep record format version separate from guest build identity. Document that size checks detect truncation and do not prove arbitrary raw content integrity. Review extra disk use on each image size increase.
