# Plan 002 — Restore the Sandbox JVM server and verify agent startup

> Read the entire plan before editing. Run each check in order. Stop and report if a STOP condition applies. Update only your row in `plans/README.md` unless the reviewer maintains it.

**Drift check** — run `git diff --stat efc2bd2..HEAD -- guest/Dockerfile.rootfs guest/jvm.test.mjs` and `git status --short --untracked-files=all`. Compare the excerpts with the checkout, including local changes. Record existing changes before starting. Line shifts are fine. Stop for a material mismatch.

## Status

- **Priority** P1
- **Effort** S
- **Risk** LOW
- **Depends on** none
- **Category** bug · finding #1
- **Planned at** commit `efc2bd2`, 2026-12-17

## Why this matters

The Sandbox JVM node exits before serving any requests. A local restored VM reported a missing libinstrument.so and java.instrument when executing the template wrapper. The separate billing challenge uses a different launch path.

## Current state

The jlink image contains diagnostic modules but omits the module needed by the javaagent flag. The wrapper starts LabServer on HTTP 8080 and TLS 8443. Its existing health route and certificate SAN make loopback smoke tests possible. Keep the guest x86-64, JDK 21, AppCDS and TLS logging agent.

`src/flex/types.ts:27-31`

```
    label: "JVM 21 App Node",
    shortLabel: "JVM 21",
    kind: "vm",
    description: "Starts LabServer (:8080 HTTP / :8443 TLS) with jSSLKeyLog",
    initCommands: ["/opt/lab/start-server.sh >/tmp/lab.log 2>&1 &"],
```

`guest/Dockerfile.rootfs:29-35`

```
RUN jlink \
    --strip-debug \
    --compress=zip-6 \
    --no-header-files \
    --no-man-pages \
    --add-modules java.base,java.net.http,jdk.httpserver,jdk.crypto.ec,jdk.jcmd,jdk.jfr,jdk.attach \
    --output /opt/jdk-slim
```

`guest/Dockerfile.rootfs:69`

```
RUN printf '#!/bin/sh\nexec /opt/jdk-slim/bin/java -XX:SharedArchiveFile=/opt/lab/lab.jsa -XX:TieredStopAtLevel=1 -XX:+UseSerialGC -Xms64m -Xmx256m -javaagent:/opt/lab/jSSLKeyLog.jar=/run/sslkeylog.log -cp /opt/lab/classes LabServer "$@"\n' > /opt/lab/start-server.sh \
```

`guest/lab-server/LabServer.java:88-89`

```
    private static void registerRoutes(HttpServer server, String tlsMode) {
        server.createContext("/health", ex -> respond(ex, 200, "ok tlsMode=" + tlsMode + "\n"));
```

`guest/scripts/gen-certs.sh:18`

```
subjectAltName=DNS:lab.local,DNS:localhost,IP:127.0.0.1,IP:10.0.0.2
```

The audited checkout included local changes to `src/App.tsx` and `src/workers/vm-node.ts` plus untracked `src/lib/upload-ready.ts` and `guest/upload.test.mjs`. Preserve that work. A clean checkout at the stamped commit alone lacks the upload probe and test.

## Commands you will need

Run from the repository root with Node 24 and npm. Use `npm ci` in a fresh checkout. `npm run build` runs `cf build` and generates the ignored Cloudflare types needed by `npm run typecheck` (strict TypeScript, no emit). Build first when those declarations are absent. Both must exit 0. No lint script is defined. Guest tests need `guest/out/base.state` and the matching `guest/out/rootfs.img`. Use a disposable checkout for image generation. The rebuild step below replaces ignored outputs. Use Docker on Linux amd64 with local zstd or the builder’s Docker fallback.

## Scope

**In scope** — edit or create only these paths.

- `guest/Dockerfile.rootfs`
- `guest/jvm.test.mjs`

**Out of scope** — No change to Java faults, billing fixtures, guest trust policy, VM model, vendored binaries, release bucket or production deployment.

## Git workflow

Use an isolated branch such as `advisor/002-jvm-startup`. Keep each logical change together. Match the short descriptive subjects in the repository history. Leave unrelated work intact. Do not push, deploy or open a PR.

## Steps

### 1. Reproduce the template failure

Add `guest/jvm.test.mjs` based on the in-memory restore and cleanup in `guest/upload.test.mjs:17–40`. Use the exact Sandbox wrapper invocation in a shell. Check the runtime module list and poll both health endpoints for up to 90 seconds. For TLS use localhost, the guest CA at `/opt/lab/certs/ca.crt` and normal chain verification. Prevent command echo from satisfying markers. Check key logging by file growth or nonempty line count only. Never log key material.

**Verify** with `node --test guest/jvm.test.mjs` → existing affected image fails specifically at java.instrument or agent startup.

### 2. Include and validate instrumentation

Add `java.instrument` to the jlink module list and assert the generated runtime lists that module during the Docker build. Keep jdk.jcmd and jdk.jfr. Check the agent can initialize with the slim VM. If a further module is required, add only a dependency identified by the startup diagnostic. Regenerate a matching disk and state together in an isolated checkout.

**Verify** with `docker build -f guest/Dockerfile.kernel --output type=local,dest=guest/out guest && docker build -f guest/Dockerfile.rootfs --output type=local,dest=guest/out guest && node guest/build-snapshots.mjs` → both images and compressed artifacts are generated and the module check passes.

### 3. Check the rebuilt image

Run the new test with the upload test serially. Have the test require two HTTP 200 health responses with the LabServer body, the JVM still running and key log growth after the TLS handshake. Destroy the VM on failures. Report image sizes and the local manifest location for release.

**Verify** with `node --test --test-concurrency=1 guest/jvm.test.mjs guest/upload.test.mjs` → both tests pass on the rebuilt image.

## Test plan

The new test covers module presence, actual agent initialization, HTTP, verified TLS and key logging. Use a distinct failure description for each. Check that a shell prompt or an HTTP error response cannot pass.

Follow the Node built-in test style in `guest/upload.test.mjs:1–4`. Use `import assert from "node:assert/strict"` and `import test from "node:test"` in ES modules. Clean up listeners and timers with `t.after`.

## Done criteria

- [ ] `node --test --test-concurrency=1 guest/jvm.test.mjs guest/upload.test.mjs` exits 0. A restored Sandbox JVM serves both protocols and the upload test still passes.
- [ ] `node --test --test-concurrency=1 guest/jvm.test.mjs && npm run typecheck && npm run build` exits 0.
- [ ] `git diff --check` exits 0 and `git status --short --untracked-files=all` shows no new changes outside scope except the index row.
- [ ] Record the result in the index or send it to the designated reviewer.

## STOP conditions

If guest/upload.test.mjs is absent, recover the audited local fixture from the owner’s checkout before using this gate. If the rootfs exceeds its 256 MiB allocation or certificate validation fails, report that separate blocker. Do not disable the agent or TLS verification. Stop if the live implementation differs materially from the excerpts, a required change falls outside scope, or a verification still fails after one targeted retry. Report the command and observed failure without private data.

## Maintenance notes

An image rebuilt locally still needs the normal artifact publication process. Publish the state and disk together only after the release owner verifies cache behavior. Keep the test aligned with the template wrapper.
