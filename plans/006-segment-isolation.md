# Plan 006 — Isolate direct links and switch broadcast domains

> Read the entire plan before editing. Run each check in order. Stop and report if a STOP condition applies. Update only your row in `plans/README.md` unless the reviewer maintains it.

**Drift check** — run `git diff --stat efc2bd2..HEAD -- src/App.tsx src/flex/segments.ts src/flex/types.ts src/workers/l2-switch.ts tests/segments.test.mjs` and `git status --short --untracked-files=all`. Compare the excerpts with the checkout, including local changes. Record existing changes before starting. Line shifts are fine. Stop for a material mismatch.

## Status

- **Priority** P1
- **Effort** M
- **Risk** MED
- **Depends on** [001-test-baseline](001-test-baseline.md)
- **Category** bug · finding #5
- **Planned at** commit `efc2bd2`, 2026-12-17

## Why this matters

Two independent direct links currently occupy VLAN 1. A four-port replay sent a broadcast from one device to all three peers. This invalidates experiments that assume the two drawn networks are isolated.

## Current state

Each VM has one virtio NIC. A direct wire represents an implicit two-port switch. A visible switch is a segment shared by all attached nodes. Untagged frames map to VLAN 1 and guest subinterfaces carry other VLANs. Sandbox ports start down and use per-VLAN overrides. Challenge nodes use the existing default port configuration. The current IP builder uses the VLAN as the third IPv4 octet.

`src/App.tsx:787-789`

```
        const swNum = nextSwitchNumRef.current++;
        const switchId = `sw-${swNum}`;
        const vlanId = swNum === 1 ? 1 : swNum * 10;
```

`src/App.tsx:879-883`

```
        const hasEth0 = existingIfaces.some((i) => i.iface === "eth0");
        const iface = vlanId === 1 && !hasEth0 ? "eth0" : `eth0.${vlanId}`;
        const numMatch = vmId.match(/(\d+)$/);
        const hostOctet = numMatch ? ((Number(numMatch[1]) - 1) % 250) + 1 : 10;
        const ip = `10.0.${vlanId}.${hostOctet}/24`;
```

`src/App.tsx:941-945`

```
        const bothEth0Free =
          !srcExisting.some((i) => i.iface === "eth0") &&
          !dstExisting.some((i) => i.iface === "eth0");
        const vlanId = bothEth0Free ? 1 : nextP2pVlanRef.current++;
        const edgeId = `e-${srcNode.id}-${dstNode.id}-${Date.now()}`;
```

`src/workers/l2-switch.ts:73-78`

```
function extractVlanId(frame: Uint8Array): number {
  if (frame.length >= 18 && frame[12] === 0x81 && frame[13] === 0x00) {
    return ((frame[14] << 8) | frame[15]) & 0x0fff;
  }
  return 1;
}
```

`src/workers/l2-switch.ts:135-143`

```
  const dstKey = macKey(vlanId, frame, 0);
  const learnedPort = !isBroadcastOrMulticast(frame) ? macTable.get(dstKey) : undefined;

  if (learnedPort && learnedPort !== srcPortId) {
    deliverFrame(learnedPort, vlanId, frame);
  } else {
    for (const [portId] of ports) {
      if (portId !== srcPortId) {
        deliverFrame(portId, vlanId, frame);
```

`guest/scripts/init:12-15`

```
ip link set lo up 2>/dev/null || true
if ip link show eth0 >/dev/null 2>&1; then
  ip link set eth0 up 2>/dev/null || true
fi
```

The audited checkout included local changes to `src/App.tsx` and `src/workers/vm-node.ts` plus untracked `src/lib/upload-ready.ts` and `guest/upload.test.mjs`. Preserve that work. A clean checkout at the stamped commit alone lacks the upload probe and test.

## Commands you will need

Run from the repository root with Node 24 and npm. Use `npm ci` in a fresh checkout. `npm run build` runs `cf build` and generates the ignored Cloudflare types needed by `npm run typecheck` (strict TypeScript, no emit). Build first when those declarations are absent. Both must exit 0. No lint script is defined. Use `npm test` for the offline Node suite.

## Scope

**In scope** — edit or create only these paths.

- `src/App.tsx`
- `src/flex/segments.ts`
- `src/flex/types.ts`
- `src/workers/l2-switch.ts`
- `tests/segments.test.mjs`

**Out of scope** — No changes to the challenge address plan, emulator hardware, packet format, loss calculations or reset behavior. Preserve untagged single-network use.

## Git workflow

Use an isolated branch such as `advisor/006-segment-isolation`. Keep each logical change together. Match the short descriptive subjects in the repository history. Leave unrelated work intact. Do not push, deploy or open a PR.

## Steps

### 1. Allocate segments from a shared pool

Introduce a pure allocator deriving reserved IDs from all live switch nodes, including empty ones, and direct edges. Reserve VLAN 1 for the first segment only. Assign the lowest free positive ID through 254 to later segments. Reuse an existing switch’s ID for its members. Reject exhaustion with a visible message before any UI, worker or shell mutation. Keep node and switch display numbering independent. Reject duplicate host addresses in a segment or allocate the next free host from 1 through 250.

**Verify** with `node --test tests/segments.test.mjs` → direct pairs, a switch with two members, reordered creation, reused vacancies and exhaustion pass pure tests.

### 2. Use the allocator for both builders

Replace the two independent VLAN counters and bothEth0Free branch. Keep eth0 for VLAN 1 and eth0.N for every tagged assignment, even when it is the first NIC assignment. Ensure eth0 is up before enabling a subinterface. Compute new assignments before applying effects. Keep existing assignment fields and labels. Reject conflicting allocations within a single pending render. For a removed segment, clear affected forwarding entries before reuse.

**Verify** with `npm run typecheck && node --test tests/segments.test.mjs` → no invalid octet, repeated segment ID or duplicate interface in the fixture matrix.

### 3. Prove isolation in the worker

Use `openSwitch(t)` from `tests/fixtures/switch.mjs` to attach ports with linkUp false. Configure the VLAN memberships from real allocation results via set-impairment. Inject untagged and 802.1Q frames with synthetic MACs. Ensure getImpairment denies nonmember ports and that learned forwarding cannot cross VLANs. Leave challenge default port handling intact.

**Verify** with `npm test` → broadcast, multicast, unknown and learned unicast stay within their intended membership.

## Test plan

Test A–B, C–D and E–switch–F on one switch worker. A broadcast must reach B alone. Add a second link from B and verify tags and host addresses remain distinct. Repeat with switch created first. Include a two-node untagged challenge regression.

Follow the Node built-in test style in `guest/upload.test.mjs:1–4`. Use `import assert from "node:assert/strict"` and `import test from "node:test"` in ES modules. Clean up listeners and timers with `t.after`.

## Done criteria

- [ ] `node --test tests/segments.test.mjs` exits 0. Every forwarding assertion compares the full set of recipients and rejects extra deliveries.
- [ ] `npm test && npm run typecheck && npm run build` exits 0.
- [ ] `git diff --check` exits 0 and `git status --short --untracked-files=all` shows no new changes outside scope except the index row.
- [ ] Record the result in the index or send it to the designated reviewer.

## STOP conditions

Stop if supporting more than 254 concurrent segments is required. The address scheme would need independent subnet allocation. Do not wrap the counter or reuse an occupied ID. Stop if the live implementation differs materially from the excerpts, a required change falls outside scope, or a verification still fails after one targeted retry. Report the command and observed failure without private data.

## Maintenance notes

Treat the 254 limit as a consequence of this address scheme. Future topology import and replay need stable edge identity even when VLANs are recycled.
