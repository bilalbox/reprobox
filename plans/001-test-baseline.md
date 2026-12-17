# Plan 001 — Establish a fast regression suite and a guest smoke suite

> Read the entire plan before editing. Run each check in order. Stop and report if a STOP condition applies. Update only your row in `plans/README.md` unless the reviewer maintains it.

**Drift check** — run `git diff --stat efc2bd2..HEAD -- package.json tests/fixtures/switch.mjs tests/switch.test.mjs tests/scenarios.test.mjs tests/frames.test.mjs guest/boot.test.mjs` and `git status --short --untracked-files=all`. Compare the excerpts with the checkout, including local changes. Record existing changes before starting. Line shifts are fine. Stop for a material mismatch.

## Status

- **Priority** P1
- **Effort** M
- **Risk** LOW
- **Depends on** none
- **Category** tests · finding #4
- **Planned at** commit `efc2bd2`, 2026-12-17

## Why this matters

A successful typecheck and upload test coexisted with a broken JVM template and incorrect forwarding. Separate fast, deterministic contract tests from the heavier snapshot checks so contributors can run useful checks without building an image.

## Current state

The root is a Vite React app. There is no root test command. Vite imports repository JSON and asset URLs eagerly without validating the manifest. The switch uses messages and a periodic flush. The local upload test restores a single v86 VM and waits for two serial acknowledgments. The VM configuration uses three auxiliary UARTs.

`package.json:6-10`

```
  "scripts": {
    "dev": "cf dev",
    "build": "cf build",
    "typecheck": "tsc --noEmit"
  },
```

`src/challenges/loader.ts:5-13`

```
const manifestModules = import.meta.glob<ChallengeScenario>(
  "../../scenarios/*/scenario.json",
  { eager: true, import: "default" },
);

const assetModules = import.meta.glob<string>(
  "../../scenarios/*/assets/*",
  { eager: true, query: "?url", import: "default" },
);
```

`src/workers/l2-switch.ts:162-166`

```
  if (msg.type === "attach-port") {
    const port = msg.port;
    ports.set(msg.portId, port);
    impairments.set(msg.portId, { ...DEFAULT_IMPAIRMENT, ...msg.impairment });
    port.onmessage = (ev: MessageEvent<{ type: "frame"; frame: Uint8Array }>) => {
```

`guest/build-snapshots.mjs:67-72`

```
    uart1: true,
    uart2: true,
    uart3: true,
    net_device: { type: "virtio" },
    disable_speaker: true,
    autostart: true,
```

The audited checkout included local changes to `src/App.tsx` and `src/workers/vm-node.ts` plus untracked `src/lib/upload-ready.ts` and `guest/upload.test.mjs`. Preserve that work. A clean checkout at the stamped commit alone lacks the upload probe and test.

## Commands you will need

Run from the repository root with Node 24 and npm. Use `npm ci` in a fresh checkout. `npm run build` runs `cf build` and generates the ignored Cloudflare types needed by `npm run typecheck` (strict TypeScript, no emit). Build first when those declarations are absent. Both must exit 0. No lint script is defined. Add `npm test` for the offline Node suite. Guest tests need `guest/out/base.state` and the matching `guest/out/rootfs.img`. Use a disposable checkout for image generation. If images are absent, generate them with `docker build -f guest/Dockerfile.kernel --output type=local,dest=guest/out guest && docker build -f guest/Dockerfile.rootfs --output type=local,dest=guest/out guest && node guest/build-snapshots.mjs`. Use Docker on Linux amd64 with local zstd or the builder’s Docker fallback.

## Scope

**In scope** — edit or create only these paths.

- `package.json`
- `tests/fixtures/switch.mjs`
- `tests/switch.test.mjs`
- `tests/scenarios.test.mjs`
- `tests/frames.test.mjs`
- `guest/boot.test.mjs`

**Out of scope** — No product changes, dependencies, lockfile churn, Fly.io tests, or modifications to the local upload test. Leave known defects out of baseline expectations.

## Git workflow

Use an isolated branch such as `advisor/001-test-baseline`. Keep each logical change together. Match the short descriptive subjects in the repository history. Leave unrelated work intact. Do not push, deploy or open a PR.

## Steps

### 1. Exercise the actual switch worker

In `tests/fixtures/switch.mjs` expose `openSwitch(t)` with attach, request, inject, delivered, events and flush helpers. Return an object exposing `attach(portId, impairment)`, `request(message)`, `inject(portId, frame)`, `delivered`, `events` and `flush()`. Record destination IDs and frames in order. Use a fresh worker module instance per test, synthetic MessagePorts and captured postMessage. Stub the interval only during import and invoke its callback for flush. Restore globals with cleanup even on failure. Test two up ports, a down port, learning after a reply, and a clear followed by packet export. Inspect public events and bytes.

**Verify** with `node --test tests/switch.test.mjs` → all cases pass, process exits without a live interval.

### 2. Check manifest and binary contracts

Read each `scenarios/*/scenario.json` with Node fs. Validate unique scenario IDs, unique node IDs per scenario, unlocked default node, link endpoints, upload assets and 16 MiB limit. Validate 64 hex characters for the flag hash without printing answers. Exercise invalid fixtures in memory. In frames.test.mjs import `src/lib/upload-frame.ts` and `src/lib/pcapng.ts` directly. Check CRC32 of ASCII 123456789 equals 0xcbf43926, path and size rejection, section lengths, four-byte padding and a timestamp above 2^32.

**Verify** with `node --test tests/scenarios.test.mjs tests/frames.test.mjs` → all bundled scenarios pass and each negative fixture is rejected.

### 3. Provide separate entry points

Add `test` running `node --test tests/*.test.mjs` and `test:guest` running `node --test --test-concurrency=1 guest/*.test.mjs`. Add a tracked boot test restoring the matching disk and snapshot using the V86 options in `guest/build-snapshots.mjs` but replace kernel and initrd boot with `initial_state` as in the local upload test. Assert real shell output using a split marker whose full value never appears in the echoed input. Destroy the VM in cleanup. Fail clearly for missing images.

**Verify** with `npm test && npm run test:guest` → both exit 0 with the existing guest artifacts, including the local upload test when present.

## Test plan

Exercise all three fast files and one actual boot. Keep VM fixtures under guest so removing the ignored artifacts leaves `npm test` functional. Avoid sleeps as success criteria. Give the guest an explicit timeout and include just the failed phase in diagnostics.

Follow the Node built-in test style in `guest/upload.test.mjs:1–4`. Use `import assert from "node:assert/strict"` and `import test from "node:test"` in ES modules. Clean up listeners and timers with `t.after`.

## Done criteria

- [ ] `npm test && npm run test:guest` exits 0. Fast tests run with no network or guest files. The guest suite includes a shell assertion.
- [ ] `npm test && node --test --test-concurrency=1 guest/boot.test.mjs && npm run typecheck && npm run build` exits 0.
- [ ] `git diff --check` exits 0 and `git status --short --untracked-files=all` shows no new changes outside scope except the index row.
- [ ] Record the result in the index or send it to the designated reviewer.

## STOP conditions

If the installed Node cannot import erasable TypeScript, use the audited Node 24 runtime first. If the emulator requires a different machine configuration, report the mismatch before regenerating images. Stop if the live implementation differs materially from the excerpts, a required change falls outside scope, or a verification still fails after one targeted retry. Report the command and observed failure without private data.

## Maintenance notes

Keep the fixture a thin transport adapter. Assertions about delivery must exercise the real switch. When adding a manifest field, update both positive and negative cases.
