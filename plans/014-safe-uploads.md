# Plan 014 — Preserve the previous guest file on failed upload

> Read the entire plan before editing. Run each check in order. Stop and report if a STOP condition applies. Update only your row in `plans/README.md` unless the reviewer maintains it.

**Drift check** — run `git diff --stat efc2bd2..HEAD -- guest/lab-upload/upload-recv.c guest/upload-replace.test.mjs` and `git status --short --untracked-files=all`. Compare the excerpts with the checkout, including local changes. Record existing changes before starting. Line shifts are fine. Stop for a material mismatch.

## Status

- **Priority** P1
- **Effort** M
- **Risk** MED
- **Depends on** [001-test-baseline](001-test-baseline.md)
- **Category** bug · finding #14
- **Planned at** commit `efc2bd2`, 2026-12-17

## Why this matters

Uploading over an existing configuration truncates it before the checksum is known. A failed write or CRC can remove the only working guest copy. The receiver should replace the old file only after the entire payload passes validation.

## Current state

ADR 0002 fixes the transport at UART3, UPLD version 1 with a 16 MiB cap. Transfers are intentionally lost when the VM resets. The receiver sends line-oriented PROG, OK and ERR messages. The host builds a big-endian length and IEEE CRC32. Preserve the wire contract and success path.

`guest/lab-upload/upload-recv.c:176-180`

```
  int out = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (out < 0) {
    emitf(fd, "ERR open: %s\n", strerror(errno));
    return 0;
  }
```

`guest/lab-upload/upload-recv.c:195-199`

```
    if (write_all(out, chunk, want) < 0) {
      close(out);
      unlink(path);
      emitf(fd, "ERR write: %s\n", strerror(errno));
      return 0;
```

`guest/lab-upload/upload-recv.c:219-225`

```
  if (expect != crc) {
    unlink(path);
    emit(fd, "ERR crc mismatch\n");
    return 0;
  }

  emitf(fd, "OK %s %u\n", path, data_len);
```

`src/lib/upload-frame.ts:24-29`

```
/** Build UPLD framed payload for ttyS3 upload-recv. */
export function buildUploadFrame(path: string, data: Uint8Array): Uint8Array {
  const pathBytes = new TextEncoder().encode(path);
  if (pathBytes.length === 0 || pathBytes.length >= 4096) {
    throw new Error("Invalid upload path length");
  }
```

`guest/scripts/init:57-60`

```
# Host file uploads arrive on ttyS3 (framed UPLD protocol)
if [ -c /dev/ttyS3 ] && [ -x /opt/lab/upload-recv ]; then
  /opt/lab/upload-recv /dev/ttyS3 >/dev/null 2>&1 &
fi
```

The audited checkout included local changes to `src/App.tsx` and `src/workers/vm-node.ts` plus untracked `src/lib/upload-ready.ts` and `guest/upload.test.mjs`. Preserve that work. A clean checkout at the stamped commit alone lacks the upload probe and test.

## Commands you will need

Run from the repository root with Node 24 and npm. Use `npm ci` in a fresh checkout. `npm run build` runs `cf build` and generates the ignored Cloudflare types needed by `npm run typecheck` (strict TypeScript, no emit). Build first when those declarations are absent. Both must exit 0. No lint script is defined. Use `npm test` for the offline Node suite. Guest tests need `guest/out/base.state` and the matching `guest/out/rootfs.img`. Use a disposable checkout for image generation. The rebuild step below replaces ignored outputs. Use Docker on Linux amd64 with local zstd or the builder’s Docker fallback.

## Scope

**In scope** — edit or create only these paths.

- `guest/lab-upload/upload-recv.c`
- `guest/upload-replace.test.mjs`

**Out of scope** — No changes to host protocol, UART readiness, size limit, snapshot persistence, default upload directory, scenario solutions or unrelated guest packages.

## Git workflow

Use an isolated branch such as `advisor/014-safe-uploads`. Keep each logical change together. Match the short descriptive subjects in the repository history. Leave unrelated work intact. Do not push, deploy or open a PR.

## Steps

### 1. Demonstrate the destructive failure

Create `guest/upload-replace.test.mjs` following the serial3 listener and `buildUploadFrame` in the local upload test. Write known original bytes at a test-only guest path. Send a replacement with one CRC byte flipped. Require a single CRC error, then query the original bytes using shell output with distinct sentinels. Use only a disposable in-memory VM.

**Verify** with `node --test guest/upload-replace.test.mjs` → old receiver reports a CRC error but the original content check fails.

### 2. Stage and commit inside the destination directory

After header validation, check the final path with lstat. Support regular files and missing destinations. Reject symlinks and special files explicitly. Use a short sibling template and mkstemp, ensuring enough buffer for its suffix. Keep staging private. Preserve existing ordinary permission bits on replacement and the normal 0644 policy on create. Write the payload, verify CRC, check permission, sync and close errors, then rename atomically within the directory. A single cleanup path must unlink only the temporary file on any failure. Preserve errno before cleanup. Emit OK only after the rename succeeds. Consume remaining declared body and checksum on recoverable disk failure so the next frame is aligned.

**Verify** with `gcc -std=c11 -Wall -Wextra -Werror -fsyntax-only guest/lab-upload/upload-recv.c` → no diagnostics.

### 3. Test the actual receiver in a rebuilt guest

Rebuild the rootfs and snapshot in a disposable checkout. Extend the guest test with a successful retry after a failed replacement, new file, zero bytes, existing executable, failed rename or invalid destination, and no leaked sibling files on handled errors. Use the shipped binary started by init.

**Verify** with `docker build -f guest/Dockerfile.kernel --output type=local,dest=guest/out guest && docker build -f guest/Dockerfile.rootfs --output type=local,dest=guest/out guest && node guest/build-snapshots.mjs` → rootfs, base.state and the paired compressed artifacts are generated.

### 4. Validate the wire contract

Run the original and new test serially. Assert progress remains monotonic, there is one final line per frame and a valid frame succeeds immediately after a corrupt one.

**Verify** with `node --test --test-concurrency=1 guest/upload.test.mjs guest/upload-replace.test.mjs` → both guest suites pass.

## Test plan

Compare guest bytes or checksums before and after rejection and after success. Assert no partial new file is visible before commit. Include an existing read-only target and document the chosen permission policy. Check no stale acknowledgment affects a later transfer.

Follow the Node built-in test style in `guest/upload.test.mjs:1–4`. Use `import assert from "node:assert/strict"` and `import test from "node:test"` in ES modules. Clean up listeners and timers with `t.after`.

## Done criteria

- [ ] `node --test guest/upload-replace.test.mjs` exits 0. CRC failure leaves the original intact and the next valid transfer replaces it.
- [ ] `npm test && node --test --test-concurrency=1 guest/upload-replace.test.mjs && npm run typecheck && npm run build` exits 0.
- [ ] `git diff --check` exits 0 and `git status --short --untracked-files=all` shows no new changes outside scope except the index row.
- [ ] Record the result in the index or send it to the designated reviewer.

## STOP conditions

If a supported workflow relies on writing through symlinks, retaining hard links or preserving special ownership or ACLs, report the compatibility decision before broadening the contract. If the local UART fixture is absent, reconcile that local work first. Stop if the live implementation differs materially from the excerpts, a required change falls outside scope, or a verification still fails after one targeted retry. Report the command and observed failure without private data.

## Maintenance notes

Atomic replacement needs space for both files while a transfer is active. Use the same guest build as the JVM fix when releasing. Long acknowledgment paths and protocol extensions require separate compatibility work.
