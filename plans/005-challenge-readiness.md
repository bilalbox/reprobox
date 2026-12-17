# Plan 005 — Wait for guest setup and settle failed challenge runs

> Read the entire plan before editing. Run each check in order. Stop and report if a STOP condition applies. Update only your row in `plans/README.md` unless the reviewer maintains it.

**Drift check** — run `git diff --stat efc2bd2..HEAD -- src/App.tsx src/workers/vm-node.ts src/challenges/provision.ts src/challenges/types.ts src/components/ChallengeWorkspace.tsx scenarios/01-missing-intermediate/scenario.json scenarios/02-pmtud-blackhole/scenario.json scenarios/03-jvm-memory-leak/scenario.json tests/provision.test.mjs guest/provision.test.mjs` and `git status --short --untracked-files=all`. Compare the excerpts with the checkout, including local changes. Record existing changes before starting. Line shifts are fine. Stop for a material mismatch.

## Status

- **Priority** P1
- **Effort** M
- **Risk** MED
- **Depends on** [001-test-baseline](001-test-baseline.md)
- **Category** bug · finding #7
- **Planned at** commit `efc2bd2`, 2026-12-17

## Why this matters

An emulator can start while the guest is still initializing. Posting shell commands immediately marks a challenge ready even if Nginx or Java never starts. Worker errors do not reject the readiness promise, so the UI can also remain stuck.

## Current state

A run has multiple concurrent nodes. Each serial bootstrap is delayed and each upload is acknowledged separately. The local UART3 probe handles file receiver readiness only. Keep that probe, the 16 MiB cap and challenge-only setup separate from Sandbox boot. Use the existing typed worker request/event unions and listener cleanup pattern.

`src/App.tsx:436-443`

```
      const waitForNodeReady = (nodeId: string) =>
        new Promise<void>((resolve) => {
          if (vmStatusRef.current.get(nodeId) === "ready") {
            resolve();
            return;
          }
          nodeReadyResolversRef.current.set(nodeId, resolve);
        });
```

`src/App.tsx:516-519`

```
              vmWorkersRef.current.get(nodeSpec.id)?.postMessage({
                type: "serial0-input",
                data: `${setupCmds.join(" && ")} && clear\n`,
              });
```

`src/App.tsx:529-532`

```
        if (challengeRunIdRef.current === runId) {
          setChallengeProvisionState("ready");
          setChallengeProvisionDetail("");
        }
```

`src/workers/vm-node.ts:462-466`

```
  vm.add_listener("emulator-started", () => {
    const bootMs = Math.round(performance.now() - bootStartedAt);
    postMessage({ type: "ready", nodeId, bootMs } satisfies VmNodeEvent);
    flushBootstrap(vm);
  });
```

`src/lib/upload-ready.ts:12-16`

```
    const finish = (ready: boolean) => {
      clearTimeout(timeout);
      vm.remove_listener("serial3-output-byte", receive);
      resolve(ready);
    };
```

`scenarios/01-missing-intermediate/assets/setup-nginx.sh:64`

```
nginx -s reload 2>/dev/null || nginx >/tmp/nginx.log 2>&1 &
```

`scenarios/03-jvm-memory-leak/assets/setup-app.sh:4-8`

```
/opt/jdk-slim/bin/java \
  -XX:TieredStopAtLevel=1 \
  -XX:+UseSerialGC \
  -Xms32m -Xmx96m \
  -jar /tmp/challenge/billing-service.jar >/tmp/billing.log 2>&1 &
```

The audited checkout included local changes to `src/App.tsx` and `src/workers/vm-node.ts` plus untracked `src/lib/upload-ready.ts` and `guest/upload.test.mjs`. Preserve that work. A clean checkout at the stamped commit alone lacks the upload probe and test.

## Commands you will need

Run from the repository root with Node 24 and npm. Use `npm ci` in a fresh checkout. `npm run build` runs `cf build` and generates the ignored Cloudflare types needed by `npm run typecheck` (strict TypeScript, no emit). Build first when those declarations are absent. Both must exit 0. No lint script is defined. Use `npm test` for the offline Node suite. Guest tests need `guest/out/base.state` and the matching `guest/out/rootfs.img`. Use a disposable checkout for image generation. If images are absent, generate them with `docker build -f guest/Dockerfile.kernel --output type=local,dest=guest/out guest && docker build -f guest/Dockerfile.rootfs --output type=local,dest=guest/out guest && node guest/build-snapshots.mjs`. Use Docker on Linux amd64 with local zstd or the builder’s Docker fallback.

## Scope

**In scope** — edit or create only these paths.

- `src/App.tsx`
- `src/workers/vm-node.ts`
- `src/challenges/provision.ts`
- `src/challenges/types.ts`
- `src/components/ChallengeWorkspace.tsx`
- `scenarios/01-missing-intermediate/scenario.json`
- `scenarios/02-pmtud-blackhole/scenario.json`
- `scenarios/03-jvm-memory-leak/scenario.json`
- `tests/provision.test.mjs`
- `guest/provision.test.mjs`

**Out of scope** — No edits to challenge solutions, locked roles, server configs, upload protocol, grading, Sandbox reset or guest images. Do not require the learner’s intentionally failing request to succeed.

## Git workflow

Use an isolated branch such as `advisor/005-challenge-readiness`. Keep each logical change together. Match the short descriptive subjects in the repository history. Leave unrelated work intact. Do not push, deploy or open a PR.

## Steps

### 1. Own asynchronous work per run

Extract a run coordinator in `src/challenges/provision.ts` with injected clock, signal and worker transport. Register resolve and reject before boot. Handle worker errors, message deserialization errors, startup timeout, canceled asset fetch, upload failure and teardown. On first fault invalidate sibling progress, cancel pending waits, remove listeners and leave one terminal error. Check run ID and original worker identity after every await, especially before posting fetched bytes. Test with fake workers and no real timeouts.

**Verify** with `node --test tests/provision.test.mjs` → boot failure, cancellation, timeouts and reset with reused node ID all settle once.

### 2. Wait for the guest to finish

Extend vm-node messages for challenge-only boot acknowledgment and setup completion, keyed by run, node and phase. Register listeners before sending. Append an exit-status marker to each shell phase using a split printf format so command echo cannot match it. Accept only a complete, normalized output line with the right ID. Keep serial output flowing to xterm. On the upload path wait for the existing UART3 probe. Remove the fixed 300 ms readiness assumption. Prevent interactive input from interleaving during guest setup. Use bounded waits with phase and node in errors.

**Verify** with `npm run typecheck && node --test tests/provision.test.mjs` → split lines, echoed commands, nonzero exit, stale replies and success are handled.

### 3. Check the intended starting condition

Add an optional typed readiness probe per node to the manifests. After setup, poll with a finite deadline. Check TLS Nginx is listening locally on 443 without validating or repairing its broken chain. Check PMTUD server loopback /health on 80 and billing /health on 8080. Check client bootstrap exit status. Require every node to acknowledge before ready. Keep locked terminals inaccessible and Reset Level usable. Use a longer bounded JVM startup deadline than a single shell command.

**Verify** with `npm run typecheck && npm test` → all scenarios pass validation and the coordinator stays pending until the last probe.

### 4. Exercise real setup

Add a headless guest test restoring once per role sequentially. Read the real manifest, feed its assets via the UART3 helpers, then run the same setup and readiness code. Verify successful service startup and a deliberate test-only failed command. Tear down each VM with a bounded timeout.

**Verify** with `node --test --test-concurrency=1 guest/provision.test.mjs guest/upload.test.mjs` → all three fixtures reach their expected starting condition and the error case is detected.

## Test plan

Test the coordinator using a controlled timer and a pair of independent nodes. Include a late upload after reset, one worker failure during sibling setup, lost boot reply, duplicate end marker, and an upload-free client. Check failed runs never transition back to progress. Use the real guest test to exercise the shell marker parser.

Follow the Node built-in test style in `guest/upload.test.mjs:1–4`. Use `import assert from "node:assert/strict"` and `import test from "node:test"` in ES modules. Clean up listeners and timers with `t.after`.

## Done criteria

- [ ] `node --test tests/provision.test.mjs` exits 0. There are no unresolved run promises or scheduled timers after success, cancel or error.
- [ ] `npm test && node --test --test-concurrency=1 guest/provision.test.mjs && npm run typecheck && npm run build` exits 0.
- [ ] `git diff --check` exits 0 and `git status --short --untracked-files=all` shows no new changes outside scope except the index row.
- [ ] Record the result in the index or send it to the designated reviewer.

## STOP conditions

If the checkout lacks the referenced UART3 changes, or the guest cannot distinguish a command echo from completion, report that before switching channels. Never use a longer sleep as proof of readiness. Stop if the live implementation differs materially from the excerpts, a required change falls outside scope, or a verification still fails after one targeted retry. Report the command and observed failure without private data.

## Maintenance notes

New background services need their own non-destructive checks. Keep service-start checks separate from learner success criteria. Inspect concurrent run cancellation whenever adding a new await.
