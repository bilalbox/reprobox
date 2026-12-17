# Plan 013 — Precache a complete production app for offline launch

> Read the entire plan before editing. Run each check in order. Stop and report if a STOP condition applies. Update only your row in `plans/README.md` unless the reviewer maintains it.

**Drift check** — run `git diff --stat efc2bd2..HEAD -- public/sw.js vite.config.ts src/main.tsx tools/offline-manifest.mjs tests/offline-shell.test.mjs tests/browser/offline.mjs package.json package-lock.json` and `git status --short --untracked-files=all`. Compare the excerpts with the checkout, including local changes. Record existing changes before starting. Line shifts are fine. Stop for a material mismatch.

## Status

- **Priority** P2
- **Effort** M
- **Risk** MED
- **Depends on** [001-test-baseline](001-test-baseline.md)
- **Category** bug · finding #12
- **Planned at** commit `efc2bd2`, 2026-12-17

## Why this matters

The launch objective is to reload and boot without a connection after one online visit. Registration occurs after load, so the first application bundle may never pass through the worker. The current precache omits generated JS, CSS, worker chunks and independently emitted challenge assets. Verify this suspected gap in a clean browser first.

## Current state

Vite builds the frontend and module workers, and Cloudflare serves static assets plus R2. The service worker must ignore /artifacts/ because VM images are handled in OPFS. The runtime cache writes currently are not tied to the event lifetime. Only the production build has the final hashed paths.

`public/sw.js:1-9`

```
const CACHE_NAME = "net-jvm-lab-shell-v1";
const PRECACHE_URLS = [
  "/",
  "/index.html",
  "/v64/v86.wasm",
  "/v64/v86-bochs-vga.js",
  "/v64/bios/seabios.bin",
  "/v64/bios/vgabios.bin",
];
```

`public/sw.js:39-44`

```
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // R2 artifacts are persisted in OPFS, not CacheStorage
  if (url.pathname.startsWith("/artifacts/")) return;

  event.respondWith(
```

`src/main.tsx:6-11`

```
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      // Service worker registration optional in unsupported contexts
    });
  });
```

`vite.config.ts:4-7`

```
export default defineConfig({
  plugins: [cloudflare()],
  worker: { format: "es" },
});
```

`src/App.tsx:238-240`

```
    const worker = new Worker(new URL("./workers/vm-node.ts", import.meta.url), {
      type: "module",
    });
```

`local-only-alternative.md:212`

```
| **M4: Offline & Deploy** | OPFS sync cache + Service Worker + `cf deploy` | Disconnect network after first load; reset and boot nodes offline |
```

The audited checkout included local changes to `src/App.tsx` and `src/workers/vm-node.ts` plus untracked `src/lib/upload-ready.ts` and `guest/upload.test.mjs`. Preserve that work. A clean checkout at the stamped commit alone lacks the upload probe and test.

## Commands you will need

Run from the repository root with Node 24 and npm. Use `npm ci` in a fresh checkout. `npm run build` runs `cf build` and generates the ignored Cloudflare types needed by `npm run typecheck` (strict TypeScript, no emit). Build first when those declarations are absent. Both must exit 0. No lint script is defined. Use `npm test` for the offline Node suite.

The offline browser gate needs a complete local `guest/out/artifacts/` containing `manifest.json`, `base.state.zst` and `rootfs.img.zst`. If these are absent, generate them in a disposable Linux amd64 checkout with Docker and zstd using `docker build -f guest/Dockerfile.kernel --output type=local,dest=guest/out guest && docker build -f guest/Dockerfile.rootfs --output type=local,dest=guest/out guest && node guest/build-snapshots.mjs`. Do not overwrite the owner's local images.

## Scope

**In scope** — edit or create only these paths.

- `public/sw.js`
- `vite.config.ts`
- `src/main.tsx`
- `tools/offline-manifest.mjs`
- `tests/offline-shell.test.mjs`
- `tests/browser/offline.mjs`
- `package.json`
- `package-lock.json`

**Out of scope** — Do not cache VM artifacts in CacheStorage, access production R2, rewrite the OPFS store, modify guest assets, change shared origin caches owned by other apps or add a runtime dependency.

## Git workflow

Use an isolated branch such as `advisor/013-offline-shell`. Keep each logical change together. Match the short descriptive subjects in the repository history. Leave unrelated work intact. Do not push, deploy or open a PR.

## Steps

### 1. Verify from an empty browser profile

Build once and identify the output root containing index.html and the v64 assets. Add Playwright as a dev dependency if absent with `npm install --save-dev playwright` and install Chromium with `npx playwright install chromium`. Write `tests/browser/offline.mjs` serving only the production client tree and local guest/out/artifacts over loopback with correct MIME types. Use a new context, visit once, wait for active worker and OPFS Cached, clear only the normal HTTP cache via Chromium DevTools Protocol, switch offline and reload. Select Sandbox and boot a Linux node. Fail on missing script, no terminal readiness or missing service worker control. Close the browser and server.

**Verify** with `npm run build && node tests/browser/offline.mjs` → on the old build capture a failing missing asset or demonstrate an incomplete shell by checking CacheStorage against the emitted JS and CSS list.

### 2. Generate the shell list at build time

Use a build-only Vite hook or a post-build script in `tools/offline-manifest.mjs` operating on the confirmed client output before packaging. Include root, HTML, emitted JS, CSS, workers and imported assets, plus v64 WASM, adapter and BIOS. Exclude the service worker itself, maps, server code and VM images. Hash the sorted paths and contents for a cache version. If importing the helper from strict TS requires extra types, use the post-build script. Validate the emitted service worker, not just a helper fixture.

**Verify** with `npm run build && node --test tests/offline-shell.test.mjs` → every generated browser entry is present, the version changes on content change and no artifact or server file is present.

### 3. Activate a complete shell

Precache the whole list under the versioned app-specific name during install. Reject incomplete installs. Match only the active cache, use the cached HTML for offline navigation, and limit cleanup to old Reprobox versions. Keep old clients coherent during upgrades. Attach any remaining writes to event.waitUntil during event dispatch or await them in respondWith. Avoid production shell caching on the development server. Update the browser test to check reset and a subsequent fresh node while offline.

**Verify** with `npm run build && node --test tests/offline-shell.test.mjs && node tests/browser/offline.mjs` → one online navigation suffices for offline reload, boot, reset and a second boot.

## Test plan

Use a small fake output tree for normal `npm test` and explicitly check real production output when the build exists. Browser smoke requires Chromium and valid local artifacts. Verify an unrelated origin cache survives activation, a failed asset fetch leaves the prior cache usable and /artifacts/ is absent from CacheStorage. Avoid false passes from HTTP cache.

Follow the Node built-in test style in `guest/upload.test.mjs:1–4`. Use `import assert from "node:assert/strict"` and `import test from "node:test"` in ES modules. Clean up listeners and timers with `t.after`.

## Done criteria

- [ ] `npm run build && node --test tests/offline-shell.test.mjs && node tests/browser/offline.mjs` exits 0. The browser completes the offline boot sequence with no failed app asset fetches.
- [ ] `npm test && npm run typecheck && npm run build` exits 0.
- [ ] `git diff --check` exits 0 and `git status --short --untracked-files=all` shows no new changes outside scope except the index row.
- [ ] Record the result in the index or send it to the designated reviewer.

## STOP conditions

If the clean browser can already boot with all files present in CacheStorage, record that evidence and reassess before changing the build. Stop if no local artifacts are available or the generated script would miss Cloudflare packaging. Stop if the live implementation differs materially from the excerpts, a required change falls outside scope, or a verification still fails after one targeted retry. Report the command and observed failure without private data.

## Maintenance notes

Update the asset selection as new worker types appear. Keep the browser check separate from fast Node tests. Production deployments must consume exactly the output validated here.
