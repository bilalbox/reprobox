# Plan 009 — Restore live Sandbox interfaces after a snapshot reset

> Read the entire plan before editing. Run each check in order. Stop and report if a STOP condition applies. Update only your row in `plans/README.md` unless the reviewer maintains it.

**Drift check** — run `git diff --stat efc2bd2..HEAD -- src/App.tsx src/flex/interfaces.ts src/workers/vm-node.ts tests/reset-interfaces.test.mjs guest/reset.test.mjs` and `git status --short --untracked-files=all`. Compare the excerpts with the checkout, including local changes. Record existing changes before starting. Line shifts are fine. Stop for a material mismatch.

## Status

- **Priority** P1
- **Effort** M
- **Risk** MED
- **Depends on** [006-segment-isolation](006-segment-isolation.md)
- **Category** bug · finding #6
- **Planned at** commit `efc2bd2`, 2026-12-17

## Why this matters

Restoring a local snapshot removed the configured eth0 address. The canvas continues showing its old assignment because interfaces are recorded separately from the template commands replayed by reset. The node looks wired but has lost connectivity.

## Current state

Sandbox assignments hold edge, interface, IP and VLAN. The reset path currently sends just hostname and initial template commands. The JVM and Nginx launch commands end with a shell background operator. ADR 0002 intentionally discards uploaded files on reset. Preserve only network configuration owned by the canvas.

`src/App.tsx:384-390`

```
    setNodes((prev) =>
      prev.map((n) => (n.id === activeNodeId ? { ...n, status: "booting" } : n)),
    );
    vmWorkersRef.current.get(activeNodeId)?.postMessage({
      type: "reset",
      initCommands: [`hostname ${node.id}`, ...node.initCommands],
    });
```

`src/flex/types.ts:51-56`

```
export interface NodeInterfaceAssignment {
  edgeId: string;
  iface: string;
  ip: string;
  vlanId: number;
}
```

`src/flex/types.ts:29-31`

```
    kind: "vm",
    description: "Starts LabServer (:8080 HTTP / :8443 TLS) with jSSLKeyLog",
    initCommands: ["/opt/lab/start-server.sh >/tmp/lab.log 2>&1 &"],
```

`src/workers/vm-node.ts:469-475`

```
async function resetNode(initCommands?: string[]): Promise<void> {
  if (!emulator || !cachedStateBuffer) return;
  bootStartedAt = performance.now();
  // Queue before restore: restore_state()+run() re-fires emulator-started, which flushes.
  queueBootstrap(undefined, initCommands);
  await emulator.restore_state(cachedStateBuffer.slice(0));
  emulator.run();
```

`src/App.tsx:1132-1139`

```
          {mode === "sandbox" && (
            <button
              type="button"
              className="btn-secondary"
              disabled={!activeNode}
              onClick={resetActiveNode}
            >
              Reset Snapshot
```

The audited checkout included local changes to `src/App.tsx` and `src/workers/vm-node.ts` plus untracked `src/lib/upload-ready.ts` and `guest/upload.test.mjs`. Preserve that work. A clean checkout at the stamped commit alone lacks the upload probe and test.

## Commands you will need

Run from the repository root with Node 24 and npm. Use `npm ci` in a fresh checkout. `npm run build` runs `cf build` and generates the ignored Cloudflare types needed by `npm run typecheck` (strict TypeScript, no emit). Build first when those declarations are absent. Both must exit 0. No lint script is defined. Use `npm test` for the offline Node suite. Guest tests need `guest/out/base.state` and the matching `guest/out/rootfs.img`. Use a disposable checkout for image generation. If images are absent, generate them with `docker build -f guest/Dockerfile.kernel --output type=local,dest=guest/out guest && docker build -f guest/Dockerfile.rootfs --output type=local,dest=guest/out guest && node guest/build-snapshots.mjs`. Use Docker on Linux amd64 with local zstd or the builder’s Docker fallback.

## Scope

**In scope** — edit or create only these paths.

- `src/App.tsx`
- `src/flex/interfaces.ts`
- `src/workers/vm-node.ts`
- `tests/reset-interfaces.test.mjs`
- `guest/reset.test.mjs`

**Out of scope** — No persistent guest overlays, new addressing scheme, challenge resets, template behavior changes or changes to unrelated nodes. Do not retain uploads.

## Git workflow

Use an isolated branch such as `advisor/009-reset-interfaces`. Keep each logical change together. Match the short descriptive subjects in the repository history. Leave unrelated work intact. Do not push, deploy or open a PR.

## Steps

### 1. Share the interface renderer

Move only command rendering from wireFlexNodes to `src/flex/interfaces.ts`. Accept the assigned iface, IP and VLAN as inputs. Generate idempotent base-link, tagged-interface creation and address replacement commands. Keep the existing address allocator. Extract a reset command builder placing hostname first, required networking next and the unchanged template commands last. Use explicit grouping to avoid swallowing a failed command with a broad fallback. Never concatenate a background operator directly with a conditional AND.

**Verify** with `node --test tests/reset-interfaces.test.mjs` → exact-order tests for no interfaces, untagged, tagged-only, mixed, removed assignments and all three templates pass.

### 2. Synchronize reset and bootstrap

Use the live assignment list for the active ID at reset. Update vmStatusRef and React together before posting reset. Guard against reset during boot, upload or a preceding reset. Invalidate delayed commands from the old generation, queue mutations made during restore for the correct worker, and drain once after bootstrap. Ensure reset on a running emulator produces one completion event. Preserve the other nodes and current switch policy.

**Verify** with `npm run typecheck && npm test` → queued connect, disconnect, duplicate reset and stale timer tests pass.

### 3. Check a real restore

Add `guest/reset.test.mjs` using the cached-state slice, restore_state and run sequence from vm-node. Apply real builder output for an untagged address and a second VLAN. Read `ip -color=never -o -4 addr` before and after restore. Wait for a shell-output marker distinct from the command echo. Repeat twice, removing the tagged assignment before the final restore.

**Verify** with `node --test guest/reset.test.mjs` → both addresses return on first reset and only the remaining address returns on the second.

## Test plan

Assert the generated command sequence is equivalent for fresh wiring and replay. Simulate a pending command and a worker replacement using a fake transport. In the VM assert actual command output, interface names and address prefixes. Do not match the input echo.

Follow the Node built-in test style in `guest/upload.test.mjs:1–4`. Use `import assert from "node:assert/strict"` and `import test from "node:test"` in ES modules. Clean up listeners and timers with `t.after`.

## Done criteria

- [ ] `node --test tests/reset-interfaces.test.mjs` exits 0. The unit suite confirms the latest topology wins and the headless restore test confirms the guest state.
- [ ] `npm test && node --test --test-concurrency=1 guest/reset.test.mjs && npm run typecheck && npm run build` exits 0.
- [ ] `git diff --check` exits 0 and `git status --short --untracked-files=all` shows no new changes outside scope except the index row.
- [ ] Record the result in the index or send it to the designated reviewer.

## STOP conditions

If the installed emulator requires an explicit stop before restore, verify its actual event sequence before changing that contract. Stop if a reset can still race with bytes sent to an active upload. Stop if the live implementation differs materially from the excerpts, a required change falls outside scope, or a verification still fails after one targeted retry. Report the command and observed failure without private data.

## Maintenance notes

Keep one renderer for live wiring and snapshot restoration. Preserve edge-down policy in the switch even when bringing the Linux parent interface up.
