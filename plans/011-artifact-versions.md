# Plan 011 — Revalidate the manifest and version VM image requests

> Read the entire plan before editing. Run each check in order. Stop and report if a STOP condition applies. Update only your row in `plans/README.md` unless the reviewer maintains it.

**Drift check** — run `git diff --stat efc2bd2..HEAD -- worker/index.ts src/workers/opfs-store.ts src/lib/artifact-url.ts tests/artifact-cache.test.mjs` and `git status --short --untracked-files=all`. Compare the excerpts with the checkout, including local changes. Record existing changes before starting. Line shifts are fine. Stop for a material mismatch.

## Status

- **Priority** P1
- **Effort** M
- **Risk** MED
- **Depends on** [001-test-baseline](001-test-baseline.md)
- **Category** bug · finding #10
- **Planned at** commit `efc2bd2`, 2026-12-17

## Why this matters

The release manifest and compressed files are overwritten under stable keys, while the HTTP response allows one year of immutable caching. A returning browser can miss a rebuilt guest or pair a new manifest with old compressed bytes.

## Current state

The Worker maps URL pathname to an R2 key. The manifest supplies a SHA-256 for each compressed file. The client checks those bytes before extraction. The service worker leaves /artifacts/ to regular fetch and OPFS. Use that existing digest for request identity. A query parameter alone does not make the underlying R2 object immutable.

`worker/index.ts:8-10`

```
    const key = url.pathname.slice("/artifacts/".length);
    if (!key) {
      return new Response("Missing artifact key", { status: 400 });
```

`worker/index.ts:22-26`

```
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("etag", object.httpEtag);
    headers.set("cache-control", "public, max-age=31536000, immutable");
    headers.set("accept-ranges", "bytes");
```

`worker/index.ts:45-48`

```
    return new Response(request.method === "HEAD" ? null : object.body, {
      status: isPartial ? 206 : 200,
      headers,
    });
```

`src/workers/opfs-store.ts:127-133`

```
async function syncArtifacts(manifestUrl = "/artifacts/manifest.json"): Promise<void> {
  const dir = await getLabDir();
  let manifest: ArtifactManifest;
  try {
    const res = await fetch(manifestUrl);
    if (!res.ok) {
      throw new Error(`Failed to load ${manifestUrl}: HTTP ${res.status}`);
```

`src/workers/opfs-store.ts:171-173`

```
    const compressed = await downloadWithProgress(
      `/artifacts/${key}`,
      meta.bytes,
```

`guest/build-snapshots.mjs:102-106`

```
  const zstStatePath = resolve(ARTIFACTS_DIR, "base.state.zst");
  compressZstd(rawStatePath, zstStatePath);

  const rootfsZstPath = resolve(ARTIFACTS_DIR, "rootfs.img.zst");
  compressZstd(resolve(OUT_DIR, "rootfs.img"), rootfsZstPath);
```

The audited checkout included local changes to `src/App.tsx` and `src/workers/vm-node.ts` plus untracked `src/lib/upload-ready.ts` and `guest/upload.test.mjs`. Preserve that work. A clean checkout at the stamped commit alone lacks the upload probe and test.

## Commands you will need

Run from the repository root with Node 24 and npm. Use `npm ci` in a fresh checkout. `npm run build` runs `cf build` and generates the ignored Cloudflare types needed by `npm run typecheck` (strict TypeScript, no emit). Build first when those declarations are absent. Both must exit 0. No lint script is defined. Use `npm test` for the offline Node suite.

## Scope

**In scope** — edit or create only these paths.

- `worker/index.ts`
- `src/workers/opfs-store.ts`
- `src/lib/artifact-url.ts`
- `tests/artifact-cache.test.mjs`

**Out of scope** — No live R2 calls, production purges, changes to the manifest schema, disk format, compression, sync activation or publication tools. Do not disable digest verification.

## Git workflow

Use an isolated branch such as `advisor/011-artifact-versions`. Keep each logical change together. Match the short descriptive subjects in the repository history. Leave unrelated work intact. Do not push, deploy or open a PR.

## Steps

### 1. Pin HTTP semantics

Create tests/artifact-cache.test.mjs and dynamically import worker/index.ts as a default export. Use Node Request and Response with a fake VM_IMAGES.get object implementing the fields consumed by worker/index.ts. Exercise GET and HEAD for manifest and images, a valid range with offset and length, and a missing object. Require revalidation on every mutable URL and verify content-length, ETag and content-range survive.

**Verify** with `node --test tests/artifact-cache.test.mjs` → existing one-year immutable header fails the manifest assertion.

### 2. Fix response and request identities

Return `Cache-Control: no-cache` on mutable keys including when query parameters are supplied. Preserve status and byte ranges. Request the manifest with `cache: 'no-cache'` or stricter to bypass already-fresh legacy entries. Build compressed requests with a shared URL helper adding the expected SHA-256 as a query parameter, leaving the R2 pathname unchanged. Use a cache-bypassing retry once on digest mismatch. Do not write mismatching bytes.

**Verify** with `npm run typecheck && node --test tests/artifact-cache.test.mjs` → old headers disappear, distinct digests give distinct URLs, correct digest succeeds and persistent mismatch fails.

### 3. Model two releases

Drive the OPFS sync entry with a fake fetch and minimal in-memory directory. Serve manifest A, then B under the same path. Simulate stale bytes on B’s first attempt and a persistent mismatch separately. Check unchanged hashes skip artifact fetch. Assert requests do not refer to a real bucket.

**Verify** with `npm test` → the second sync obtains B or reports an error and never records the wrong hash.

## Test plan

Use tiny generated buffers and crypto.subtle.digest. Verify a 206 GET and a bodyless HEAD. Test old stable URLs and digest-bearing URLs, manifest offline fallback and a failed retry with no writes for the rejected object.

Follow the Node built-in test style in `guest/upload.test.mjs:1–4`. Use `import assert from "node:assert/strict"` and `import test from "node:test"` in ES modules. Clean up listeners and timers with `t.after`.

## Done criteria

- [ ] `node --test tests/artifact-cache.test.mjs` exits 0. The mutable manifest is revalidated, each changed hash gets a distinct request and checksum failures remain fatal.
- [ ] `npm test && npm run typecheck && npm run build` exits 0.
- [ ] `git diff --check` exits 0 and `git status --short --untracked-files=all` shows no new changes outside scope except the index row.
- [ ] Record the result in the index or send it to the designated reviewer.

## STOP conditions

If deployed artifacts already use content-addressed R2 object paths, verify those semantics first. Do not cache a mutable response as immutable based on an unchecked query string. Stop if the live implementation differs materially from the excerpts, a required change falls outside scope, or a verification still fails after one targeted retry. Report the command and observed failure without private data.

## Maintenance notes

Upload both compressed objects before publishing a new manifest. The temporary mismatch during a deployment must fail safely. Switch to immutable headers only for truly immutable object keys.
