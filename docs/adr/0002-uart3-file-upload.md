# File uploads use uart3 framed protocol

We need a way to push host files (JARs, configs, scripts, binaries) into a running node's guest filesystem. ttyS0 is the interactive shell, ttyS1 carries TLS keylog, and ttyS2 carries telemetry—so none of those are safe transfer channels. virtio-9p would be cleaner for bulk transfers, but it requires kernel `CONFIG_*9P*`, PCI topology changes, and a full snapshot rebuild cycle beyond this change.

**Decision:** enable uart3 / ttyS3 and ship a small guest `upload-recv` that accepts a framed `UPLD` binary protocol (`serial_send_bytes(3, …)` from the host). Uploads are capped at 16 MiB, land on the writable overlay (typically under `/tmp/uploads/`), and are lost on Reset Snapshot.

**Consequences:** `base.state` and runtime boot must both set `uart3: true`; rootfs must include `/opt/lab/upload-recv` started from init. Larger or frequent transfers may later justify migrating to 9p.
