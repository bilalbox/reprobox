# Challenges and Sandbox workspaces

This record describes the behavior observed at commit `efc2bd2`. [ADR 0001](0001-flex-canvas-only.md) made the Flex Canvas the only workspace after Guided Labs were removed. Commit `efc2bd2` ("second take at labs - 'challenges'") then added a second surface with a different interaction model. The app now starts in **Challenges**. The freeform Flex Canvas is still available as **Sandbox**. Contributors reading ADR 0001 alone could remove Challenges as unintended. They could also target the wrong guest image, because the original design document describes a 32-bit guest.

**Decision:** the app has two workspaces, selected from the top bar.

- **Challenges** are fixed, repo-local scenarios in `scenarios/<nn>-<slug>/`, bundled by Vite (`src/challenges/loader.ts`). Each scenario defines its nodes, addresses and impairments, plus the assets uploaded over uart3 and the setup commands. Some nodes are terminal-locked. Learners submit a flag that is checked against `flagSha256`. **Reset Level** reprovisions the whole scenario.
- **Sandbox** is the freeform canvas from ADR 0001. Users spawn node templates and switches, wire them, impair links, tap links, upload files and run **Reset Snapshot** on a single node.

Both workspaces share the same plumbing: one `l2-switch.ts` worker for forwarding and capture, one `vm-node.ts` worker per VM, the OPFS image cache, the uart3 upload path ([ADR 0002](0002-uart3-file-upload.md)) and the packet inspector. Both boot the same x86-64 Debian guest snapshot with JDK 21.

**Consequences:**

- Guest state is volatile in both workspaces. Switching workspaces tears down every node, upload and capture, after a confirmation when anything would be lost. Reset Level does the same for a challenge. Reset Snapshot restores the base snapshot for one Sandbox node and replays only the network configuration owned by the canvas. Uploaded files are lost, as ADR 0002 specifies.
- Changes to the shared workers or the guest image must be checked in both workspaces.
- ADR 0001's other decisions still stand: the old Guided Labs runbooks stay removed, and edge impairments live on the canvas.
