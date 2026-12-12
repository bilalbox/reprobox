# Singapore Fly.io spike results

Collected December 10, 2026 on a private Fly app and custom network. All workloads used disposable Machines. The base runner published to Fly’s registry was 148 MB. The exact runtime image for each run is visible in the Fly run output or in the reuse commands below.

**Verdict.** Fly passed the private TLS browser slice, the JVM diagnostic probe, and the basic two-node Kubernetes repro. The Kubernetes startup sample missed the 90-second target. DART’s full Cilium grader and JVMLab’s host-level telemetry and profiling still need qualification before migrating those labs.

## Verified

| Check | Result |
| --- | --- |
| TLS | Nginx and curl communicated on an internal Docker bridge. The live probe demonstrated TLS 1.3, rejection of an untrusted CA, the switch to TLS 1.2, mTLS rejection without a client cert, and a successful mTLS request with the correct identity. The client had no IPv4 or IPv6 default route or Docker socket in the probe. |
| Browser | Headless Chromium checked a denied unauthenticated request, opened a password-protected loopback console, ran a command in the Fly-hosted curl container, made a successful mTLS request from the shell, disconnected and reconnected. This verifies the local operator relay over Fly SSH. The hosted multi-user relay, dynamic resizing, and ownership and generation checks remain future work. |
| JVM | The same uploaded SHA-256-checked Java fixture served HTTP to a separate curl container on both OpenJDK 17 and 21. `jcmd -l`, `jcmd 1 VM.version`, `jstat -gc 1`, `ps -p 1`, and `top -b -n 1 -p 1` all worked. A numeric UID without a passwd entry failed `jstat`. Both versions passed after using the existing non-root `nobody` account. The runtime exposure here is a shared-kernel container. |
| Artifact import | The existing JVMLab images exported to a **380,711,160-byte archive** (about **363 MiB**). The baseline Docker `vfs` run exhausted the default guest disk while the node image was also staged. A fresh 4-shared-vCPU, 8-GiB guest with `fuse-overlayfs` loaded both JDK images from the same archive in **14.01 s**, with about **804 MiB** under `/var/lib/docker` after import. This is one measured run and excludes transfer. |
| Host compatibility | Legacy Fly init exposed cgroup v1 to Docker. Passing `cgroup_no_v1=all` to that init made its legacy mount fail with EINVAL, and remounting after init hit EBUSY. Fly Pilot gave Docker cgroup v2 with CPU, memory, I/O, and PID controllers. A raw-daemon Pilot run left a threaded subtree and both kind node systemd processes failed to create `/init.scope` with EUCLEAN. The stock Docker-in-Docker entrypoint performs the cgroup layout setup that the raw invocation skips. |

## Kubernetes findings

Pilot and Docker’s stock DinD entrypoint let both kind nodes reach systemd’s multi-user target. Kubelet needed the guest’s `/dev/kmsg`. After that device was created, kubelet started and inner containerd reported OverlayFS `EINVAL` on the default root filesystem.

Fly’s cache-disk flag was unavailable on this account. Pilot’s 8 GiB disk-backed `temp_dir` at `/var/lib/docker` gave Docker ext4 and `overlay2` without provisioning a persistent volume. Both kind nodes became Ready, and Nginx and curl started on separate nodes. The default kindnet setup timed out to both the Service and the remote pod IP. A second run reached the Nginx Service from the peer pod with a rule for pod-to-pod forwarding on the same internal bridge. Both node route checks passed, and the forwarding rule counted 12 packets in a live sample. The first Docker removal timed out waiting for both node containers to exit. A later explicit cleanup removed the exited nodes and their network. The probe now retries cleanup and surfaces a cleanup failure as a failed run.

The instrumented repeat reached the Nginx Service **247 seconds** after the probe began, with the outer Docker images already staged. That includes kind bootstrap and importing the workload images inside the nodes. It excludes Machine creation and initial image pulls. The probe finished in **256.08 seconds** including cleanup. A separate guest check confirmed that no containers, named bridge, or pod forwarding rule remained. The 247-second readiness time exceeds the proposed 90-second Kubernetes target, so prioritize measuring and reducing cluster bootstrap and inner import time before choosing a remote cache.

The first run of DART’s unmodified Cilium qualification verified all 10 images and 20 files, joined both nodes, and passed the unrestricted traffic checks. The seeded phase ended at `inspect_roles` when its Kubernetes API inspection exceeded the remaining one-second budget. A second run reached the unrestricted phase and recorded a sample but did not confirm it within the grader deadline. The disk reached 97% used during that run’s image imports. A fresh Machine with a requested 16 GiB `temp_dir` still reported a 7.8 GiB filesystem. The guest root and `/var/lib/docker` shared the same backing device, so the temp directory size setting did not provide more physical space in this test.

After removing the redundant 530 MiB compressed transfer archive from the fresh runner, the original Cilium qualifier passed both the unrestricted and seeded phases. In the repaired phase the web pod was Running but failed readiness for 43 seconds. The qualifier exited after 5m 10.20s and deleted the cluster. The repaired and reset phases remain unqualified. A future diagnostic run should capture pod events, kubelet readiness results, and Cilium endpoint state before cleanup. Preserve the fixture and the existing grader deadline for the acceptance run.

## Storage decision

Use `fuse-overlayfs` for the JVM runner on the tested root filesystem and disk-backed Pilot scratch for nested Kubernetes. The DART qualification bundle measured 555,618,219 bytes compressed (about 530 MiB), alongside the separately staged kind node image. Bake the smallest runtime per track in Fly’s private registry. Benchmark a baked JDK or kind asset layer against an authenticated object-storage fetch into a fresh guest. The JDK measurement covers local import. The scratch disk starts empty for a new Machine. A persistent Fly Volume costs $0.15 per provisioned GB-month, so measure end-to-end savings before paying for a persistent image cache.

From the initial Fly logs, one runner image pull to guest init took about 3 seconds, and first Docker readiness followed about 15 seconds later. Another Machine had a much longer pre-init delay. These individual observations do not establish a startup target. Benchmark warm host and fresh Machine paths separately and record allocation, pull, import, boot and readiness times. Fly’s app-scoped usage report showed **US$0.05 before credits** at the first billing check. The usage report lags live activity, so this is a partial total.

For planning, use approximately **$0.045/hour** for a 2-shared-vCPU, 4-GiB runner and **$0.090/hour** for 4 shared vCPUs and 8 GiB in Singapore. Those imply roughly **$0.67–$0.90** and **$1.34–$1.79**, respectively, at 15–20 running hours. These estimates apply the Singapore uplift from Fly’s published 1 GiB example to the base CPU and additional RAM rates in its October pricing update. They cover runner compute before credits. A continuously running controller, storage and transfers need their own budget. [Fly region pricing example](https://docs.fly.io/about/pricing) · [October 2026 machine rates](https://fly.io/pricing-update/)

## What remains before an invited pilot

- Establish cold-start and reset timing distributions for Kubernetes. Include a test where a node stays wedged and the whole Machine is discarded.
- Compare baked starter assets, object-storage hydration and any candidate reusable cache across repeated starts. Test Fly’s per-region tail latency and sustained A/B CPU behavior. This spike does not establish JVMLab’s LXCFS, JFR or native-profiler parity.
- Validate cross-sandbox and host-access denial, active-session expiration, reset, retry ownership and controller crash reconciliation. The loopback console deliberately uses operator credentials and a fixed Machine because this is a private capability probe. Keep it off public interfaces.

## Teardown

A separate Pilot runner with a 30-second guest timer exited with status 0 and Fly automatically removed it. Fly reported an `on-failure` policy despite `--restart no` and an explicit Machine-level policy in that test. A controller should enforce the absolute expiry independently of the guest timer, including after a crash. The spike app’s final inventory showed zero Machines, persistent volumes, or allocated public IPs. The private app and image references were retained for repro.

[Fly Machines API](https://docs.fly.io/machines/api/machines-resource) · [Fly Pilot](https://docs.fly.io/machines/guides-examples/multi-container-machines/) · [Fly storage pricing](https://docs.fly.io/about/pricing) · [Docker cgroup behavior](https://docs.docker.com/engine/containers/runmetrics/)
