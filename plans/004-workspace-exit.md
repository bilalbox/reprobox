# Plan 004 — Confirm destructive workspace changes

> Read the entire plan before editing. Run each check in order. Stop and report if a STOP condition applies. Update only your row in `plans/README.md` unless the reviewer maintains it.

**Drift check** — run `git diff --stat efc2bd2..HEAD -- src/App.tsx src/lib/workspace-exit.ts tests/workspace-exit.test.mjs` and `git status --short --untracked-files=all`. Compare the excerpts with the checkout, including local changes. Record existing changes before starting. Line shifts are fine. Stop for a material mismatch.

## Status

- **Priority** P1
- **Effort** S
- **Risk** LOW
- **Depends on** none
- **Category** bug · finding #3
- **Planned at** commit `efc2bd2`, 2026-12-17

## Why this matters

Moving from Sandbox to Challenges destroys running guests, uploads, layout and packets. Ordinary tab navigation currently gives no indication that the action is destructive.

## Current state

Both top-bar buttons call handleSwitchMode. The early return for the current tab is correct. Teardown performs irreversible work in worker refs before React updates the interface. ADR 0002 intentionally makes guest uploads volatile on reset.

`src/App.tsx:395-401`

```
  const teardownAllNodes = useCallback(() => {
    challengeRunIdRef.current++;
    for (const pending of challengeUploadResolversRef.current.values()) {
      pending.reject(new Error("Lab reset"));
    }
    challengeUploadResolversRef.current.clear();
    nodeReadyResolversRef.current.clear();
```

`src/App.tsx:414-419`

```
    setUploadByNode({});
    setNodes([]);
    setFlexLayoutNodes([]);
    setFlexEdges([]);
    setFlexInterfaces({});
    setActiveNodeId(null);
```

`src/App.tsx:563-571`

```
  const handleSwitchMode = useCallback(
    (nextMode: "challenges" | "sandbox") => {
      if (nextMode === mode) return;
      teardownAllNodes();
      setActiveChallengeId(null);
      setChallengeProvisionState("idle");
      setChallengeProvisionDetail("");
      setMode(nextMode);
    },
```

`src/App.tsx:1112-1119`

```
          <div className="mode-toggle" role="tablist" aria-label="Workspace mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "challenges"}
              className={`mode-btn ${mode === "challenges" ? "active" : ""}`}
              onClick={() => handleSwitchMode("challenges")}
            >
```

The audited checkout included local changes to `src/App.tsx` and `src/workers/vm-node.ts` plus untracked `src/lib/upload-ready.ts` and `guest/upload.test.mjs`. Preserve that work. A clean checkout at the stamped commit alone lacks the upload probe and test.

## Commands you will need

Run from the repository root with Node 24 and npm. Use `npm ci` in a fresh checkout. `npm run build` runs `cf build` and generates the ignored Cloudflare types needed by `npm run typecheck` (strict TypeScript, no emit). Build first when those declarations are absent. Both must exit 0. No lint script is defined.

## Scope

**In scope** — edit or create only these paths.

- `src/App.tsx`
- `src/lib/workspace-exit.ts`
- `tests/workspace-exit.test.mjs`

**Out of scope** — Do not implement persistence, suspend VMs, add dependencies or change explicit Reset Snapshot, Reset Level or challenge completion behavior.

## Git workflow

Use an isolated branch such as `advisor/004-workspace-exit`. Keep each logical change together. Match the short descriptive subjects in the repository history. Leave unrelated work intact. Do not push, deploy or open a PR.

## Steps

### 1. Define the exit decision

In an erasable TypeScript helper export a function accepting current and target mode, a live-work summary, and injected confirmation function. Same tab returns false without prompting. Empty workspace returns true. For an active challenge, any layout node including a switch, a VM including booting, pending upload, capture frames or keys, ask once. Name the destination and explicitly mention discarded nodes, guest files and captures.

**Verify** with `node --test tests/workspace-exit.test.mjs` → tests with injected confirm callbacks pass for empty, cancel and accept.

### 2. Guard the destructive call

Invoke the helper synchronously inside handleSwitchMode before teardown or any state change. Pass a bound window.confirm callback and compute live work from current refs and state. Include the values used in useCallback dependencies. Keep the teardown in the event handler, outside React state updaters. Preserve the active challenge and all refs when canceled.

**Verify** with `npm run typecheck && node --test tests/workspace-exit.test.mjs` → exit 0, including the no-op and one-prompt tests.

## Test plan

Exercise both directions, same mode, empty Sandbox, scenario picker, switch only, active challenge before boot, remaining capture after last VM deletion, and canceled transition followed by acceptance. Count confirmations and accepted transitions. Smoke-check in `npm run dev` that cancel keeps an existing terminal usable.

Follow the Node built-in test style in `guest/upload.test.mjs:1–4`. Use `import assert from "node:assert/strict"` and `import test from "node:test"` in ES modules. Clean up listeners and timers with `t.after`.

## Done criteria

- [ ] `node --test tests/workspace-exit.test.mjs` exits 0. Cancellation and same-mode cases record zero accepted transitions. Confirmation accepts exactly one.
- [ ] `npm run typecheck && npm run build` exits 0.
- [ ] `git diff --check` exits 0 and `git status --short --untracked-files=all` shows no new changes outside scope except the index row.
- [ ] Record the result in the index or send it to the designated reviewer.

## STOP conditions

If additional implicit navigation can bypass this handler, report the path. Do not add global unload interception or apply prompts to deliberate level resets. Stop if the live implementation differs materially from the excerpts, a required change falls outside scope, or a verification still fails after one targeted retry. Report the command and observed failure without private data.

## Maintenance notes

Keep the live-work summary aligned with new persistent or temporary workspace state. Revisit confirmation text if topology saving changes what is discarded.
