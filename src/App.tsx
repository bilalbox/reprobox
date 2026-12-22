import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useEdgesState, useNodesState } from "@xyflow/react";
import { ChallengeWorkspace } from "./components/ChallengeWorkspace.tsx";
import { FlexCanvas } from "./components/FlexCanvas.tsx";
import { PacketInspector, type TapFilter } from "./components/PacketInspector.tsx";
import { TerminalPane } from "./components/TerminalPane.tsx";
import {
  CHALLENGES,
  loadSolvedIds,
  markChallengeSolved,
} from "./challenges/loader.ts";
import type { ResolvedChallengeScenario } from "./challenges/types.ts";
import {
  ProvisionCanceled,
  provisionRun,
  type NodeChannel,
  type ProvisionPhase,
} from "./challenges/provision.ts";
import {
  FLEX_NODE_TEMPLATES,
  type FlexFlowEdge,
  type FlexFlowNode,
  type FlexNodeTemplateId,
  type NodeInterfaceAssignment,
  type NodeUploadStatus,
} from "./flex/types.ts";
import {
  GuestCommandQueue,
  buildResetCommands,
  canResetNode,
  renderInterfaceCommand,
  renderInterfaceRemoval,
} from "./flex/interfaces.ts";
import {
  planDirectLink,
  planSwitchMember,
  planSwitchVlan,
  type SegmentAssignment,
  type TopologySnapshot,
} from "./flex/segments.ts";
import type { PacketSummary } from "./lib/packet-dissector.ts";
import { MAX_UPLOAD_BYTES } from "./lib/upload-frame.ts";
import { confirmWorkspaceExit } from "./lib/workspace-exit.ts";
import type { LinkImpairment, SwitchEvent, SwitchRequest } from "./workers/l2-switch.ts";
import type { OpfsStoreEvent } from "./workers/opfs-store.ts";
import type { NodeTelemetry, VmNodeEvent } from "./workers/vm-node.ts";

interface ManagedNode {
  id: string;
  ip: string;
  initCommands: string[];
  status: "booting" | "ready" | "error";
  bootMs?: number;
  error?: string;
  telemetry?: NodeTelemetry;
}

interface BootNodeSpec {
  waitForUpload?: boolean;
  /** Challenge runs: guest acknowledgment id for the bootstrap line. */
  ackId?: string;
  /** Receives this worker's events and faults (worker errors arrive as `error`). */
  onEvent?: (ev: VmNodeEvent) => void;
  id: string;
  ip: string;
  initCommands: string[];
  impairment?: Partial<LinkImpairment>;
}

const DEFAULT_IMPAIRMENT: LinkImpairment = {
  linkUp: true,
  latencyMs: 0,
  jitterMs: 0,
  dropPct: 0,
  mtuClamp: 0,
};

export default function App() {
  const [online, setOnline] = useState(
    typeof navigator !== "undefined" ? navigator.onLine : true,
  );
  const [opfsState, setOpfsState] = useState<
    | { status: "syncing"; detail: string; pct: number }
    | { status: "ready"; cachedArtifacts: string[]; updateError?: string }
    | { status: "error"; message: string }
  >({ status: "syncing", detail: "Checking OPFS cache...", pct: 0 });

  const [nodes, setNodes] = useState<ManagedNode[]>([]);
  const [activeNodeId, setActiveNodeId] = useState<string | null>(null);
  const [packets, setPackets] = useState<PacketSummary[]>([]);
  const [keylogCount, setKeylogCount] = useState(0);

  const [flexLayoutNodes, setFlexLayoutNodes, handleFlexNodesChange] =
    useNodesState<FlexFlowNode>([]);
  const [flexEdges, setFlexEdges, handleFlexEdgesChange] =
    useEdgesState<FlexFlowEdge>([]);
  const [flexInterfaces, setFlexInterfaces] = useState<
    Record<string, NodeInterfaceAssignment[]>
  >({});
  const [showAllTelemetry, setShowAllTelemetry] = useState(false);
  const [connectSourceId, setConnectSourceId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [uploadByNode, setUploadByNode] = useState<Record<string, NodeUploadStatus>>(
    {},
  );
  const uploadPendingRef = useRef<
    Record<string, { transferId: string; fileName: string; destPath: string; file: File }>
  >({});

  const switchWorkerRef = useRef<Worker | null>(null);
  const vmWorkersRef = useRef<Map<string, Worker>>(new Map());
  const vmStatusRef = useRef<Map<string, "booting" | "ready" | "error">>(new Map());
  // Guest shell commands held while a node boots or restores; drained on ready.
  const commandQueueRef = useRef<GuestCommandQueue | null>(null);
  commandQueueRef.current ??= new GuestCommandQueue(
    (nodeId) => vmStatusRef.current.get(nodeId) === "ready" && vmWorkersRef.current.has(nodeId),
    (nodeId, data) =>
      vmWorkersRef.current.get(nodeId)?.postMessage({ type: "serial0-input", data }),
  );
  const termWritersRef = useRef<Map<string, (data: Uint8Array) => void>>(new Map());
  const pendingSerialRef = useRef<Map<string, Uint8Array[]>>(new Map());
  const nextNodeNumRef = useRef(1);
  const nextSwitchNumRef = useRef(1);
  // Segment allocations made in handlers whose state updates have not rendered yet.
  const pendingSegmentsRef = useRef<{
    switchVlans: number[];
    interfaces: Record<string, SegmentAssignment[]>;
  }>({ switchVlans: [], interfaces: {} });
  const [topologyError, setTopologyError] = useState<string | null>(null);

  const [mode, setMode] = useState<"challenges" | "sandbox">("challenges");
  const [activeChallengeId, setActiveChallengeId] = useState<string | null>(null);
  const [challengeProvisionState, setChallengeProvisionState] = useState<
    "idle" | "booting" | "uploading" | "configuring" | "ready" | "error"
  >("idle");
  const [challengeProvisionDetail, setChallengeProvisionDetail] = useState("");
  const [solvedIds, setSolvedIds] = useState<Set<string>>(() => loadSolvedIds());

  const challengeRunIdRef = useRef(0);
  /** Cancels the in-flight challenge run's waits, fetches and timers. */
  const challengeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  const registerWriter = useCallback(
    (nodeId: string, writer: ((data: Uint8Array) => void) | null) => {
      if (writer) {
        termWritersRef.current.set(nodeId, writer);
        const queued = pendingSerialRef.current.get(nodeId);
        if (queued) {
          for (const chunk of queued) writer(chunk);
          pendingSerialRef.current.delete(nodeId);
        }
      } else {
        termWritersRef.current.delete(nodeId);
      }
    },
    [],
  );

  const handleTerminalInput = useCallback((nodeId: string, data: string) => {
    vmWorkersRef.current.get(nodeId)?.postMessage({
      type: "serial0-input",
      data,
    });
  }, []);

  // Last size of each node's terminal, also sent to workers that start later.
  const termSizesRef = useRef<Map<string, { rows: number; cols: number }>>(new Map());
  const handleTerminalResize = useCallback((nodeId: string, rows: number, cols: number) => {
    termSizesRef.current.set(nodeId, { rows, cols });
    vmWorkersRef.current.get(nodeId)?.postMessage({ type: "resize", rows, cols });
  }, []);

  // Initialize OPFS sync + L2 Switch worker
  useEffect(() => {
    const sw = new Worker(new URL("./workers/l2-switch.ts", import.meta.url), {
      type: "module",
    });
    switchWorkerRef.current = sw;

    sw.onmessage = (ev: MessageEvent<SwitchEvent>) => {
      const msg = ev.data;
      if (msg.type === "packets") {
        setPackets((prev) => {
          const next = [...prev, ...msg.packets];
          return next.length > 2000 ? next.slice(next.length - 2000) : next;
        });
        setKeylogCount(msg.keylogCount);
      } else if (msg.type === "capture-cleared") {
        setPackets([]);
        setKeylogCount(0);
      } else if (msg.type === "pcapng-ready") {
        const blob = new Blob([msg.buffer], { type: "application/octet-stream" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `reprobox-${Date.now()}.pcapng`;
        a.click();
        URL.revokeObjectURL(url);
      }
    };

    const opfs = new Worker(new URL("./workers/opfs-store.ts", import.meta.url), {
      type: "module",
    });
    opfs.onmessage = (ev: MessageEvent<OpfsStoreEvent>) => {
      const msg = ev.data;
      if (msg.type === "progress") {
        const pct =
          msg.totalBytes > 0
            ? Math.min(100, Math.round((msg.loadedBytes / msg.totalBytes) * 100))
            : 0;
        setOpfsState({
          status: "syncing",
          detail: `${msg.phase} ${msg.artifact}...`,
          pct,
        });
      } else if (msg.type === "ready") {
        setOpfsState({
          status: "ready",
          cachedArtifacts: msg.cachedArtifacts,
          updateError: msg.updateError,
        });
        opfs.terminate();
      } else if (msg.type === "error") {
        setOpfsState({ status: "error", message: msg.message });
        opfs.terminate();
      }
    };
    opfs.postMessage({ type: "sync" });

    return () => {
      opfs.terminate();
      sw.terminate();
      for (const w of vmWorkersRef.current.values()) {
        w.terminate();
      }
      vmWorkersRef.current.clear();
    };
  }, []);

  useEffect(() => {
    // Committed state now includes every allocation made before this render.
    pendingSegmentsRef.current = { switchVlans: [], interfaces: {} };
  }, [flexLayoutNodes, flexEdges, flexInterfaces]);

  const topologySnapshot = useCallback((): TopologySnapshot => {
    const pending = pendingSegmentsRef.current;
    const interfaces: Record<string, SegmentAssignment[]> = {};
    for (const [id, list] of Object.entries(flexInterfaces)) interfaces[id] = [...list];
    for (const [id, list] of Object.entries(pending.interfaces)) {
      interfaces[id] = [...(interfaces[id] ?? []), ...list];
    }
    const switchVlans: number[] = [...pending.switchVlans];
    for (const n of flexLayoutNodes) {
      if (n.type === "switchNode") switchVlans.push(n.data.vlanId);
    }
    const edgeVlans: number[] = [];
    for (const e of flexEdges) {
      if (e.data) edgeVlans.push(e.data.vlanId);
    }
    return { switchVlans, edgeVlans, interfaces };
  }, [flexLayoutNodes, flexEdges, flexInterfaces]);

  const reservePending = useCallback(
    (alloc: { switchVlan?: number; nodeId?: string; assignment?: SegmentAssignment }) => {
      const pending = pendingSegmentsRef.current;
      if (alloc.switchVlan !== undefined) pending.switchVlans.push(alloc.switchVlan);
      if (alloc.nodeId && alloc.assignment) {
        pending.interfaces[alloc.nodeId] = [
          ...(pending.interfaces[alloc.nodeId] ?? []),
          alloc.assignment,
        ];
      }
    },
    [],
  );

  const sendOrQueueCommand = useCallback((nodeId: string, cmd: string) => {
    commandQueueRef.current?.send(nodeId, cmd);
  }, []);

  const bootConfiguredNode = useCallback((spec: BootNodeSpec): Worker | null => {
    const sw = switchWorkerRef.current;
    if (!sw) return null;

    const impairment: LinkImpairment = {
      ...DEFAULT_IMPAIRMENT,
      ...spec.impairment,
    };

    const channel = new MessageChannel();
    sw.postMessage(
      {
        type: "attach-port",
        portId: spec.id,
        port: channel.port1,
        impairment,
      },
      [channel.port1],
    );

    const worker = new Worker(new URL("./workers/vm-node.ts", import.meta.url), {
      type: "module",
    });
    vmWorkersRef.current.set(spec.id, worker);
    vmStatusRef.current.set(spec.id, "booting");

    setNodes((prev) => [
      ...prev,
      {
        id: spec.id,
        ip: spec.ip,
        initCommands: spec.initCommands,
        status: "booting",
      },
    ]);

    const handleVmEvent = (msg: VmNodeEvent) => {
      // Ignore late messages from a worker that was torn down or replaced,
      // e.g. keylog lines from a previous lab reusing the same node ID.
      if (vmWorkersRef.current.get(spec.id) !== worker) return;
      spec.onEvent?.(msg);
      // Challenge uploads are owned by the run coordinator.
      if ("transferId" in msg && msg.transferId.startsWith("chg-")) return;
      if (msg.type === "ready") {
        vmStatusRef.current.set(msg.nodeId, "ready");
        setNodes((prev) =>
          prev.map((n) =>
            n.id === msg.nodeId ? { ...n, status: "ready", bootMs: msg.bootMs } : n,
          ),
        );
        // Drain once. The worker holds this input until its own bootstrap
        // line has been sent, so no timer is needed (and none can go stale).
        commandQueueRef.current?.drain(msg.nodeId);
      } else if (msg.type === "serial0") {
        const writer = termWritersRef.current.get(msg.nodeId);
        if (writer) {
          writer(msg.data);
        } else {
          const q = pendingSerialRef.current.get(msg.nodeId) ?? [];
          q.push(msg.data);
          pendingSerialRef.current.set(msg.nodeId, q);
        }
      } else if (msg.type === "keylog") {
        switchWorkerRef.current?.postMessage({
          type: "add-keylog",
          lines: msg.lines,
        });
      } else if (msg.type === "telemetry") {
        setNodes((prev) =>
          prev.map((n) =>
            n.id === msg.nodeId ? { ...n, telemetry: msg.telemetry } : n,
          ),
        );
      } else if (msg.type === "upload-progress") {
        const pending = uploadPendingRef.current[msg.nodeId];
        if (!pending || pending.transferId !== msg.transferId) return;
        const pct =
          msg.total > 0 ? Math.min(100, Math.round((msg.received / msg.total) * 100)) : 0;
        setUploadByNode((prev) => ({
          ...prev,
          [msg.nodeId]: {
            state: "uploading",
            fileName: pending.fileName,
            destPath: pending.destPath,
            pct,
          },
        }));
      } else if (msg.type === "upload-done") {
        const pending = uploadPendingRef.current[msg.nodeId];
        if (!pending || pending.transferId !== msg.transferId) return;
        delete uploadPendingRef.current[msg.nodeId];
        setUploadByNode((prev) => ({
          ...prev,
          [msg.nodeId]: {
            state: "done",
            fileName: pending.fileName,
            destPath: msg.path,
          },
        }));
      } else if (msg.type === "upload-error") {
        const pending = uploadPendingRef.current[msg.nodeId];
        if (pending && pending.transferId !== msg.transferId) return;
        delete uploadPendingRef.current[msg.nodeId];
        setUploadByNode((prev) => ({
          ...prev,
          [msg.nodeId]: {
            state: "error",
            fileName: pending?.fileName ?? "file",
            destPath: pending?.destPath ?? "",
            message: msg.message,
          },
        }));
      } else if (msg.type === "error") {
        vmStatusRef.current.set(msg.nodeId, "error");
        setNodes((prev) =>
          prev.map((n) =>
            n.id === msg.nodeId
              ? { ...n, status: "error", error: msg.message }
              : n,
          ),
        );
      }
    };

    worker.onmessage = (ev: MessageEvent<VmNodeEvent>) => handleVmEvent(ev.data);
    // Crashes and undeliverable messages surface like a reported node error.
    worker.onerror = (ev) => {
      ev.preventDefault();
      handleVmEvent({ type: "error", nodeId: spec.id, message: ev.message || "VM worker crashed" });
    };
    worker.onmessageerror = () => {
      handleVmEvent({ type: "error", nodeId: spec.id, message: "VM worker sent an unreadable message" });
    };

    worker.postMessage(
      {
        type: "boot",
        nodeId: spec.id,
        hostname: spec.id,
        initCommands: spec.initCommands,
        waitForUpload: spec.waitForUpload,
        ackId: spec.ackId,
        switchPort: channel.port2,
      },
      [channel.port2],
    );
    const size = termSizesRef.current.get(spec.id);
    if (size) worker.postMessage({ type: "resize", ...size });
    return worker;
  }, []);

  const resetActiveNode = useCallback(() => {
    if (!activeNodeId) return;
    const node = nodes.find((n) => n.id === activeNodeId);
    if (!node) return;
    // Refuse during boot, a preceding reset, or an active upload.
    if (
      !canResetNode(
        vmStatusRef.current.get(activeNodeId),
        Boolean(uploadPendingRef.current[activeNodeId]),
      )
    ) {
      return;
    }
    // Replay the live canvas-owned interfaces; uploads stay volatile (ADR 0002).
    const initCommands = buildResetCommands(
      node.id,
      flexInterfaces[activeNodeId] ?? [],
      node.initCommands,
    );
    // Mark booting before posting so connects made during restore are queued.
    vmStatusRef.current.set(activeNodeId, "booting");
    delete uploadPendingRef.current[activeNodeId];
    setUploadByNode((prev) => {
      const next = { ...prev };
      delete next[activeNodeId];
      return next;
    });
    setNodes((prev) =>
      prev.map((n) => (n.id === activeNodeId ? { ...n, status: "booting" } : n)),
    );
    vmWorkersRef.current.get(activeNodeId)?.postMessage({
      type: "reset",
      initCommands,
    });
  }, [activeNodeId, nodes, flexInterfaces]);

  const activeNode = nodes.find((n) => n.id === activeNodeId) ?? null;

  const teardownAllNodes = useCallback(() => {
    challengeRunIdRef.current++;
    challengeAbortRef.current?.abort();
    challengeAbortRef.current = null;

    for (const [id, worker] of vmWorkersRef.current.entries()) {
      worker.postMessage({ type: "stop" });
      worker.terminate();
      switchWorkerRef.current?.postMessage({ type: "detach-port", portId: id });
    }
    vmWorkersRef.current.clear();
    vmStatusRef.current.clear();
    commandQueueRef.current?.clear();
    pendingSerialRef.current.clear();
    uploadPendingRef.current = {};

    setUploadByNode({});
    setNodes([]);
    setFlexLayoutNodes([]);
    setFlexEdges([]);
    setFlexInterfaces({});
    setActiveNodeId(null);
    setConnectSourceId(null);
    setSelectedEdgeId(null);
    setPackets([]);
    setKeylogCount(0);
    setTopologyError(null);
    switchWorkerRef.current?.postMessage({ type: "clear-capture" });
  }, []);

  const startChallenge = useCallback(
    async (challenge: ResolvedChallengeScenario) => {
      teardownAllNodes();
      const runId = challengeRunIdRef.current;
      const controller = new AbortController();
      challengeAbortRef.current = controller;
      let failed = false;
      const isCurrent = () => challengeRunIdRef.current === runId && !failed;

      setActiveChallengeId(challenge.id);
      setChallengeProvisionState("booting");
      setChallengeProvisionDetail(`Booting ${challenge.nodes.length} node(s)...`);
      setActiveNodeId(challenge.defaultNodeId);

      const stateForPhase: Record<ProvisionPhase, "booting" | "uploading" | "configuring"> = {
        boot: "booting",
        upload: "uploading",
        setup: "configuring",
        probe: "configuring",
      };

      try {
        await provisionRun({
          runId,
          nodes: challenge.nodes,
          signal: controller.signal,
          clock: {
            setTimeout: (fn, ms) => window.setTimeout(fn, ms),
            clearTimeout: (handle) => window.clearTimeout(handle as number),
          },
          onProgress: ({ phase, detail }) => {
            if (!isCurrent()) return;
            setChallengeProvisionState(stateForPhase[phase]);
            setChallengeProvisionDetail(detail);
          },
          transport: {
            boot: (node, bootstrap, listener): NodeChannel => {
              let deliver: ((ev: VmNodeEvent) => void) | null = listener;
              const worker = bootConfiguredNode({
                id: node.id,
                ip: node.ip,
                initCommands: bootstrap.initCommands,
                waitForUpload: bootstrap.waitForUpload,
                ackId: bootstrap.ackId,
                impairment: { linkUp: true, ...node.impairment },
                onEvent: (ev) => deliver?.(ev),
              });
              if (!worker) throw new Error("Network switch is not running");
              return {
                // Only the worker this run booted; never a replacement reusing the node ID.
                post: (msg, transfer) => {
                  if (vmWorkersRef.current.get(node.id) !== worker) return false;
                  worker.postMessage(msg, transfer ?? []);
                  return true;
                },
                close: () => {
                  deliver = null;
                },
              };
            },
            fetchAsset: async (name, signal) => {
              const url = challenge.assetUrls[name];
              if (!url) {
                throw new Error(`Missing bundled asset "${name}" for ${challenge.id}`);
              }
              const res = await fetch(url, { signal });
              if (!res.ok) {
                throw new Error(`Failed to fetch asset ${name}: HTTP ${res.status}`);
              }
              return res.arrayBuffer();
            },
          },
        });
        if (isCurrent()) {
          setChallengeProvisionState("ready");
          setChallengeProvisionDetail("");
        }
      } catch (err) {
        if (err instanceof ProvisionCanceled || !isCurrent()) return;
        failed = true;
        setChallengeProvisionState("error");
        setChallengeProvisionDetail(err instanceof Error ? err.message : String(err));
      } finally {
        if (challengeAbortRef.current === controller) challengeAbortRef.current = null;
      }
    },
    [bootConfiguredNode, teardownAllNodes],
  );

  const exitChallenge = useCallback(() => {
    teardownAllNodes();
    setActiveChallengeId(null);
    setChallengeProvisionState("idle");
    setChallengeProvisionDetail("");
  }, [teardownAllNodes]);

  const activeChallenge = useMemo(
    () => CHALLENGES.find((c) => c.id === activeChallengeId) ?? null,
    [activeChallengeId],
  );

  const resetChallenge = useCallback(() => {
    if (activeChallenge) {
      void startChallenge(activeChallenge);
    }
  }, [activeChallenge, startChallenge]);

  const handleSwitchMode = useCallback(
    (nextMode: "challenges" | "sandbox") => {
      // Decide synchronously, before any teardown or state change.
      const proceed = confirmWorkspaceExit(
        mode,
        nextMode,
        {
          activeChallenge: activeChallengeId !== null,
          layoutNodes: flexLayoutNodes.length,
          vms: vmWorkersRef.current.size,
          pendingUploads:
            Object.keys(uploadPendingRef.current).length +
            (challengeAbortRef.current ? 1 : 0),
          captureFrames: packets.length,
          captureKeys: keylogCount,
        },
        (message) => window.confirm(message),
      );
      if (!proceed) return;
      teardownAllNodes();
      setActiveChallengeId(null);
      setChallengeProvisionState("idle");
      setChallengeProvisionDetail("");
      setMode(nextMode);
    },
    [
      mode,
      activeChallengeId,
      flexLayoutNodes.length,
      packets.length,
      keylogCount,
      teardownAllNodes,
    ],
  );

  const handleSolveChallenge = useCallback((challengeId: string) => {
    setSolvedIds(markChallengeSolved(challengeId));
  }, []);

  const onPickUploadFile = useCallback((nodeId: string, file: File) => {
    if (file.size > MAX_UPLOAD_BYTES) {
      setUploadByNode((prev) => ({
        ...prev,
        [nodeId]: {
          state: "error",
          fileName: file.name,
          destPath: `/tmp/uploads/${file.name}`,
          message: `File exceeds ${MAX_UPLOAD_BYTES} byte limit`,
        },
      }));
      return;
    }
    const safeName = file.name.replace(/[/\\]/g, "_") || "upload.bin";
    setUploadByNode((prev) => ({
      ...prev,
      [nodeId]: {
        state: "picking",
        fileName: file.name,
        destPath: `/tmp/uploads/${safeName}`,
        file,
      },
    }));
  }, []);

  const onChangeUploadPath = useCallback((nodeId: string, destPath: string) => {
    setUploadByNode((prev) => {
      const cur = prev[nodeId];
      if (!cur || cur.state !== "picking") return prev;
      return { ...prev, [nodeId]: { ...cur, destPath } };
    });
  }, []);

  const onCancelUpload = useCallback((nodeId: string) => {
    setUploadByNode((prev) => {
      const next = { ...prev };
      delete next[nodeId];
      return next;
    });
  }, []);

  const onConfirmUpload = useCallback(async (nodeId: string) => {
    const cur = uploadByNode[nodeId];
    if (!cur || cur.state !== "picking") return;
    const worker = vmWorkersRef.current.get(nodeId);
    if (!worker) {
      setUploadByNode((prev) => ({
        ...prev,
        [nodeId]: {
          state: "error",
          fileName: cur.fileName,
          destPath: cur.destPath,
          message: "Node worker is not available",
        },
      }));
      return;
    }

    const destPath = cur.destPath.trim();
    if (!destPath.startsWith("/") || destPath.includes("..")) {
      setUploadByNode((prev) => ({
        ...prev,
        [nodeId]: {
          state: "error",
          fileName: cur.fileName,
          destPath: cur.destPath,
          message: "Path must be absolute and must not contain ..",
        },
      }));
      return;
    }

    const transferId = `${nodeId}-${Date.now()}`;
    uploadPendingRef.current[nodeId] = {
      transferId,
      fileName: cur.fileName,
      destPath,
      file: cur.file,
    };
    setUploadByNode((prev) => ({
      ...prev,
      [nodeId]: {
        state: "uploading",
        fileName: cur.fileName,
        destPath,
        pct: 0,
      },
    }));

    try {
      const buffer = await cur.file.arrayBuffer();
      worker.postMessage(
        { type: "upload-file", transferId, path: destPath, data: buffer },
        [buffer],
      );
    } catch (err) {
      delete uploadPendingRef.current[nodeId];
      setUploadByNode((prev) => ({
        ...prev,
        [nodeId]: {
          state: "error",
          fileName: cur.fileName,
          destPath,
          message: err instanceof Error ? err.message : String(err),
        },
      }));
    }
  }, [uploadByNode]);

  const startConnectFrom = useCallback((id: string) => {
    setConnectSourceId((prev) => (prev === id ? null : id));
  }, []);

  const disconnectFlexEdge = useCallback(
    (edgeId: string) => {
      const edge = flexEdges.find((e) => e.id === edgeId);
      if (!edge?.data) return;

      const { vlanId, portIds } = edge.data;
      for (const portId of portIds) {
        // Removal releases the membership entirely: settings, learned MACs and
        // in-flight frames. A temporary outage uses linkUp instead.
        switchWorkerRef.current?.postMessage({
          type: "remove-link",
          portId,
          vlanId,
        } satisfies SwitchRequest);
        const assigned = (flexInterfaces[portId] ?? []).find((a) => a.edgeId === edgeId);
        if (assigned) {
          sendOrQueueCommand(portId, renderInterfaceRemoval(assigned));
        }
      }

      setFlexInterfaces((prev) => {
        const next = { ...prev };
        for (const portId of portIds) {
          if (next[portId]) {
            next[portId] = next[portId].filter((a) => a.edgeId !== edgeId);
          }
        }
        return next;
      });
      setFlexEdges((prev) => prev.filter((e) => e.id !== edgeId));
      setSelectedEdgeId((prev) => (prev === edgeId ? null : prev));
    },
    [flexEdges, flexInterfaces, sendOrQueueCommand],
  );

  const deleteFlexNode = useCallback(
    (nodeId: string) => {
      const attached = flexEdges.filter((e) => e.source === nodeId || e.target === nodeId);
      for (const e of attached) {
        disconnectFlexEdge(e.id);
      }
      const w = vmWorkersRef.current.get(nodeId);
      if (w) {
        w.postMessage({ type: "stop" });
        w.terminate();
        vmWorkersRef.current.delete(nodeId);
      }
      vmStatusRef.current.delete(nodeId);
      commandQueueRef.current?.forget(nodeId);
      pendingSerialRef.current.delete(nodeId);
      switchWorkerRef.current?.postMessage({ type: "detach-port", portId: nodeId });

      delete uploadPendingRef.current[nodeId];
      setUploadByNode((prev) => {
        const next = { ...prev };
        delete next[nodeId];
        return next;
      });
      setNodes((prev) => prev.filter((n) => n.id !== nodeId));
      setFlexLayoutNodes((prev) => prev.filter((n) => n.id !== nodeId));
      setActiveNodeId((prev) => (prev === nodeId ? null : prev));
      setConnectSourceId((prev) => (prev === nodeId ? null : prev));
    },
    [flexEdges, disconnectFlexEdge],
  );

  const deleteFlexSwitch = useCallback(
    (switchId: string) => {
      const attached = flexEdges.filter(
        (e) => e.source === switchId || e.target === switchId,
      );
      for (const e of attached) {
        disconnectFlexEdge(e.id);
      }
      setFlexLayoutNodes((prev) => prev.filter((n) => n.id !== switchId));
      setConnectSourceId((prev) => (prev === switchId ? null : prev));
    },
    [flexEdges, disconnectFlexEdge],
  );

  const spawnFlexTemplate = useCallback(
    (templateId: FlexNodeTemplateId, position?: { x: number; y: number }) => {
      const tpl = FLEX_NODE_TEMPLATES.find((t) => t.id === templateId);
      if (!tpl) return;

      const count = flexLayoutNodes.length;
      const pos = position ?? {
        x: 80 + (count % 4) * 230,
        y: 70 + Math.floor(count / 4) * 170,
      };

      if (tpl.kind === "switch") {
        const planned = planSwitchVlan(topologySnapshot());
        if (!planned.ok) {
          setTopologyError(planned.error);
          return;
        }
        setTopologyError(null);
        const vlanId = planned.value;
        reservePending({ switchVlan: vlanId });
        const swNum = nextSwitchNumRef.current++;
        const switchId = `sw-${swNum}`;
        const newNode: FlexFlowNode = {
          id: switchId,
          type: "switchNode",
          position: pos,
          data: {
            switchId,
            vlanId,
            connectedCount: 0,
            isConnectSource: false,
            isConnectMode: false,
            onStartConnect: startConnectFrom,
            onDeleteSwitch: deleteFlexSwitch,
          },
        };
        setFlexLayoutNodes((prev) => [...prev, newNode]);
        return;
      }

      const num = nextNodeNumRef.current++;
      const nodeId = `node-${num}`;
      bootConfiguredNode({
        id: nodeId,
        ip: "",
        initCommands: tpl.initCommands,
        impairment: { linkUp: false },
      });

      const newNode: FlexFlowNode = {
        id: nodeId,
        type: "vmNode",
        position: pos,
        data: {
          nodeId,
          templateId: tpl.id as Exclude<FlexNodeTemplateId, "switch">,
          status: "booting",
          upload: { state: "idle" },
          isActiveTerminal: false,
          showTelemetryPinned: showAllTelemetry,
          isConnectSource: false,
          isConnectMode: false,
          interfaces: [],
          onStartConnect: startConnectFrom,
          onDeleteNode: deleteFlexNode,
          onPickUploadFile,
          onChangeUploadPath,
          onConfirmUpload,
          onCancelUpload,
        },
      };
      setFlexLayoutNodes((prev) => [...prev, newNode]);
      setActiveNodeId(nodeId);
    },
    [
      flexLayoutNodes.length,
      topologySnapshot,
      reservePending,
      bootConfiguredNode,
      showAllTelemetry,
      startConnectFrom,
      deleteFlexNode,
      deleteFlexSwitch,
      onPickUploadFile,
      onChangeUploadPath,
      onConfirmUpload,
      onCancelUpload,
    ],
  );

  const wireFlexNodes = useCallback(
    (sourceId: string, targetId: string) => {
      setConnectSourceId(null);
      if (sourceId === targetId) return;

      const srcNode = flexLayoutNodes.find((n) => n.id === sourceId);
      const dstNode = flexLayoutNodes.find((n) => n.id === targetId);
      if (!srcNode || !dstNode) return;

      const duplicate = flexEdges.some(
        (e) =>
          (e.source === sourceId && e.target === targetId) ||
          (e.source === targetId && e.target === sourceId),
      );
      if (duplicate) return;

      if (srcNode.type === "switchNode" && dstNode.type === "switchNode") return;

      // Effects for one planned membership: guest commands and switch policy.
      const applyMember = (vmId: string, edgeId: string, assignment: SegmentAssignment) => {
        reservePending({ nodeId: vmId, assignment });
        sendOrQueueCommand(vmId, renderInterfaceCommand(assignment));
        switchWorkerRef.current?.postMessage({
          type: "set-impairment",
          portId: vmId,
          vlanId: assignment.vlanId,
          edgeId,
          config: { ...DEFAULT_IMPAIRMENT },
        } satisfies SwitchRequest);
      };

      if (
        (srcNode.type === "switchNode" && dstNode.type === "vmNode") ||
        (srcNode.type === "vmNode" && dstNode.type === "switchNode")
      ) {
        const swNode = srcNode.type === "switchNode" ? srcNode : dstNode;
        const vmNode = srcNode.type === "vmNode" ? srcNode : dstNode;
        if (swNode.type !== "switchNode" || vmNode.type !== "vmNode") return;
        // Plan fully before any UI, worker or shell mutation.
        const planned = planSwitchMember(topologySnapshot(), swNode.data.vlanId, vmNode.id);
        if (!planned.ok) {
          setTopologyError(planned.error);
          return;
        }
        setTopologyError(null);
        const vlanId = swNode.data.vlanId;
        const edgeId = `e-${vmNode.id}-${swNode.id}-${Date.now()}`;
        const assignment: NodeInterfaceAssignment = { edgeId, ...planned.value.assignment };
        applyMember(vmNode.id, edgeId, assignment);

        setFlexInterfaces((prev) => ({
          ...prev,
          [vmNode.id]: [...(prev[vmNode.id] ?? []), assignment],
        }));

        const newEdge: FlexFlowEdge = {
          id: edgeId,
          source: sourceId,
          target: targetId,
          label: `${assignment.iface} · VLAN ${vlanId}`,
          animated: true,
          data: {
            vlanId,
            portIds: [vmNode.id],
            ifaceLabel: assignment.iface,
            impairment: { ...DEFAULT_IMPAIRMENT },
            tapped: false,
          },
        };
        setFlexEdges((prev) => [...prev, newEdge]);
        setSelectedEdgeId(edgeId);
      } else {
        const planned = planDirectLink(topologySnapshot(), srcNode.id, dstNode.id);
        if (!planned.ok) {
          setTopologyError(planned.error);
          return;
        }
        setTopologyError(null);
        const { vlanId, members } = planned.value;
        const edgeId = `e-${srcNode.id}-${dstNode.id}-${Date.now()}`;
        const srcAssign: NodeInterfaceAssignment = { edgeId, ...members[0].assignment };
        const dstAssign: NodeInterfaceAssignment = { edgeId, ...members[1].assignment };
        applyMember(srcNode.id, edgeId, srcAssign);
        applyMember(dstNode.id, edgeId, dstAssign);

        setFlexInterfaces((prev) => ({
          ...prev,
          [srcNode.id]: [...(prev[srcNode.id] ?? []), srcAssign],
          [dstNode.id]: [...(prev[dstNode.id] ?? []), dstAssign],
        }));

        const newEdge: FlexFlowEdge = {
          id: edgeId,
          source: srcNode.id,
          target: dstNode.id,
          label: `${srcAssign.iface} ↔ ${dstAssign.iface} · VLAN ${vlanId}`,
          animated: true,
          data: {
            vlanId,
            portIds: [srcNode.id, dstNode.id],
            ifaceLabel: `${srcAssign.iface} ↔ ${dstAssign.iface}`,
            impairment: { ...DEFAULT_IMPAIRMENT },
            tapped: false,
          },
        };
        setFlexEdges((prev) => [...prev, newEdge]);
        setSelectedEdgeId(edgeId);
      }
    },
    [flexLayoutNodes, flexEdges, topologySnapshot, reservePending, sendOrQueueCommand],
  );

  const changeFlexEdgeImpairment = useCallback(
    (edgeId: string, patch: Partial<LinkImpairment>) => {
      setFlexEdges((prev) =>
        prev.map((edge) => {
          if (edge.id !== edgeId || !edge.data) return edge;
          const nextImp = { ...edge.data.impairment, ...patch };
          for (const portId of edge.data.portIds) {
            switchWorkerRef.current?.postMessage({
              type: "set-impairment",
              portId,
              vlanId: edge.data.vlanId,
              edgeId: edge.id,
              config: nextImp,
            } satisfies SwitchRequest);
          }
          return {
            ...edge,
            animated: nextImp.linkUp,
            data: { ...edge.data, impairment: nextImp },
          };
        }),
      );
    },
    [],
  );

  const toggleFlexEdgeTap = useCallback((edgeId: string) => {
    setFlexEdges((prev) =>
      prev.map((edge) => {
        if (!edge.data) return edge;
        if (edge.id === edgeId) {
          return { ...edge, data: { ...edge.data, tapped: !edge.data.tapped } };
        }
        return edge.data.tapped ? { ...edge, data: { ...edge.data, tapped: false } } : edge;
      }),
    );
  }, []);

  const flexRenderNodes: FlexFlowNode[] = useMemo(() => {
    return flexLayoutNodes.map((fn) => {
      if (fn.type === "switchNode") {
        const connectedCount = flexEdges.filter(
          (e) => e.source === fn.id || e.target === fn.id,
        ).length;
        return {
          ...fn,
          data: {
            ...fn.data,
            connectedCount,
            isConnectSource: connectSourceId === fn.id,
            isConnectMode: connectSourceId !== null,
            onStartConnect: startConnectFrom,
            onDeleteSwitch: deleteFlexSwitch,
          },
        };
      }
      const managed = nodes.find((n) => n.id === fn.id);
      return {
        ...fn,
        data: {
          ...fn.data,
          status: managed?.status ?? fn.data.status,
          bootMs: managed?.bootMs,
          error: managed?.error,
          telemetry: managed?.telemetry,
          upload: uploadByNode[fn.id] ?? { state: "idle" },
          isActiveTerminal: activeNodeId === fn.id,
          showTelemetryPinned: showAllTelemetry,
          isConnectSource: connectSourceId === fn.id,
          isConnectMode: connectSourceId !== null,
          interfaces: flexInterfaces[fn.id] ?? [],
          onStartConnect: startConnectFrom,
          onDeleteNode: deleteFlexNode,
          onPickUploadFile,
          onChangeUploadPath,
          onConfirmUpload,
          onCancelUpload,
        },
      };
    });
  }, [
    flexLayoutNodes,
    flexEdges,
    nodes,
    activeNodeId,
    showAllTelemetry,
    connectSourceId,
    flexInterfaces,
    uploadByNode,
    startConnectFrom,
    deleteFlexNode,
    deleteFlexSwitch,
    onPickUploadFile,
    onChangeUploadPath,
    onConfirmUpload,
    onCancelUpload,
  ]);

  const activeTapFilter: TapFilter | null = useMemo(() => {
    const tappedEdge = flexEdges.find((e) => e.data?.tapped);
    if (!tappedEdge?.data) return null;
    return {
      label: `${tappedEdge.source} ↔ ${tappedEdge.target} (VLAN ${tappedEdge.data.vlanId})`,
      edgeId: tappedEdge.id,
      vlanId: tappedEdge.data.vlanId,
    };
  }, [flexEdges]);

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="dot" />
          <strong>Reprobox</strong>
          <span className="badge">x86_64 · v64</span>
          <span className={`status-pill ${online ? "status-ready" : "status-offline"}`}>
            {online ? "Online" : "Offline Mode"}
          </span>
          {opfsState.status === "syncing" && (
            <span className="status-pill">
              {opfsState.detail} ({opfsState.pct}%)
            </span>
          )}
          {opfsState.status === "ready" && (
            <span className="status-pill status-ready">OPFS Cached</span>
          )}
          {opfsState.status === "ready" && opfsState.updateError && (
            <span className="status-pill status-offline" role="status" title={opfsState.updateError}>
              Image update failed, using the previous version. Reload to retry.
            </span>
          )}
          {opfsState.status === "error" && (
            <span className="status-pill status-error" title={opfsState.message}>
              OPFS Error: {opfsState.message}
            </span>
          )}
        </div>

        <div className="controls">
          <div className="mode-toggle" role="tablist" aria-label="Workspace mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "challenges"}
              className={`mode-btn ${mode === "challenges" ? "active" : ""}`}
              onClick={() => handleSwitchMode("challenges")}
            >
              Challenges
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "sandbox"}
              className={`mode-btn ${mode === "sandbox" ? "active" : ""}`}
              onClick={() => handleSwitchMode("sandbox")}
            >
              Sandbox
            </button>
          </div>
          {mode === "sandbox" && (
            <button
              type="button"
              className="btn-secondary"
              disabled={
                !activeNode ||
                activeNode.status !== "ready" ||
                uploadByNode[activeNode.id]?.state === "uploading"
              }
              onClick={resetActiveNode}
            >
              Reset Snapshot
            </button>
          )}
        </div>
      </header>

      {mode === "challenges" ? (
        <ChallengeWorkspace
          challenges={CHALLENGES}
          activeChallenge={activeChallenge}
          solvedIds={solvedIds}
          opfsReady={opfsState.status === "ready"}
          nodes={nodes}
          activeNodeId={activeNodeId}
          provisionState={challengeProvisionState}
          provisionDetail={challengeProvisionDetail}
          packets={packets}
          keylogCount={keylogCount}
          onSelectChallenge={(c) => void startChallenge(c)}
          onExitChallenge={exitChallenge}
          onResetChallenge={resetChallenge}
          onSelectNode={(id) => setActiveNodeId(id)}
          onSolved={handleSolveChallenge}
          onRegisterWriter={registerWriter}
          onTerminalInput={handleTerminalInput}
          onTerminalResize={handleTerminalResize}
          onExportPcapng={() =>
            switchWorkerRef.current?.postMessage({ type: "export-pcapng" })
          }
          onClearCapture={() =>
            switchWorkerRef.current?.postMessage({ type: "clear-capture" })
          }
        />
      ) : (
        <div className="flex-workspace">
        <div className="flex-main">
          {topologyError && (
            <div className="status-pill status-error" role="alert">
              {topologyError}{" "}
              <button type="button" className="btn-secondary" onClick={() => setTopologyError(null)}>
                Dismiss
              </button>
            </div>
          )}
          <FlexCanvas
            nodes={flexRenderNodes}
            edges={flexEdges}
            opfsReady={opfsState.status === "ready"}
            showAllTelemetry={showAllTelemetry}
            connectSourceId={connectSourceId}
            selectedEdgeId={selectedEdgeId}
            onNodesChange={handleFlexNodesChange}
            onEdgesChange={handleFlexEdgesChange}
            onSpawnTemplate={spawnFlexTemplate}
            onToggleAllTelemetry={() => setShowAllTelemetry((v) => !v)}
            onCancelConnect={() => setConnectSourceId(null)}
            onWireNodes={wireFlexNodes}
            onNodeClickFocus={(nodeId) => setActiveNodeId(nodeId)}
            onSelectEdge={(edgeId) => setSelectedEdgeId(edgeId)}
            onChangeEdgeImpairment={changeFlexEdgeImpairment}
            onToggleEdgeTap={toggleFlexEdgeTap}
            onDisconnectEdge={disconnectFlexEdge}
          />

          <section className="terminal-pane flex-terminal-dock">
            <div className="node-tabs">
              {nodes.length === 0 && (
                <span className="muted">
                  {opfsState.status === "ready"
                    ? "Spawn nodes from the palette above, wire them to a Virtual L2 Switch, and click any node to open its ttyS0 terminal."
                    : "Waiting for OPFS image sync..."}
                </span>
              )}
              {nodes.map((node) => (
                <button
                  key={node.id}
                  type="button"
                  className={`node-tab ${node.id === activeNodeId ? "active" : ""}`}
                  title={node.error}
                  onClick={() => setActiveNodeId(node.id)}
                >
                  <span className={`state-dot state-${node.status}`} />
                  <span>{node.id}</span>
                  <span className="tab-meta">
                    {node.status === "ready" && node.bootMs !== undefined
                      ? `${node.bootMs}ms`
                      : node.status}
                  </span>
                  {node.telemetry && (
                    <span className="tab-telemetry">
                      CPU {node.telemetry.cpu}% · {node.telemetry.memUsedMb}/
                      {node.telemetry.memTotalMb}MB
                    </span>
                  )}
                </button>
              ))}
            </div>

            <div className="terminal-stack">
              {nodes.map((node) => (
                <div
                  key={node.id}
                  className="terminal-slot"
                  style={{ display: node.id === activeNodeId ? "block" : "none" }}
                >
                  <TerminalPane
                    nodeId={node.id}
                    onRegisterWriter={registerWriter}
                    onInput={handleTerminalInput}
                    onResize={handleTerminalResize}
                  />
                </div>
              ))}
            </div>
          </section>
        </div>

        <PacketInspector
          packets={packets}
          keylogCount={keylogCount}
          tapFilter={activeTapFilter}
          onClearTapFilter={() =>
            setFlexEdges((prev) =>
              prev.map((e) =>
                e.data?.tapped ? { ...e, data: { ...e.data, tapped: false } } : e,
              ),
            )
          }
          onExportPcapng={() =>
            switchWorkerRef.current?.postMessage({ type: "export-pcapng" })
          }
          onClearCapture={() =>
            switchWorkerRef.current?.postMessage({ type: "clear-capture" })
          }
        />
      </div>
      )}
    </div>
  );
}
