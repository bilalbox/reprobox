# Plan 003 — Keep TLS session secrets inside the current capture

> Read the entire plan before editing. Run each check in order. Stop and report if a STOP condition applies. Update only your row in `plans/README.md` unless the reviewer maintains it.

**Drift check** — run `git diff --stat efc2bd2..HEAD -- src/workers/l2-switch.ts src/App.tsx tests/capture-lifetime.test.mjs` and `git status --short --untracked-files=all`. Compare the excerpts with the checkout, including local changes. Record existing changes before starting. Line shifts are fine. Stop for a material mismatch.

## Status

- **Priority** P1
- **Effort** S
- **Risk** LOW
- **Depends on** none
- **Category** security · finding #2
- **Planned at** commit `efc2bd2`, 2026-12-17

## Why this matters

The switch survives workspace changes. In a synthetic run, a clear followed by export retained a key and emitted a decryption secrets block. Sharing that capture can disclose material from an earlier lab.

## Current state

The switch stores session lines in a Set. Clear removes frames and pending summaries but leaves the Set intact. Both workspaces and full teardown use the same clear message. Preserve export of keys collected during the current capture. Define Clear as starting a fresh capture, including its secrets.

`src/workers/l2-switch.ts:190-203`

```
  } else if (msg.type === "add-keylog") {
    for (const line of msg.lines) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) {
        keylogSet.add(trimmed);
      }
    }
  } else if (msg.type === "clear-capture") {
    captureBuffer.length = 0;
    pendingSummaries.length = 0;
    nextPacketId = 1;
    postMessage({ type: "capture-cleared" } satisfies SwitchEvent);
  } else if (msg.type === "export-pcapng") {
    const buffer = encodePcapng(captureBuffer, Array.from(keylogSet));
```

`src/App.tsx:157-159`

```
        setKeylogCount(msg.keylogCount);
      } else if (msg.type === "capture-cleared") {
        setPackets([]);
```

`src/App.tsx:422-423`

```
    setPackets([]);
    switchWorkerRef.current?.postMessage({ type: "clear-capture" });
```

`src/lib/pcapng.ts:61-66`

```
  // 3. Decryption Secrets Block (DSB) if TLS keys are present
  if (dsbLen > 0) {
    view.setUint32(offset, DSB_TYPE, true);
    view.setUint32(offset + 4, dsbLen, true);
    view.setUint32(offset + 8, SECRETS_TYPE_TLS, true);
    view.setUint32(offset + 12, keylogBytes.byteLength, true);
```

The audited checkout included local changes to `src/App.tsx` and `src/workers/vm-node.ts` plus untracked `src/lib/upload-ready.ts` and `guest/upload.test.mjs`. Preserve that work. A clean checkout at the stamped commit alone lacks the upload probe and test.

## Commands you will need

Run from the repository root with Node 24 and npm. Use `npm ci` in a fresh checkout. `npm run build` runs `cf build` and generates the ignored Cloudflare types needed by `npm run typecheck` (strict TypeScript, no emit). Build first when those declarations are absent. Both must exit 0. No lint script is defined.

## Scope

**In scope** — edit or create only these paths.

- `src/workers/l2-switch.ts`
- `src/App.tsx`
- `tests/capture-lifetime.test.mjs`

**Out of scope** — No changes to PCAPNG encoding, guest TLS agent, disk storage or terminal output. Do not collect real TLS keys in tests.

## Git workflow

Use an isolated branch such as `advisor/003-capture-lifetime`. Keep each logical change together. Match the short descriptive subjects in the repository history. Leave unrelated work intact. Do not push, deploy or open a PR.

## Steps

### 1. Pin down the capture boundary

Create a test using synthetic markers. Use `tests/fixtures/switch.mjs` if present, otherwise set self and postMessage on globalThis, intercept the interval during dynamic worker import, send public messages, then restore globals in cleanup. Parse PCAPNG by walking little-endian block lengths. Before clear, a duplicate marker must yield one key. After clear, export must have zero keys and no block of type 0x0a.

**Verify** with `node --test tests/capture-lifetime.test.mjs` → fails specifically on the stale key count or secrets block.

### 2. Clear all capture state

Call `keylogSet.clear()` alongside the buffers and reset the displayed counter on capture-cleared and teardown. In the VM message handler ignore messages whose worker is no longer the registered instance for that ID. Preserve key collection from current workers and the existing export transfer list.

**Verify** with `node --test tests/capture-lifetime.test.mjs` → empty export and new-session export omit the old marker.

### 3. Check both entry points

Trace Clear from both inspectors and the teardown used by challenge restart and mode change. Ensure none bypass the switch reset. Test queued summaries before clear and new frames after clear, then export a second synthetic key. Only the new key may appear.

**Verify** with `npm run typecheck && node --test tests/capture-lifetime.test.mjs` → no diagnostics and all capture tests pass.

## Test plan

Cover clear twice, empty capture, key-only capture, new packet after clear, duplicate lines, and new lab with reused node ID. Use a synthetic string that cannot represent a real credential. Verify keylogCount and the binary block independently.

Follow the Node built-in test style in `guest/upload.test.mjs:1–4`. Use `import assert from "node:assert/strict"` and `import test from "node:test"` in ES modules. Clean up listeners and timers with `t.after`.

## Done criteria

- [ ] `node --test tests/capture-lifetime.test.mjs` exits 0. Post-clear exports contain no prior synthetic marker or stale count.
- [ ] `npm run typecheck && npm run build` exits 0.
- [ ] `git diff --check` exits 0 and `git status --short --untracked-files=all` shows no new changes outside scope except the index row.
- [ ] Record the result in the index or send it to the designated reviewer.

## STOP conditions

If another consumer uses Clear to retain keys for an active stream, report that behavior before changing the contract. Full lab teardown must always discard the old keys. Stop if the live implementation differs materially from the excerpts, a required change falls outside scope, or a verification still fails after one targeted retry. Report the command and observed failure without private data.

## Maintenance notes

A connection spanning Clear may need a new handshake to provide keys for the next capture. Preserve this boundary when adding capture history or new export formats.
