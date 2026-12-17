# Plan 016 — Evaluate a timed network fault on one Sandbox link

> Read the entire plan before editing. Run each check in order. Stop and report if a STOP condition applies. Update only your row in `plans/README.md` unless the reviewer maintains it.

**Drift check** — run `git diff --stat efc2bd2..HEAD -- docs/spikes/fault-timeline.md tests/spikes/fault-timeline.mjs tests/spikes/fault-timeline.test.mjs` and `git status --short --untracked-files=all`. Compare the excerpts with the checkout, including local changes. Record existing changes before starting. Line shifts are fine. Stop for a material mismatch.

## Status

- **Priority** P2
- **Effort** M
- **Risk** MED
- **Depends on** [008-impairment](008-impairment.md), [010-bidirectional-taps](010-bidirectional-taps.md)
- **Category** direction · direction C
- **Planned at** commit `efc2bd2`, 2026-12-17

## Why this matters

A developer testing reconnect or retry behavior currently has to move a slider or toggle a wire mid-request and remember when it happened. A short timed outage would make it possible to compare two retry strategies against the same configured fault, then inspect recovery against observed packet time. This is a design experiment. The user has not approved a production feature.

## Proposed first experiment

**Question for the developer** — After a three-second outage, when does the client send its first retry, and does the server reply?

Start with a single preset in the existing Sandbox link inspector. Select a live link, start traffic in the guest, then press **Run outage**. Let the user change the delay and duration before a run. Keep the first version to one link and one timed outage. Settle on additional controls only after watching a developer compare two runs.

```text
node-1 ↔ node-2     VLAN 1                         Tap active
Timed outage         Start after [ 5 ] s     Down for [ 3 ] s

0 s                   5 s          8 s                   13 s
├────── baseline ─────┼─── down ───┼────── recovery ───────┤
                      ▲            ▲
                   Link down    Restored

[ Run outage ]       [ Stop ]       [ Run again ]
```

The last five seconds are a proposed observation window. The baseline resumes at eight seconds. Run again reuses the schedule with a fresh run ID and the link’s current baseline. During playback, disable competing edits on that edge only. Keep Stop available and make changes accessible through text and a live status region. A link already down cannot start the preset.

### Expected trace for a controlled test

For each row, inject one uniquely numbered frame per direction on A–B and a control frame on independent C–D. Use initially up links with zero loss and delay. Apply all due transitions before a frame at the same timestamp.

| Elapsed | Transition | A ↔ B frames delivered | C → D frames delivered |
|---|---|---|---|
| 0 ms | Run started | Both | One |
| 4,999 ms | None | Both | One |
| 5,000 ms | Link down | Neither | One |
| 7,999 ms | None | Neither | One |
| 8,000 ms | Baseline restored | Both | One |
| 13,000 ms | Observation ends | Both | One |

**Acceptance target** — 8 of 12 test frames on A–B and all 6 control frames on C–D. This table specifies expected behavior. No timeline prototype has been run.

### Data and timing decisions

- A run holds `runId`, `edgeId`, `generation`, `startedUs`, `delayMs`, `downMs` and a copy of all five baseline fields. Accept finite whole milliseconds only. Reject a negative delay, a nonpositive duration and unsafe deadline arithmetic.
- The switch overlays `linkUp: false` on the live edge for the outage. It restores the original latency, jitter, loss, MTU and link state together. Dropping an edge invalidates the run. Never restore into a newly created edge, even if the VLAN was reused.
- Compare current time with absolute deadlines on every timer wake **and before policy evaluation for a frame**. A late start shortens the effective interval. A wake after both boundaries marks a missed interval. Never extend the outage to compensate.
- Record `runId`, `edgeId`, `kind`, `scheduledUs` and `observedUs`. Render observed markers and skew on the same time axis as packets. Keep markers separate from packets so a silent outage is still visible and exported frames remain real traffic.
- Stop during a fault restores the baseline once. Stop before the fault cancels it. Clearing capture drops historical markers without changing link state. A lab teardown invalidates callbacks. A node reset affecting this edge should stop playback and restore the baseline before the guest restarts.
- The switch can discard packets before capture. A missing frame does not prove the guest never tried to send. Label the measurement **first observed frame after restoration**. Show **no observed recovery** if none is seen by the end of the window. User traffic or application logs are required to infer application-level recovery.

### Decision rule

Proceed to a browser prototype if the exact trace passes, cancellation leaves every link in its expected state, and a developer can distinguish scheduled downtime from recovery time in the sketch. Revise if timing or visibility is ambiguous. Drop the idea if the existing manual toggle answers the same diagnostic question just as reliably in a comparison.

The main open question is whether developers need automatic triggering on a packet or request. Defer triggered faults, multiple links, saved schedules and random fault replay until the single-link workflow proves useful.

## Current state

Sandbox already has Link Up, latency, jitter, drop, MTU and Tap Link in the selected-edge inspector. One direct wire spans two VM ports. A switched edge spans one VM port. A single worker owns forwarding and the capture clock. PacketInspector currently displays time relative to the first retained packet, which changes as old packets roll off. Preserve the absolute worker timestamp for every marker.

`src/components/FlexCanvas.tsx:209-216`

```
      {selectedEdge && selectedEdge.data && (
        <div className="link-inspector-bar" role="region" aria-label="Selected link controls">
          <div className="link-inspector-title">
            <strong>
              {selectedEdge.source} &harr; {selectedEdge.target}
            </strong>
            <span className="pill">VLAN {selectedEdge.data.vlanId}</span>
            <span className="pill">{selectedEdge.data.ifaceLabel}</span>
```

`src/workers/l2-switch.ts:4-10`

```
export interface LinkImpairment {
  linkUp: boolean;
  latencyMs: number;
  jitterMs: number;
  dropPct: number;
  mtuClamp: number; // 0 = no clamp
}
```

`src/workers/l2-switch.ts:52-58`

```
let nextPacketId = 1;
const baseTimeUs = Date.now() * 1000;
const basePerfUs = performance.now() * 1000;

function nowUs(): number {
  return Math.floor(baseTimeUs + (performance.now() * 1000 - basePerfUs));
}
```

`src/flex/types.ts:96-102`

```
export interface FlexLinkData extends Record<string, unknown> {
  vlanId: number;
  portIds: string[];
  ifaceLabel: string;
  impairment: LinkImpairment;
  tapped: boolean;
}
```

`src/components/PacketInspector.tsx:19-21`

```
function formatRelTime(tsUs: number, firstTsUs: number): string {
  return ((tsUs - firstTsUs) / 1_000_000).toFixed(4);
}
```

The audited checkout included local changes to `src/App.tsx` and `src/workers/vm-node.ts` plus untracked `src/lib/upload-ready.ts` and `guest/upload.test.mjs`. Preserve that work. A clean checkout at the stamped commit alone lacks the upload probe and test.

## Commands you will need

Run from the repository root with Node 24 and npm. Use `npm ci` in a fresh checkout. `npm run build` runs `cf build` and generates the ignored Cloudflare types needed by `npm run typecheck` (strict TypeScript, no emit). Build first when those declarations are absent. Both must exit 0. No lint script is defined. Use `npm test` for the offline Node suite.

## Scope

**In scope** — edit or create only these paths.

- `docs/spikes/fault-timeline.md`
- `tests/spikes/fault-timeline.mjs`
- `tests/spikes/fault-timeline.test.mjs`

**Out of scope** — No production changes, component implementation, guest commands, deployment, external telemetry, new libraries, saved topologies, packet replay, PCAPNG extension or general scripting language. Keep the prototype in test-only files.

## Git workflow

Use an isolated branch such as `advisor/016-fault-timeline`. Keep each logical change together. Match the short descriptive subjects in the repository history. Leave unrelated work intact. Do not push, deploy or open a PR.

## Steps

### 1. Describe the single-link experiment

Write a one-page decision brief in docs/spikes/fault-timeline.md using the Proposed first experiment section. Sketch the selected-link control and the packet event strip. Define Run, Stop and Run again, the restored baseline and what a missed interval looks like. Compare the worker clock against React timers. Include a user task comparing two reconnect attempts. Keep the interaction keyboard operable and make state understandable without color.

**Verify** with `rg -n 'Run again|Stop|baseline|missed|worker' docs/spikes/fault-timeline.md` → the brief names all five concepts.

### 2. Prototype timing and cancellation

Build an isolated scheduler with injected nowUs, wakeAt, cancelWake, apply and emit callbacks. Use one immutable run definition and one captured baseline. Validate ordered, positive, non-overlapping durations and a live edge generation. Use a monotonic absolute deadline and reconcile on every wake. Before applying a transition verify run ID and edge generation. Record scheduled and observed times. A wake past an entire outage records it as missed and never forces a late outage.

**Verify** with `node --test tests/spikes/fault-timeline.test.mjs` → deterministic clock cases pass including long wake delay, same-time cancellation, repeated run and stale callbacks.

### 3. Exercise actual forwarding

Adapt `tests/fixtures/switch.mjs` from inside the test without modifying it. Use a real set-impairment request for each edge endpoint in the same synchronous turn, then inject numbered synthetic frames in each direction. Interleave traffic on a control link. Compare delivered frame IDs against the Expected trace table. Simulate a clock jump, edge deletion and a fresh run with a reused VLAN. Persist only aggregate results in the brief.

**Verify** with `node --test tests/spikes/fault-timeline.test.mjs` → the expected delivery sets and one event per effective transition match exactly.

### 4. Make the decision reviewable

Record observed results in a Results section and choose PROCEED, REVISE or DROP on its own line under a Verdict heading, using the format `Verdict REVISE`. State what the fake clock cannot prove. Provide the next smallest browser experiment, the user success signal and remaining questions. Keep the product decision separate from a passing simulation.

**Verify** with `node --test tests/spikes/fault-timeline.test.mjs && grep -qxE 'Verdict (PROCEED|REVISE|DROP)' docs/spikes/fault-timeline.md` → tests pass and one explicit verdict is present.

## Test plan

Use a deterministic microsecond clock and a real switch fixture. Run at least the normal sequence, stop before fault, stop during fault, a late wake within the fault, wake after the fault, edge deleted and recreated, tap cleared, invalid durations, two runs with fresh IDs, and baseline settings other than defaults. Assert no orphan timer and no packet or key data in event records.

Follow the Node built-in test style in `guest/upload.test.mjs:1–4`. Use `import assert from "node:assert/strict"` and `import test from "node:test"` in ES modules. Clean up listeners and timers with `t.after`.

## Done criteria

- [ ] `node --test tests/spikes/fault-timeline.test.mjs` exits 0. The prototype produces an exact recipient trace and the brief includes a verdict and explicit limitations.
- [ ] `npm test && npm run typecheck && npm run build` exits 0.
- [ ] `git diff --check` exits 0 and `git status --short --untracked-files=all` shows no new changes outside scope except the index row.
- [ ] Record the result in the index or send it to the designated reviewer.

## STOP conditions

If applying both endpoints cannot be made atomic within a simulated worker turn, document REVISE. If the only way to show success is production UI code, stop at the test trace and report the unresolved integration question. Stop if the live implementation differs materially from the excerpts, a required change falls outside scope, or a verification still fails after one targeted retry. Report the command and observed failure without private data.

## Maintenance notes

Use the switch as the timing authority. A later browser implementation should measure actual timer skew on a busy foreground tab and a background tab. An identical schedule cannot promise identical network outcomes or guest CPU progress.
