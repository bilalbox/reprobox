# Flex Canvas is the only workspace

The app previously offered Guided Labs (scenario picker + runbook steps) alongside Flex Canvas (freeform topology). Dual modes duplicated boot/teardown/terminal/packet plumbing and steered users toward canned topologies instead of custom repros. We drop Guided Labs: Flex Canvas is the sole product surface, and non-trivial scenarios will be built there—including a planned file-upload path into node filesystems.

**Consequences:** `src/scenarios/` is gone; per-node PacketInspector impairment UI is gone (edge impairment on the canvas remains); guest LabServer/certs/`/opt/lab` tooling stay because Flex JVM/nginx templates still use them.
