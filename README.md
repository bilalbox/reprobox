# Reprobox

An in-browser lab for Linux networking, TLS and JVM diagnostics. Each node is a full x86-64 Linux VM running in [v86](https://github.com/copy/v86) in its own Web Worker. Nodes are wired through a virtual L2 switch that can impair links and captures traffic to PCAPNG, including TLS key material for decryption in Wireshark.

## Workspaces

- **Challenges** (the default) are prebuilt scenarios with a mission, hints and a flag to submit. Each level declares the guest commands it needs, so an outdated cached image is reported clearly. They are defined in [`scenarios/`](scenarios/README.md); see `scenarios/README.md` for how to add one.
- **Sandbox** is a freeform canvas. Spawn Linux, JVM 21 and Nginx nodes and L2 switches, wire them, then impair, tap or disconnect links. You can upload files to a node and reset it to its base snapshot.

See [`docs/adr/0003-workspaces.md`](docs/adr/0003-workspaces.md) for how the two relate.

### What discards guest state

All guest state is in memory. Nothing in a VM survives these actions:

| Action | Discards |
|---|---|
| Switching between Challenges and Sandbox (asks first if anything would be lost) | All nodes, uploaded files, the packet capture and TLS keys |
| Reset Level / exiting a challenge | That challenge's nodes, uploads and capture |
| Reset Snapshot (Sandbox) | Everything inside that one guest, including uploaded files ([`docs/adr/0002-uart3-file-upload.md`](docs/adr/0002-uart3-file-upload.md)). The canvas's interface addresses are replayed. |
| Deleting a node | That node |
| Clear (packet inspector) | Captured frames and collected TLS keys |

## Guest image

The guest runs Debian (`debian:stable-slim`) on an x86-64 kernel (`guest/kernel.config`), with a slim jlink JDK 21 runtime at `/opt/jdk-slim`. That runtime includes `java.instrument` and `java.logging` for the TLS key-log agent, plus `jdk.jcmd`, `jdk.jfr` and `jdk.attach` for diagnostics. A RAM snapshot (`base.state`) and a disk image (`rootfs.img`) are built together and always ship as a pair.

The shell runs on the serial line ttyS0 with `TERM=xterm-256color` and `LANG=C.UTF-8`. `vi` (vim-tiny) and `less` are installed. A serial line has no window size, so the browser sends `<rows> <cols>` lines on ttyS1's input and a reader in `guest/scripts/init` applies them with `stty`. Pastes arrive as plain typed input: xterm.js and readline both have bracketed paste turned off, because its `ESC[200~` markers turn into stray text over a serial line.

The browser downloads the compressed images from the R2 bucket bound as `VM_IMAGES` through `worker/index.ts`. It verifies their SHA-256 against `artifacts/v2/manifest.json`, decompresses them and stores them in OPFS. After that first visit, nodes boot offline. If a newer release cannot be downloaded or stored, the app keeps using the previous one and says so.

VMs read their disk from OPFS on demand instead of copying it into memory. A release stays on disk while any tab has a VM using it.

## Development

Tested with **Node 24** and npm.

```sh
npm ci
npm run build       # cf build; also generates the ignored .cloudflare/types needed by typecheck
npm run typecheck   # strict TypeScript, no emit
npm test            # fast offline Node suite (tests/*.test.mjs), needs no guest images
npm run dev         # local dev server
```

CI (`.github/workflows/ci.yml`) runs the build, typecheck and unit tests. It has no guest images, so run the guest tests locally before publishing an image or changing a scenario.

### Guest tests and images

Guest images are build outputs and are ignored by git (`guest/out/`). To build them you need Docker on Linux amd64, plus `zstd` on the host or the builder's Docker fallback:

```sh
docker build -f guest/Dockerfile.kernel --output type=local,dest=guest/out guest
docker build -f guest/Dockerfile.rootfs --output type=local,dest=guest/out guest
node guest/build-snapshots.mjs   # boots headless, saves base.state, writes guest/out/artifacts/v2/
```

The Dockerfiles pin their inputs: base images by digest, apt by snapshot date, and the kernel, TLS agent and emulator by checksum or commit.

To keep the current images while building new ones, use another `dest` and set `GUEST_OUT_DIR` to it for `build-snapshots.mjs`.

The paired, compressed upload set lands in `guest/out/artifacts/v2/` (`manifest.json`, `base.state.zst` and `rootfs.img.zst`). Upload it under the `v2/` key prefix, both images before the manifest.

`v2` is `IMAGE_FORMAT` in `src/lib/artifact-url.ts`. Bump it when an already deployed app could not boot the new images, for example after changing the emulator or the disk options. Then publish the new prefix before deploying the app.

```sh
npm run test:guest   # boots guest/out headlessly and plays every challenge; four test files at a time, up to ~10 GB RAM
```

Set `GUEST_OUT_DIR` to run the guest tests that use `guest/vm-harness.mjs` against images in another directory.

## Layout

| Path | What |
|---|---|
| `src/App.tsx` | Workspace state, VM lifecycle, wiring |
| `src/workers/vm-node.ts` | One v86 VM per worker; serial bridges for shell (UTF-8 input), TLS keys and terminal size (ttyS1), telemetry and uploads |
| `src/workers/l2-switch.ts` | VLAN-aware learning switch, link impairments, capture and PCAPNG export |
| `src/workers/opfs-store.ts`, `src/lib/artifact-store.ts` | Image download, verification and generation-based OPFS storage |
| `src/flex/` | Sandbox segment allocation and guest interface commands |
| `worker/index.ts` | Cloudflare Worker serving `/artifacts/*` from R2 |
| `guest/` | Kernel, rootfs and snapshot builders, guest init, upload receiver, LabServer; end-to-end challenge tests in `guest/challenges/` |
| `scenarios/` | Challenge definitions and assets |
| `docs/adr/` | Decision records |
