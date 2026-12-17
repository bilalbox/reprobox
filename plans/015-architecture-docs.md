# Plan 015 — Document the current workspaces and guest architecture

> Read the entire plan before editing. Run each check in order. Stop and report if a STOP condition applies. Update only your row in `plans/README.md` unless the reviewer maintains it.

**Drift check** — run `git diff --stat efc2bd2..HEAD -- docs/adr/0001-flex-canvas-only.md docs/adr/0003-workspaces.md local-only-alternative.md README.md` and `git status --short --untracked-files=all`. Compare the excerpts with the checkout, including local changes. Record existing changes before starting. Line shifts are fine. Stop for a material mismatch.

## Status

- **Priority** P3
- **Effort** S
- **Risk** LOW
- **Depends on** none
- **Category** docs · finding #15
- **Planned at** commit `efc2bd2`, 2026-12-17

## Why this matters

The original design describes a 32-bit Alpine guest and a single workspace. The current app defaults to Challenges and also offers Sandbox, backed by Debian x86-64 and JDK 21. Following the old document can lead contributors to target the wrong image or remove features they think are obsolete.

## Current state

The original Flex-only ADR removed Guided Labs. The later Challenges implementation has a different interaction model. The Flex surface remains the Sandbox. ADR 0002 still governs volatile upload behavior. Match the short decision and consequences format in docs/adr. The repository currently has no root README.

`docs/adr/0001-flex-canvas-only.md:1`

```
# Flex Canvas is the only workspace
```

`local-only-alternative.md:6-7`

```
- **Emulator:** `v86` (32-bit x86, single-core, unmodified Linux kernel over `virtio-net`).
  - *Scope:* No Kubernetes (`kind`/`k3s`). Focus strictly on Linux kernel networking, TLS, and 32-bit JDK 17/21.
```

`local-only-alternative.md:173`

```
Flex Canvas is the sole workspace (see `docs/adr/0001-flex-canvas-only.md`). Guided Labs / canned scenario runbooks were removed.
```

`src/App.tsx:95-96`

```
  const [mode, setMode] = useState<"challenges" | "sandbox">("challenges");
  const [activeChallengeId, setActiveChallengeId] = useState<string | null>(null);
```

`guest/kernel.config:1-3`

```
# Architecture & Boot (64-bit x86_64 for v64)
CONFIG_64BIT=y
CONFIG_X86_64=y
```

`guest/Dockerfile.rootfs:1`

```
FROM debian:stable-slim AS rootfs-builder
```

`guest/Dockerfile.rootfs:19`

```
    openjdk-21-jdk-headless \
```

The audited checkout included local changes to `src/App.tsx` and `src/workers/vm-node.ts` plus untracked `src/lib/upload-ready.ts` and `guest/upload.test.mjs`. Preserve that work. A clean checkout at the stamped commit alone lacks the upload probe and test.

## Commands you will need

Run from the repository root with Node 24 and npm. Use `npm ci` in a fresh checkout. `npm run build` runs `cf build` and generates the ignored Cloudflare types needed by `npm run typecheck` (strict TypeScript, no emit). Build first when those declarations are absent. Both must exit 0. No lint script is defined.

## Scope

**In scope** — edit or create only these paths.

- `docs/adr/0001-flex-canvas-only.md`
- `docs/adr/0003-workspaces.md`
- `local-only-alternative.md`
- `README.md`

**Out of scope** — Keep the historical rationale intact. No runtime changes, dependency changes, global renaming, claims of new product policy, deployment, Fly.io changes or promises that unverified features work.

## Git workflow

Use an isolated branch such as `advisor/015-architecture-docs`. Keep each logical change together. Match the short descriptive subjects in the repository history. Leave unrelated work intact. Do not push, deploy or open a PR.

## Steps

### 1. Clarify the historical record

Add a status and relative link to ADR 0001 saying its sole-workspace clause was superseded. Add `docs/adr/0003-workspaces.md` describing observed behavior at efc2bd2, with Context, Decision and Consequences. Explain Challenges versus freeform Sandbox, shared guest workers, scenario assets, and volatile reset semantics. Keep unrelated prior decisions in force.

**Verify** with `rg -n '0003-workspaces|Challenges|Sandbox' docs/adr/0001-flex-canvas-only.md docs/adr/0003-workspaces.md` → the old ADR links forward and the new record names both surfaces.

### 2. Separate design history from onboarding

Label the original proposal historical at the top and link to the README and new decision. Preserve its old examples explicitly as historical. Write a concise README covering Node 24 as the tested version, npm ci, npm run build to generate Cloudflare types, npm run typecheck, npm run dev, guest prerequisites, ignored artifacts, and links to both ADRs and scenarios/README.md. Document the actual x86-64 Debian JDK 21 stack and R2 binding VM_IMAGES. Check live package scripts before listing any test commands. Explain which actions discard guest state. Separate the Fly.io spike from the browser path.

**Verify** with `node --input-type=module -e 'import {readFileSync as read,existsSync as exists} from "node:fs";import assert from "node:assert/strict";const t=read("README.md","utf8");for(const s of ["Challenges","Sandbox","x86-64","Debian","JDK 21","VM_IMAGES","npm run typecheck","npm run build","npm run dev"])assert(t.includes(s),s);for(const p of ["docs/adr/0003-workspaces.md","docs/adr/0002-uart3-file-upload.md","scenarios/README.md"])assert(exists(p)&&t.includes(p),p)'` → all required terms appear and linked local documents exist.

## Test plan

Run the content assertion below and verify all relative links. Compare guest architecture against kernel.config and the jlink image. Confirm each command is present in the live package manifest before documenting it.

This is a documentation-only change. Match the concise decision and consequences style in `docs/adr/0002-uart3-file-upload.md`. No permanent test fixture is necessary.

## Done criteria

- [ ] `node --input-type=module -e 'import {readFileSync as read,existsSync as exists} from "node:fs";import assert from "node:assert/strict";const t=read("README.md","utf8");for(const s of ["Challenges","Sandbox","x86-64","Debian","JDK 21","VM_IMAGES","npm run typecheck","npm run build","npm run dev"])assert(t.includes(s),s);for(const p of ["docs/adr/0003-workspaces.md","docs/adr/0002-uart3-file-upload.md","scenarios/README.md"])assert(exists(p)&&t.includes(p),p)'` exits 0. The README links to the current workspace decision, upload decision and scenario guide.
- [ ] `npm run typecheck && npm run build` exits 0.
- [ ] `git diff --check` exits 0 and `git status --short --untracked-files=all` shows no new changes outside scope except the index row.
- [ ] Record the result in the index or send it to the designated reviewer.

## STOP conditions

If a newer product decision or root README already exists, reconcile it instead of overwriting it. Do not attribute a new strategic decision to the maintainer without evidence. Stop if the live implementation differs materially from the excerpts, a required change falls outside scope, or a verification still fails after one targeted retry. Report the command and observed failure without private data.

## Maintenance notes

Keep the README authoritative for supported behavior. Update or supersede ADRs when workspace boundaries change. Distinguish measured performance from historical targets.
