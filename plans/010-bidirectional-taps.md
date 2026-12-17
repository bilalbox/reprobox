# Plan 010 — Show both directions of a tapped link

> Read the entire plan before editing. Run each check in order. Stop and report if a STOP condition applies. Update only your row in `plans/README.md` unless the reviewer maintains it.

**Drift check** — run `git diff --stat efc2bd2..HEAD -- src/workers/l2-switch.ts src/lib/packet-dissector.ts src/lib/tap.ts src/App.tsx src/components/PacketInspector.tsx tests/tap.test.mjs` and `git status --short --untracked-files=all`. Compare the excerpts with the checkout, including local changes. Record existing changes before starting. Line shifts are fine. Stop for a material mismatch.

## Status

- **Priority** P2
- **Effort** M
- **Risk** MED
- **Depends on** [008-impairment](008-impairment.md)
- **Category** bug · finding #13
- **Planned at** commit `efc2bd2`, 2026-12-17

## Why this matters

A tap on a VM-to-switch wire shows requests from the VM and hides replies to it. A successful exchange can look like an outage. Testing only the packet’s source port cannot establish whether a frame traversed the selected link.

## Current state

The inspector uses a view filter and each summary represents one recorded source frame. A visible switch edge has a single VM port. The learning switch decides recipients, including floods. The worker should supply actual edge identities after admission decisions. The existing global capture stays available when the filter is removed.

`src/components/PacketInspector.tsx:34-41`

```
  const firstTs = packets.length > 0 ? packets[0].tsUs : 0;
  const tapFiltered = tapFilter
    ? packets.filter(
        (p) =>
          p.vlanId === tapFilter.vlanId &&
          (tapFilter.portIds.length === 0 || tapFilter.portIds.includes(p.srcPortId)),
      )
    : packets;
```

`src/App.tsx:928-934`

```
          data: {
            vlanId,
            portIds: [vmNode.id],
            ifaceLabel: assignment.iface,
            impairment: { ...DEFAULT_IMPAIRMENT },
            tapped: false,
          },
```

`src/App.tsx:1076-1084`

```
  const activeTapFilter: TapFilter | null = useMemo(() => {
    const tappedEdge = flexEdges.find((e) => e.data?.tapped);
    if (!tappedEdge?.data) return null;
    return {
      label: `${tappedEdge.source} ↔ ${tappedEdge.target} (VLAN ${tappedEdge.data.vlanId})`,
      vlanId: tappedEdge.data.vlanId,
      portIds: tappedEdge.data.portIds,
    };
  }, [flexEdges]);
```

`src/lib/packet-dissector.ts:9-14`

```
export interface PacketSummary {
  id: number;
  tsUs: number;
  srcPortId: string;
  vlanId: number;
  srcMac: string;
```

The audited checkout included local changes to `src/App.tsx` and `src/workers/vm-node.ts` plus untracked `src/lib/upload-ready.ts` and `guest/upload.test.mjs`. Preserve that work. A clean checkout at the stamped commit alone lacks the upload probe and test.

## Commands you will need

Run from the repository root with Node 24 and npm. Use `npm ci` in a fresh checkout. `npm run build` runs `cf build` and generates the ignored Cloudflare types needed by `npm run typecheck` (strict TypeScript, no emit). Build first when those declarations are absent. Both must exit 0. No lint script is defined. Use `npm test` for the offline Node suite.

## Scope

**In scope** — edit or create only these paths.

- `src/workers/l2-switch.ts`
- `src/lib/packet-dissector.ts`
- `src/lib/tap.ts`
- `src/App.tsx`
- `src/components/PacketInspector.tsx`
- `tests/tap.test.mjs`

**Out of scope** — Do not change PCAPNG bytes, export filtering, throughput, capture timestamps, packet IDs or physical delivery decisions. Do not infer recipients from current topology in React.

## Git workflow

Use an isolated branch such as `advisor/010-bidirectional-taps`. Keep each logical change together. Match the short descriptive subjects in the repository history. Leave unrelated work intact. Do not push, deploy or open a PR.

## Steps

### 1. Define view semantics

Add a compact array of traversed edge IDs to PacketSummary or a typed extension for switch records. Initialize it empty at dissection and fill it in the worker. Pass tapped edge ID and VLAN through activeTapFilter. Implement a pure predicate in `src/lib/tap.ts`. No selected edge accepts all packets. A selected edge requires matching membership and VLAN. Deduplicate a direct edge seen at both ends.

**Verify** with `node --test tests/tap.test.mjs` → predicate tests pass for incoming, outgoing, unrelated VLAN, absent tap and repeated IDs.

### 2. Annotate delivery decisions

Use the per-membership edge ID in the switch. Include the admitted source and each destination accepted for immediate or delayed delivery. Have delivery report admission synchronously. Do not draw loss twice or create extra packets. A frame dropped on egress remains visible at the source only. Capture the IDs at admission so later reconnections cannot relabel history.

**Verify** with `npm run typecheck && node --test tests/tap.test.mjs` → mocked A–switch–B request and reply each match the A tap once.

### 3. Wire the inspector

Replace the port-only predicate with the shared filter before the existing text filter. Keep global export and Clear unchanged. Verify learned B–C unicast is excluded from A, broadcast is visible once, and a new edge reusing a VLAN does not inherit history.

**Verify** with `npm test` → all fixture and predicate checks pass with one summary per original frame.

## Test plan

Use `openSwitch(t)` from `tests/fixtures/switch.mjs`. Attach three VM ports, learn their MACs, send both directions, then inject flooding, loss, a down port and delayed admission. Flush the actual packet event and pass it through the exact UI predicate. Cover direct and switched topologies.

Follow the Node built-in test style in `guest/upload.test.mjs:1–4`. Use `import assert from "node:assert/strict"` and `import test from "node:test"` in ES modules. Clean up listeners and timers with `t.after`.

## Done criteria

- [ ] `node --test tests/tap.test.mjs` exits 0. A tap observes both directions, never unrelated learned traffic, and there is no duplicated packet ID.
- [ ] `npm test && npm run typecheck && npm run build` exits 0.
- [ ] `git diff --check` exits 0 and `git status --short --untracked-files=all` shows no new changes outside scope except the index row.
- [ ] Record the result in the index or send it to the designated reviewer.

## STOP conditions

If the switch lacks stable edge IDs, stop and establish that prerequisite. Avoid falling back to broad VLAN matching because it will include unrelated traffic. Stop if the live implementation differs materially from the excerpts, a required change falls outside scope, or a verification still fails after one targeted retry. Report the command and observed failure without private data.

## Maintenance notes

Document that an admitted delayed frame can still be canceled by teardown. If a future view needs final delivery status, add a distinct event instead of mutating a previously emitted summary.
