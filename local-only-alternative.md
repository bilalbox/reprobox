> **Historical design document.** This is the original proposal. Several of its specifics no longer match the app: it describes a 32-bit Alpine-style guest, 32-bit JDK 17/21, immutable artifact caching and a single Flex Canvas workspace. The current guest is x86-64 Debian with JDK 21, and the app has two workspaces, Challenges and Sandbox. For supported behavior see the [README](README.md); for workspace boundaries see [ADR 0003](docs/adr/0003-workspaces.md). The examples below are kept as a historical record.

# Browser-Based Linux, Networking, TLS & JVM Lab (`v86` + Cloudflare Workers)

## 1. Objective & Architecture Constraints
Build a local-first, offline-capable, pure-in-browser lab for testing Linux networking, packet captures (PCAP), TLS 1.2/1.3 handshakes, and JVM 17/21 diagnostics (`jcmd`, `jstack`, `jmap`, `jstat`, JFR) across one or more nodes.

- **Emulator:** `v86` (32-bit x86, single-core, unmodified Linux kernel over `virtio-net`).
  - *Scope:* No Kubernetes (`kind`/`k3s`). Focus strictly on Linux kernel networking, TLS, and 32-bit JDK 17/21.
  - *Console:* Disable VGA framebuffer (`disable_speaker: true`, no screen container); route `ttyS0` directly to `xterm.js`.
- **Storage & Offline-First:**
  - App shell and `v86.wasm` deploy as Cloudflare Workers Static Assets (must stay under the 25 MiB per-file limit).
  - Compressed VM kernels, rootfs images, and pre-booted RAM snapshots (~60–90 MB total) are stored in **Cloudflare R2** and served via Worker with HTTP `Range` + immutable cache headers.
  - On first load, a dedicated Web Worker downloads, SHA-256 verifies, decompresses (`fzstd`), and persists artifacts into the browser's **Origin Private File System (OPFS)** via `FileSystemFileHandle.createSyncAccessHandle()`. All subsequent loads and resets run **100% offline in ~1–2 seconds**.
- **Deployment Stack:** Vite + `@cloudflare/vite-plugin` (v2) + `cloudflare.config.ts` + `cf` CLI (`npm install --global cf`). Ensure `"type": "module"` is set in `package.json`.

---

## 2. Project Structure

```text
net-jvm-lab/
├── cloudflare.config.ts      # Typed Worker + R2 binding config
├── vite.config.ts            # Vite + @cloudflare/vite-plugin
├── worker/
│   └── index.ts              # Streams R2 VM artifacts with Range + cache headers
├── src/
│   ├── main.tsx              # Lab UI (xterm.js, live PCAP/TLS inspector, controls)
│   ├── workers/
│   │   ├── opfs-store.ts     # Sync OPFS cache, SHA-256 check, zstd decompression
│   │   ├── vm-node.ts        # v86 Web Worker wrapper (ttyS0, ttyS1, ttyS2, net0)
│   │   └── l2-switch.ts      # Host-side L2 switch, PCAPNG tap, TLS keylog decryptor
│   ├── flex/                 # Flex Canvas node templates & topology types
│   └── components/           # FlexCanvas, FlexNodes, PacketInspector, TerminalPane
├── guest/
│   ├── Dockerfile.kernel     # Minimal 32-bit x86 Linux 6.x bzImage
│   ├── Dockerfile.rootfs     # Alpine i386 + net tools + jlink JDK 21 + AppCDS
│   └── build-snapshots.mjs   # Headless v86 runner -> zstd pre-booted RAM snapshots
└── public/
    └── _headers              # COOP/COEP headers if SharedArrayBuffer is enabled

```

---

## 3. Cloudflare & Vite Configuration

### `vite.config.ts`

```ts
import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
  plugins: [cloudflare()],
  worker: { format: "es" },
});

```

### `cloudflare.config.ts`

```ts
import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./worker/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "net-jvm-lab",
    entrypoint,
    compatibilityDate: "2026-12-01",
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/artifacts/*"],
    },
    bindings: {
      VM_IMAGES: bindings.r2({ name: "net-jvm-lab-images" }),
    },
  },
});

```

* Do not set `assets.directory`; `@cloudflare/vite-plugin` wires Vite's build output automatically.
* `cf dev` / `cf build` auto-generate `.cloudflare/types/index.d.ts` with typed `Env` bindings.

### `worker/index.ts`

```ts
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/artifacts/")) {
      return new Response("Not Found", { status: 404 });
    }

    const key = url.pathname.slice("/artifacts/".length);
    const object = await env.VM_IMAGES.get(key, { range: request.headers });
    if (!object) return new Response("Artifact not found", { status: 404 });

    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("etag", object.httpEtag);
    headers.set("cache-control", "public, max-age=31536000, immutable");
    headers.set("accept-ranges", "bytes");

    return new Response(object.body, {
      status: request.headers.has("range") ? 206 : 200,
      headers,
    });
  },
} satisfies ExportedHandler<Env>;

```

---

## 4. Guest Image & Snapshot Pipeline (`guest/`)

1. **Minimal 32-bit x86 Kernel (`Dockerfile.kernel`):**
* Build a stripped Linux 6.x i386 `bzImage` (~4–6 MB).
* Enable: `CONFIG_NET_NS`, `CONFIG_VETH`, `CONFIG_VLAN_8021Q`, `CONFIG_NF_TABLES`, `CONFIG_NETFILTER_XT_TARGET_TCPMSS`, `CONFIG_NET_SCH_NETEM`, `CONFIG_TCP_CONG_BBR`, `CONFIG_PACKET`, `CONFIG_OVERLAY_FS`, `CONFIG_VIRTIO_NET`.
* Disable: DRM/GPU, audio, USB, Bluetooth, unused filesystems.


2. **Alpine i386 Rootfs & Slim Diagnostic JDK (`Dockerfile.rootfs`):**
* Packages: `iproute2`, `tcpdump`, `openssl`, `curl`, `nginx`, `nftables`, `socat`.
* Custom 32-bit JDK 17/21 via `jlink --strip-debug --compress=2` including: `java.base`, `java.net.http`, `jdk.httpserver`, `jdk.crypto.ec`, `jdk.jcmd`, `jdk.jfr`, `jdk.attach`.
* Bundle `jSSLKeyLog.jar` (`-javaagent`) and a lightweight Java HTTP/TLS lab server with CLI/HTTP toggles for: mTLS failures, expired/untrusted CA chains, cipher mismatches, thread deadlocks, regex CPU spikes, and heap leaks.
* Pre-generate an **AppCDS** archive (`-XX:ArchiveClassesAtExit` at build time, `-XX:SharedArchiveFile` at runtime).
* Default JVM flags: `-XX:TieredStopAtLevel=1 -XX:+UseSerialGC -Xms64m -Xmx256m`.
* Init script:
* Mount rootfs read-only with a RAM-backed `overlayfs` (`tmpfs` upperdir) for instant clean resets.
* Attach interactive shell to `ttyS0`.
* Stream `SSLKEYLOGFILE` / `jSSLKeyLog` lines to `ttyS1`.
* Run a lightweight telemetry loop (every ~2s) reading `/proc/stat`, `/proc/meminfo`, `/proc/uptime`, `df`, and `ip -br -4 addr`, emitting compact JSON lines to `ttyS2` (or `TELEMETRY:`-prefixed lines multiplexed on `ttyS1`).




3. **Headless Pre-Booted Snapshots (`build-snapshots.mjs`):**
* Boot each scenario in Node via `v86` until `ttyS0` prints `LAB_READY` (after `ip netns` setup and JVM warmup).
* Call `emulator.save_state()`, compress with `zstd`, and emit `manifest.json` (filenames, byte sizes, SHA-256 hashes).



---

## 5. Browser Runtime & Networking (`src/workers/`)

* **`opfs-store.ts`:**
* Fetch `/artifacts/manifest.json`, download missing `.zst` artifacts with progress events, verify SHA-256, decompress via `fzstd`, and store in OPFS via `createSyncAccessHandle()`.


* **`vm-node.ts` (One Web Worker per VM):**
* Load `v86` from OPFS snapshot (no VGA).
* Bridge `serial0` <-> `xterm.js`, `serial1` -> TLS keylog parser, `serial2` (or `TELEMETRY:` prefix) -> node telemetry store.
* Bridge `net0-send` / `net0-receive` (`Uint8Array` Ethernet frames) over a `MessagePort` to `l2-switch.ts`.


* **`l2-switch.ts` (Host-Side Virtual L2 Switch & X-Ray Tap):**
* Maintain a dynamic MAC learning table across connected worker `MessagePort`s.
* Support **802.1Q VLAN trunking** so multi-homed nodes use `eth0.<vlan>` subinterfaces without modifying `v86` to add extra PCI NICs.
* Support per-link fault injection: latency, jitter, packet drop, MTU clamp, link up/down.
* Record all L2 frames into an in-memory `.pcapng` ring buffer with microsecond timestamps.
* Correlate `ttyS1` TLS session keys for live HTTP/1.1, HTTP/2, and TLS handshake decryption in the UI, and embed a **Decryption Secrets Block (DSB)** on `.pcapng` export so captures open pre-decrypted in desktop Wireshark.


* **Single-VM vs. Multi-VM Rule:** Use `ip netns` + `veth` + `tc netem` inside a *single* `v86` worker for lightweight multi-hop routing scenarios (~250–400 MB RAM), and spawn multiple `v86` workers (~600–800 MB RAM for 2 nodes) when true parallel CPU execution or distinct nodes are needed.

---

## 6. UI — Flex Canvas (`src/`)

*(Historical.)* At the time of writing, Flex Canvas was the sole workspace (see `docs/adr/0001-flex-canvas-only.md`). Guided Labs / canned scenario runbooks were removed. It is now the Sandbox workspace, next to Challenges ([ADR 0003](docs/adr/0003-workspaces.md)).

* **Node Palette & Spawning:** Drag/click to add node templates (*Linux Net/TLS Node*, *JVM 21 App Node*, *Nginx Reverse Proxy*, *Virtual L2 Switch*), each backed by a cached OPFS snapshot in its own `vm-node.ts` worker.
* **Hover & Toggleable Telemetry Overlays:** Compact status card on hover (global toggle to pin all)—`hostname`, interface IPs, CPU %, memory, disk (`tmpfs`), uptime.
* **Click-to-Terminal:** Clicking a node focuses its `xterm.js` session (`ttyS0`) in the docked terminal pane.
* **Connect Wiring:** Wire nodes to a virtual L2 switch (or point-to-point via an implicit 2-port switch) in `l2-switch.ts`. Multi-link nodes use 802.1Q VLAN subinterfaces (`eth0.<vlan>`) on the single `virtio-net` NIC. Selected links expose tap filter, link up/down, and impairment sliders (latency, jitter, drop, MTU clamp).
* **Packet & TLS Inspector:** Frame table (Ethernet → IP → TCP/UDP → TLS/HTTP) with SNI/ALPN, **Export PCAPNG**, and **Reset Snapshot** (~1–2s from OPFS).
* **File Upload:** Per-node Upload control sends files over uart3/ttyS3 (`docs/adr/0002-uart3-file-upload.md`) into the guest overlay (default `/tmp/uploads/<name>`, editable path, 16 MiB cap). Requires a rootfs + `base.state` rebuild with `uart3: true` and `/opt/lab/upload-recv`; uploads do not survive Reset Snapshot.

---

## 7. Development & Deployment Commands (`cf` CLI)

```bash
# Authenticate (or set CLOUDFLARE_API_TOKEN in CI)
cf auth login

# Local dev (Vite + workerd + auto-generated .cloudflare/types/index.d.ts)
cf dev

# Deploy isolated preview
cf previews deploy --preview-name v86-lab-mvp

# Build and deploy to production (provisions R2 binding + uploads Worker & static assets)
cf deploy

```

*(Upload `guest/` build outputs—`manifest.json`, kernel, rootfs, `.zst` snapshots—to the `net-jvm-lab-images` R2 bucket via `cf` R2 commands or S3 API in CI.)*

---

## 8. Milestones & Verification Gates

| Milestone | Deliverable | Verification Gate |
| --- | --- | --- |
| **M1: Skeleton** | `cf init` + Vite + `cloudflare.config.ts` + R2 `/artifacts/*` route | `cf dev` serves a test binary from R2 with `206 Partial Content` |
| **M2: Guest & Snapshot** | 32-bit kernel + Alpine/`jlink` JDK 21 rootfs + headless `v86` snapshot | Snapshot boots in `< 2s` in browser; `jcmd`, `tcpdump`, `ip netns` work |
| **M3: Switch & X-Ray** | Multi-worker L2 switch + `.pcapng` tap + `ttyS1` `SSLKEYLOGFILE` | Decrypted TLS 1.3 HTTP/2 traffic visible live in UI and exportable to Wireshark |
| **M4: Offline & Deploy** | OPFS sync cache + Service Worker + `cf deploy` | Disconnect network after first load; reset and boot nodes offline |
| **M5: Flex Canvas** | Topology canvas as sole workspace + node spawner + telemetry + click-to-terminal + L2 switch wiring | Spawn 2 nodes + 1 L2 switch offline, wire them, verify live IP/CPU/mem/disk/uptime overlays, and capture decrypted TLS across the link |

```
