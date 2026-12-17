# Plan 008 — Apply each link impairment once per traversal

> Read the entire plan before editing. Run each check in order. Stop and report if a STOP condition applies. Update only your row in `plans/README.md` unless the reviewer maintains it.

**Drift check** — run `git diff --stat efc2bd2..HEAD -- src/App.tsx src/workers/l2-switch.ts src/lib/link-policy.ts tests/impairment.test.mjs` and `git status --short --untracked-files=all`. Compare the excerpts with the checkout, including local changes. Record existing changes before starting. Line shifts are fine. Stop for a material mismatch.

## Status

- **Priority** P1
- **Effort** M
- **Risk** MED
- **Depends on** [007-link-lifetime](007-link-lifetime.md)
- **Category** bug · finding #8
- **Planned at** commit `efc2bd2`, 2026-12-17

## Why this matters

A direct link configured at 50% loss currently draws twice per packet, yielding 75% expected loss. A tagged 1500-byte payload is rejected at a clamp of 1500. The simulator must reflect the controls to make path-MTU and retry experiments meaningful.

## Current state

One direct edge uses two ports. Each VM-to-switch edge has one port. Both source ingress and destination egress currently apply loss, but latency is only applied on egress. Preserve independent checks for two different switched edges. Packet dissection already accounts for the extra four VLAN bytes.

`src/App.tsx:965-969`

```
            vlanId,
            portIds: [srcNode.id, dstNode.id],
            ifaceLabel: `${srcAssign.iface} ↔ ${dstAssign.iface}`,
            impairment: { ...DEFAULT_IMPAIRMENT },
            tapped: false,
```

`src/App.tsx:984-991`

```
          const nextImp = { ...edge.data.impairment, ...patch };
          for (const portId of edge.data.portIds) {
            switchWorkerRef.current?.postMessage({
              type: "set-impairment",
              portId,
              vlanId: edge.data.vlanId,
              config: nextImp,
            });
```

`src/workers/l2-switch.ts:95-101`

```
  const cfg = getImpairment(targetPortId, vlanId);
  if (!cfg.linkUp) return;
  if (cfg.dropPct > 0 && Math.random() * 100 < cfg.dropPct) return;
  if (cfg.mtuClamp > 0 && frame.byteLength - 14 > cfg.mtuClamp) return;

  const delay =
    cfg.latencyMs + (cfg.jitterMs > 0 ? Math.random() * cfg.jitterMs : 0);
```

`src/workers/l2-switch.ts:117-121`

```
  const vlanId = extractVlanId(frame);
  const srcCfg = getImpairment(srcPortId, vlanId);
  if (!srcCfg.linkUp) return;
  if (srcCfg.dropPct > 0 && Math.random() * 100 < srcCfg.dropPct) return;
  if (srcCfg.mtuClamp > 0 && frame.byteLength - 14 > srcCfg.mtuClamp) return;
```

`src/lib/packet-dissector.ts:178-185`

```
  let l3Offset = 14;
  let etherType = view.getUint16(12);

  if (etherType === 0x8100 && frame.length >= 18) {
    base.vlanId = view.getUint16(14) & 0x0fff;
    etherType = view.getUint16(16);
    l3Offset = 18;
  }
```

The audited checkout included local changes to `src/App.tsx` and `src/workers/vm-node.ts` plus untracked `src/lib/upload-ready.ts` and `guest/upload.test.mjs`. Preserve that work. A clean checkout at the stamped commit alone lacks the upload probe and test.

## Commands you will need

Run from the repository root with Node 24 and npm. Use `npm ci` in a fresh checkout. `npm run build` runs `cf build` and generates the ignored Cloudflare types needed by `npm run typecheck` (strict TypeScript, no emit). Build first when those declarations are absent. Both must exit 0. No lint script is defined. Use `npm test` for the offline Node suite.

## Scope

**In scope** — edit or create only these paths.

- `src/App.tsx`
- `src/workers/l2-switch.ts`
- `src/lib/link-policy.ts`
- `tests/impairment.test.mjs`

**Out of scope** — No new controls, topology allocator changes, timeline scheduling, PCAPNG format changes or changes to the PMTUD mission or flags.

## Git workflow

Use an isolated branch such as `advisor/008-impairment`. Keep each logical change together. Match the short descriptive subjects in the repository history. Leave unrelated work intact. Do not push, deploy or open a PR.

## Steps

### 1. Specify one traversal

Add a pure policy helper taking a config, payload size and injected random function. For each traversed edge, apply link state, MTU, loss and delay once. Tagged Ethernet payload length subtracts 18 bytes, ordinary Ethernet subtracts 14. Reject truncated tags. Preserve zero clamp and the existing positive jitter distribution. Test exact sizes and count calls using deterministic random sequences.

**Verify** with `node --test tests/impairment.test.mjs` → 1500 passes for both frame types, 1501 fails, and 0% loss makes no loss draw.

### 2. Identify shared edges in worker messages

Pass the existing edge ID with each Sandbox membership and update. A direct link uses the same ID at both ends. Distinct switch attachments have different IDs. Default challenge ports without an edge ID remain independent. Discard identity on removal. Keep per-port reachability checks and do not conflate two missing IDs. Compute source effects once, reuse them across flood recipients, add destination effects only for a distinct edge. Keep both ends reachable before delivery.

**Verify** with `npm run typecheck && node --test tests/impairment.test.mjs` → one direct traversal consumes one loss draw in either direction, two switched edges can each drop.

### 3. Protect diagnostic semantics

Keep the capture point after successful source admission, before destination loss. Combine delay only for distinct edges. Carry forward the membership invalidation guard for delayed sends. Use `openSwitch(t)` and controlled timers to check that a 20 ms direct link delivers at 20 ms while 20 and 30 ms switched links deliver at 50 ms.

**Verify** with `npm test` → fixed-clock assertions and the PMTUD clamp boundary all pass.

## Test plan

Exercise a direct 50% drop with alternating 0.25 and 0.75 draws across four packets. Exactly two arrive. Cover reverse direction, 100% loss, jitter disabled, source down, destination down, multicast with two targets, VLAN-tagged frames, and IP payloads of 1200 and 1201 bytes.

Follow the Node built-in test style in `guest/upload.test.mjs:1–4`. Use `import assert from "node:assert/strict"` and `import test from "node:test"` in ES modules. Clean up listeners and timers with `t.after`.

## Done criteria

- [ ] `node --test tests/impairment.test.mjs` exits 0. Tests assert draw counts, recipient identities, delay and exact MTU boundaries without statistical tolerances.
- [ ] `npm test && npm run typecheck && npm run build` exits 0.
- [ ] `git diff --check` exits 0 and `git status --short --untracked-files=all` shows no new changes outside scope except the index row.
- [ ] Record the result in the index or send it to the designated reviewer.

## STOP conditions

If the worker cannot identify the two ends of one direct edge unambiguously, stop before deduplicating. Equal numerical settings alone are insufficient evidence of a shared edge. Stop if the live implementation differs materially from the excerpts, a required change falls outside scope, or a verification still fails after one targeted retry. Report the command and observed failure without private data.

## Maintenance notes

Every future impairment should define which physical traversal owns it. Preserve the capture point when exposing timeline markers and bidirectional taps.
