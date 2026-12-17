# Reprobox improvement plans

Prepared 2026-12-17 against `efc2bd2` on main, including local UART3 readiness work. This backlog covers all 15 selected audit findings and [direction C, the network fault timeline](016-fault-timeline.md#proposed-first-experiment). The plan numbers reflect suggested execution order. The audit column preserves the original IDs.

**Start with [001](001-test-baseline.md)** for repeatable tests. The JVM startup failure and capture lifetime issue have independent checks and can proceed immediately. The timeline sketch can be reviewed now. Its test prototype depends on corrected forwarding.

## Execution order and status

| Plan | Audit | Outcome | Priority | Effort | Risk | Requires | Status |
|---|---|---|---|---|---|---|---|
| [001](001-test-baseline.md) | #4 | Establish a fast regression suite and a guest smoke suite | P1 | M | LOW | — | DONE |
| [002](002-jvm-startup.md) | #1 | Restore the Sandbox JVM server and verify agent startup | P1 | S | LOW | — | DONE — also needed java.logging; passes on rebuilt image in ../reprobox-imagebuild |
| [003](003-capture-lifetime.md) | #2 | Keep TLS session secrets inside the current capture | P1 | S | LOW | — | DONE |
| [004](004-workspace-exit.md) | #3 | Confirm destructive workspace changes | P1 | S | LOW | — | DONE |
| [005](005-challenge-readiness.md) | #7 | Wait for guest setup and settle failed challenge runs | P1 | M | MED | 001 | DONE — guest test passes on both current and rebuilt images |
| [006](006-segment-isolation.md) | #5 | Isolate direct links and switch broadcast domains | P1 | M | MED | 001 | DONE |
| [007](007-link-lifetime.md) | #9 | Discard forwarding state when a link is removed | P1 | S | LOW | 006 | DONE |
| [008](008-impairment.md) | #8 | Apply each link impairment once per traversal | P1 | M | MED | 007 | DONE |
| [009](009-reset-interfaces.md) | #6 | Restore live Sandbox interfaces after a snapshot reset | P1 | M | MED | 006 | DONE |
| [010](010-bidirectional-taps.md) | #13 | Show both directions of a tapped link | P2 | M | MED | 008 | DONE |
| [011](011-artifact-versions.md) | #10 | Revalidate the manifest and version VM image requests | P1 | M | MED | 001 | DONE |
| [012](012-opfs-generations.md) | #11 | Activate only complete VM image pairs in OPFS | P1 | L | MED | 011 | DONE |
| [013](013-offline-shell.md) | #12 | Precache a complete production app for offline launch | P2 | M | MED | 001 | DONE — adds playwright devDependency (cached Chromium 1259) for tests/browser/offline.mjs |
| [014](014-safe-uploads.md) | #14 | Preserve the previous guest file on failed upload | P1 | M | MED | 001 | DONE — passes on rebuilt image in ../reprobox-imagebuild |
| [015](015-architecture-docs.md) | #15 | Document the current workspaces and guest architecture | P3 | S | LOW | — | DONE |
| [016](016-fault-timeline.md) | C | Evaluate a timed network fault on one Sandbox link | P2 | M | MED | 008, 010 | DONE — spike only; Verdict REVISE (see docs/spikes/fault-timeline.md) |

Effort S means hours, M roughly a day and L multiple days. Risk describes the change itself. Move a row from TODO to IN PROGRESS, then DONE or BLOCKED with a short reason. Mark REJECTED only with a rationale. The reviewer owns status updates for dispatched work.

## Dependency notes

- **Test baseline** — 001 adds the fast Node suite, guest smoke command and reusable switch fixture. Plans 005, 006, 011, 013 and 014 use these gates. Plans 002, 003, 004 and 015 can start independently.
- **Networking** — 006 establishes segment identity. Follow with 007 for membership lifetime, then 008 for per-edge loss and MTU and 010 for two-way taps. Plan 009 branches from 006 and replays the interface assignments on reset. Test 016 only after 008 and 010. A successful spike permits a design review, with production UI still a separate decision.
- **Offline delivery** — 011 establishes the request and hash contract that 012 consumes. The app shell in 013 has its own cache and can proceed alongside this work. Recheck first-visit offline boot after integration.
- **Shared files** — serialize overlapping edits to `src/App.tsx`, `src/workers/vm-node.ts` and `src/workers/l2-switch.ts`. Recheck affected excerpts as earlier changes land. Build a final paired guest disk and state containing both 002 and 014. Run the guest tests from 005 and 009 against that pair. No deployment is part of these plans.

## Baseline and handoff

The original checkout had modified `src/App.tsx` and `src/workers/vm-node.ts`, plus untracked `src/lib/upload-ready.ts` and `guest/upload.test.mjs`. A separate checkout at HEAD lacks those changes. Compare the working copy before executing, and preserve that work together. Ignored `guest/out/` images and `.cloudflare/types/` declarations are also absent in a fresh checkout.

- The audit passed `npm run typecheck`, `node --test guest/upload.test.mjs` and `npm audit`. The root package initially lacks test and lint scripts. Plan 001 introduces `npm test` and `npm run test:guest`. Build and image-generation commands are executor gates and were not run in this planning pass.
- The local VM reproduced the missing Java instrumentation library and loss of an address on restore. Synthetic switch inputs reproduced stale TLS export data, cross-link broadcasts, repeated loss decisions, tagged MTU rejection and old loss after reconnect. The offline first-load finding still needs a clean browser reproduction.
- Run each plan's focused checks plus its final gates. After integration run `npm run build && npm run typecheck && npm test && npm run test:guest`, then `node tests/browser/offline.mjs` with the local images and Chromium prepared. Run `node --test tests/spikes/fault-timeline.test.mjs` separately for the optional prototype.
- The audit focused on the current React application, worker and guest paths. It excluded the historical Fly.io spike, emulator internals, live R2, deployed Cloudflare behavior and browser performance profiling.

## Findings considered and rejected

- **Replacing UART3 with 9p** — ADR 0002 records the tradeoff. Atomic upload replacement fits the existing protocol.
- **Removing Challenges to enforce ADR 0001** — the newer product surface is intentional. Resolve the documentation conflict in 015.
- **Treating the intentionally broken TLS chain and PMTUD path as startup failures** — these are learning exercises. Check service readiness separately from the user's repair.
- **Rewriting the packet table for speed** — there is no measured browser bottleneck yet. Profile before planning a rendering overhaul.
- **Adding topology persistence or repair grading** — separate product options A and B were outside the selected scope.
