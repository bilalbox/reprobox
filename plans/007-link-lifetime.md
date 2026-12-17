# Plan 007 — Discard forwarding state when a link is removed

> Read the entire plan before editing. Run each check in order. Stop and report if a STOP condition applies. Update only your row in `plans/README.md` unless the reviewer maintains it.

**Drift check** — run `git diff --stat efc2bd2..HEAD -- src/App.tsx src/workers/l2-switch.ts tests/link-lifetime.test.mjs` and `git status --short --untracked-files=all`. Compare the excerpts with the checkout, including local changes. Record existing changes before starting. Line shifts are fine. Stop for a material mismatch.

## Status

- **Priority** P1
- **Effort** S
- **Risk** LOW
- **Depends on** [006-segment-isolation](006-segment-isolation.md)
- **Category** bug · finding #9
- **Planned at** commit `efc2bd2`, 2026-12-17

## Why this matters

Disconnect currently patches only linkUp. Recreating a wire on the same port and VLAN can silently restore 100% loss while the new controls say 0%. Stale MAC entries and pending sends also outlive a disconnected link.

## Current state

A VLAN override merges with the previous state. Turning an existing link down must preserve its sliders. Removing a link must discard them. The Sandbox uses a down base port and explicitly enables each assigned VLAN. Use distinct IDs for simultaneous segments and test reuse of an ID after release.

`src/App.tsx:697-704`

```
      const { vlanId, portIds } = edge.data;
      for (const portId of portIds) {
        switchWorkerRef.current?.postMessage({
          type: "set-impairment",
          portId,
          vlanId,
          config: { linkUp: false },
        });
```

`src/App.tsx:894-899`

```
        switchWorkerRef.current?.postMessage({
          type: "set-impairment",
          portId: vmId,
          vlanId,
          config: { linkUp: true },
        });
```

`src/workers/l2-switch.ts:181-185`

```
  } else if (msg.type === "set-impairment") {
    if (msg.vlanId !== undefined) {
      const key = `${msg.portId}:${msg.vlanId}`;
      const prev = linkImpairments.get(key) ?? impairments.get(msg.portId) ?? { ...DEFAULT_IMPAIRMENT };
      linkImpairments.set(key, { ...prev, ...msg.config });
```

`src/workers/l2-switch.ts:103-110`

```
  const sendCopy = () => {
    const copy = new Uint8Array(frame);
    port.postMessage({ type: "frame", frame: copy }, [copy.buffer]);
  };

  if (delay > 0) {
    setTimeout(sendCopy, delay);
  } else {
```

The audited checkout included local changes to `src/App.tsx` and `src/workers/vm-node.ts` plus untracked `src/lib/upload-ready.ts` and `guest/upload.test.mjs`. Preserve that work. A clean checkout at the stamped commit alone lacks the upload probe and test.

## Commands you will need

Run from the repository root with Node 24 and npm. Use `npm ci` in a fresh checkout. `npm run build` runs `cf build` and generates the ignored Cloudflare types needed by `npm run typecheck` (strict TypeScript, no emit). Build first when those declarations are absent. Both must exit 0. No lint script is defined. Use `npm test` for the offline Node suite.

## Scope

**In scope** — edit or create only these paths.

- `src/App.tsx`
- `src/workers/l2-switch.ts`
- `tests/link-lifetime.test.mjs`

**Out of scope** — Do not change the VLAN allocation policy, alter challenge defaults, change loss probability, or clear a whole capture on single-link removal.

## Git workflow

Use an isolated branch such as `advisor/007-link-lifetime`. Keep each logical change together. Match the short descriptive subjects in the repository history. Leave unrelated work intact. Do not push, deploy or open a PR.

## Steps

### 1. Characterize removal versus a temporary outage

Create tests with `openSwitch(t)` from `tests/fixtures/switch.mjs`. Attach a down base port, enable a single VLAN, set 100% loss, remove and recreate the same membership, then inject a frame. Separately lower and raise linkUp without removing it. The first case must deliver and the second must preserve the loss setting.

**Verify** with `node --test tests/link-lifetime.test.mjs` → the old merge behavior fails the recreation assertion.

### 2. Release membership explicitly

Add a typed remove-link message for a port and VLAN. In disconnectFlexEdge send it instead of patching linkUp. Delete only the matching override and learned MAC entries whose value and VLAN match. On detach-port purge all learned entries for that port. Initialize a new wire with a complete fresh impairment object. Preserve partial patches for existing links.

**Verify** with `npm run typecheck && node --test tests/link-lifetime.test.mjs` → recreation restores all defaults, temporary down/up retains settings and another VLAN on the same port is unaffected.

### 3. Invalidate in-flight deliveries

Associate delayed work with source and destination membership generations. Drop stale callbacks on removal or detach, even if port ID and VLAN are subsequently reused. Bound cleanup to the affected links and preserve unrelated queues. Drive timers with the Node test clock.

**Verify** with `npm test` → no old delayed frame arrives after recreation and ongoing traffic on other links continues.

## Test plan

Check both direct and switched paths. Test previous latency, MTU, jitter and loss individually, MAC learning after detach, two memberships sharing a VM, repeated removal and delayed traffic across reused identities.

Follow the Node built-in test style in `guest/upload.test.mjs:1–4`. Use `import assert from "node:assert/strict"` and `import test from "node:test"` in ES modules. Clean up listeners and timers with `t.after`.

## Done criteria

- [ ] `node --test tests/link-lifetime.test.mjs` exits 0. Recreated links deliver with defaults. A temporary outage retains the configured impairment.
- [ ] `npm test && npm run typecheck && npm run build` exits 0.
- [ ] `git diff --check` exits 0 and `git status --short --untracked-files=all` shows no new changes outside scope except the index row.
- [ ] Record the result in the index or send it to the designated reviewer.

## STOP conditions

If a port can remain enabled by a base fallback after removal in Sandbox, resolve the missing membership boundary before claiming teardown works. Do not globally disable challenge ports. Stop if the live implementation differs materially from the excerpts, a required change falls outside scope, or a verification still fails after one targeted retry. Report the command and observed failure without private data.

## Maintenance notes

New impairment fields should be initialized from one canonical default. Keep removal distinct from a timed outage, which should retain the original link identity.
