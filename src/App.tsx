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
  FLEX_NODE_TEMPLATES,
  type FlexFlowEdge,
  type FlexFlowNode,
  type FlexNodeTemplateId,
  type NodeInterfaceAssignment,
  type NodeUploadStatus,
} from "./flex/types.ts";
import type { PacketSummary } from "./lib/packet-dissector.ts";
import { MAX_UPLOAD_BYTES } from "./lib/upload-frame.ts";
import type { LinkImpairment, SwitchEvent } from "./workers/l2-switch.ts";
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
    | { status: "ready"; cachedArtifacts: string[] }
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
  const pendingCommandsRef = useRef<Map<string, string[]>>(new Map());
  const termWritersRef = useRef<Map<string, (data: Uint8Array) => void>>(new Map());
  const pendingSerialRef = useRef<Map<string, Uint8Array[]>>(new Map());
  const nextNodeNumRef = useRef(1);
  const nextSwitchNumRef = useRef(1);
  const nextP2pVlanRef = useRef(100);

  const [mode, setMode] = useState<"challenges" | "sandbox">("challenges");
  const [activeChallengeId, setActiveChallengeId] = useState<string | null>(null);
  const [challengeProvisionState, setChallengeProvisionState] = useState<
    "idle" | "booting" | "uploading" | "configuring" | "ready" | "error"
  >("idle");
  const [challengeProvisionDetail, setChallengeProvisionDetail] = useState("");
  const [solvedIds, setSolvedIds] = useState<Set<string>>(() => loadSolvedIds());

  const challengeRunIdRef = useRef(0);
  const nodeReadyResolversRef = useRef<Map<string, () => void>>(new Map());
  const challengeUploadResolversRef = useRef<
    Map<string, { resolve: () => void; reject: (err: Error) => void }>
  >(new Map());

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
      } else if (msg.type === "pcapng-ready") {
        const blob = new Blob([msg.buffer], { type: "application/octet-stream" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `net-jvm-lab-${Date.now()}.pcapng`;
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
        setOpfsState({ status: "ready", cachedArtifacts: msg.cachedArtifacts });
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

  const sendOrQueueCommand = useCallback((nodeId: string, cmd: string) => {
    const status = vmStatusRef.current.get(nodeId);
    const worker = vmWorkersRef.current.get(nodeId);
    if (status === "ready" && worker) {
      worker.postMessage({ type: "serial0-input", data: `${cmd}\n` });
    } else {
      const q = pendingCommandsRef.current.get(nodeId) ?? [];
      q.push(cmd);
      pendingCommandsRef.current.set(nodeId, q);
    }
  }, []);

  const bootConfiguredNode = useCallback((spec: BootNodeSpec) => {
    const sw = switchWorkerRef.current;
    if (!sw) return;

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

    worker.onmessage = (ev: MessageEvent<VmNodeEvent>) => {
      const msg = ev.data;
      if (msg.type === "ready") {
        vmStatusRef.current.set(msg.nodeId, "ready");
        setNodes((prev) =>
          prev.map((n) =>
            n.id === msg.nodeId ? { ...n, status: "ready", bootMs: msg.bootMs } : n,
          ),
        );
        const readyResolver = nodeReadyResolversRef.current.get(msg.nodeId);
        if (readyResolver) {
          nodeReadyResolversRef.current.delete(msg.nodeId);
          readyResolver();
        }
        const queued = pendingCommandsRef.current.get(msg.nodeId);
        if (queued && queued.length > 0) {
          pendingCommandsRef.current.delete(msg.nodeId);
          setTimeout(() => {
            vmWorkersRef.current.get(msg.nodeId)?.postMessage({
              type: "serial0-input",
              data: `${queued.join(" && ")}\n`,
            });
          }, 250);
        }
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
        const challengeUpload = challengeUploadResolversRef.current.get(msg.transferId);
        if (challengeUpload) {
          challengeUploadResolversRef.current.delete(msg.transferId);
          challengeUpload.resolve();
          return;
        }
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
        const challengeUpload = challengeUploadResolversRef.current.get(msg.transferId);
        if (challengeUpload) {
          challengeUploadResolversRef.current.delete(msg.transferId);
          challengeUpload.reject(new Error(msg.message));
          return;
        }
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

    worker.postMessage(
      {
        type: "boot",
        nodeId: spec.id,
        hostname: spec.id,
        initCommands: spec.initCommands,
        switchPort: channel.port2,
      },
      [channel.port2],
    );
  }, []);

  const resetActiveNode = useCallback(() => {
    if (!activeNodeId) return;
    const node = nodes.find((n) => n.id === activeNodeId);
    if (!node) return;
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
      initCommands: [`hostname ${node.id}`, ...node.initCommands],
    });
  }, [activeNodeId, nodes]);

  const activeNode = nodes.find((n) => n.id === activeNodeId) ?? null;

  const teardownAllNodes = useCallback(() => {
    challengeRunIdRef.current++;
    for (const pending of challengeUploadResolversRef.current.values()) {
      pending.reject(new Error("Lab reset"));
    }
    challengeUploadResolversRef.current.clear();
    nodeReadyResolversRef.current.clear();

    for (const [id, worker] of vmWorkersRef.current.entries()) {
      worker.postMessage({ type: "stop" });
      worker.terminate();
      switchWorkerRef.current?.postMessage({ type: "detach-port", portId: id });
    }
    vmWorkersRef.current.clear();
    vmStatusRef.current.clear();
    pendingCommandsRef.current.clear();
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
    switchWorkerRef.current?.postMessage({ type: "clear-capture" });
  }, []);

  const startChallenge = useCallback(
    async (challenge: ResolvedChallengeScenario) => {
      teardownAllNodes();
      const runId = challengeRunIdRef.current;

      setActiveChallengeId(challenge.id);
      setChallengeProvisionState("booting");
      setChallengeProvisionDetail(`Booting ${challenge.nodes.length} node(s)...`);
      setActiveNodeId(challenge.defaultNodeId);

      const waitForNodeReady = (nodeId: string) =>
        new Promise<void>((resolve) => {
          if (vmStatusRef.current.get(nodeId) === "ready") {
            resolve();
            return;
          }
          nodeReadyResolversRef.current.set(nodeId, resolve);
        });

      const uploadChallengeAsset = async (
        nodeId: string,
        assetName: string,
        destPath: string,
      ) => {
        const url = challenge.assetUrls[assetName];
        if (!url) {
          throw new Error(`Missing bundled asset "${assetName}" for ${challenge.id}`);
        }
        const res = await fetch(url);
        if (!res.ok) {
          throw new Error(`Failed to fetch asset ${assetName}: HTTP ${res.status}`);
        }
        const buffer = await res.arrayBuffer();
        const worker = vmWorkersRef.current.get(nodeId);
        if (!worker) {
          throw new Error(`Worker for node ${nodeId} is not available`);
        }

        const transferId = `chg-${runId}-${nodeId}-${assetName}-${Date.now()}`;
        await new Promise<void>((resolve, reject) => {
          challengeUploadResolversRef.current.set(transferId, { resolve, reject });
          worker.postMessage(
            { type: "upload-file", transferId, path: destPath, data: buffer },
            [buffer],
          );
        });
      };

      const readyPromises = challenge.nodes.map((nodeSpec) => {
        const readyPromise = waitForNodeReady(nodeSpec.id);
        const ipCmd =
          nodeSpec.vlanId === 1
            ? `ip addr replace ${nodeSpec.ip} dev eth0 && ip link set eth0 up`
            : `ip link add link eth0 name eth0.${nodeSpec.vlanId} type vlan id ${nodeSpec.vlanId} 2>/dev/null || true; ip link set eth0.${nodeSpec.vlanId} up && ip addr replace ${nodeSpec.ip} dev eth0.${nodeSpec.vlanId}`;

        bootConfiguredNode({
          id: nodeSpec.id,
          ip: nodeSpec.ip,
          initCommands: [ipCmd],
          impairment: { linkUp: true, ...nodeSpec.impairment },
        });
        return { nodeSpec, readyPromise };
      });

      try {
        await Promise.all(
          readyPromises.map(async ({ nodeSpec, readyPromise }) => {
            await readyPromise;
            if (challengeRunIdRef.current !== runId) return;

            // Give guest init a brief beat before pushing uart3 uploads & setup commands
            await new Promise((r) => setTimeout(r, 300));
            if (challengeRunIdRef.current !== runId) return;

            const uploads = nodeSpec.uploads ?? [];
            if (uploads.length > 0) {
              setChallengeProvisionState("uploading");
              for (const u of uploads) {
                if (challengeRunIdRef.current !== runId) return;
                setChallengeProvisionDetail(`Uploading ${u.asset} → ${nodeSpec.id}...`);
                await uploadChallengeAsset(nodeSpec.id, u.asset, u.destPath);
              }
            }

            if (challengeRunIdRef.current !== runId) return;
            const setupCmds = nodeSpec.setupCommands ?? [];
            if (setupCmds.length > 0) {
              setChallengeProvisionState("configuring");
              setChallengeProvisionDetail(`Configuring ${nodeSpec.id}...`);
              vmWorkersRef.current.get(nodeSpec.id)?.postMessage({
                type: "serial0-input",
                data: `${setupCmds.join(" && ")} && clear\n`,
              });
            } else {
              vmWorkersRef.current.get(nodeSpec.id)?.postMessage({
                type: "serial0-input",
                data: `clear\n`,
              });
            }
          }),
        );

        if (challengeRunIdRef.current === runId) {
          setChallengeProvisionState("ready");
          setChallengeProvisionDetail("");
        }
      } catch (err) {
        if (challengeRunIdRef.current === runId) {
          setChallengeProvisionState("error");
          setChallengeProvisionDetail(
            err instanceof Error ? err.message : String(err),
          );
        }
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
      if (nextMode === mode) return;
      teardownAllNodes();
      setActiveChallengeId(null);
      setChallengeProvisionState("idle");
      setChallengeProvisionDetail("");
      setMode(nextMode);
    },
    [mode, teardownAllNodes],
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
        switchWorkerRef.current?.postMessage({
          type: "set-impairment",
          portId,
          vlanId,
          config: { linkUp: false },
        });
        const assigned = (flexInterfaces[portId] ?? []).find((a) => a.edgeId === edgeId);
        if (assigned) {
          if (assigned.iface.startsWith("eth0.")) {
            sendOrQueueCommand(portId, `ip link del ${assigned.iface} 2>/dev/null || true`);
          } else {
            sendOrQueueCommand(portId, `ip addr flush dev eth0 2>/dev/null || true`);
          }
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
      pendingCommandsRef.current.delete(nodeId);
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
        const swNum = nextSwitchNumRef.current++;
        const switchId = `sw-${swNum}`;
        const vlanId = swNum === 1 ? 1 : swNum * 10;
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

      const configureVmIface = (
        vmId: string,
        vlanId: number,
        existingIfaces: NodeInterfaceAssignment[],
      ): NodeInterfaceAssignment => {
        const hasEth0 = existingIfaces.some((i) => i.iface === "eth0");
        const iface = vlanId === 1 && !hasEth0 ? "eth0" : `eth0.${vlanId}`;
        const numMatch = vmId.match(/(\d+)$/);
        const hostOctet = numMatch ? ((Number(numMatch[1]) - 1) % 250) + 1 : 10;
        const ip = `10.0.${vlanId}.${hostOctet}/24`;

        if (iface === "eth0") {
          sendOrQueueCommand(vmId, `ip addr replace ${ip} dev eth0 && ip link set eth0 up`);
        } else {
          sendOrQueueCommand(
            vmId,
            `ip link add link eth0 name ${iface} type vlan id ${vlanId} 2>/dev/null || true; ip link set ${iface} up && ip addr replace ${ip} dev ${iface}`,
          );
        }

        switchWorkerRef.current?.postMessage({
          type: "set-impairment",
          portId: vmId,
          vlanId,
          config: { linkUp: true },
        });

        return { edgeId: "", iface, ip, vlanId };
      };

      if (
        (srcNode.type === "switchNode" && dstNode.type === "vmNode") ||
        (srcNode.type === "vmNode" && dstNode.type === "switchNode")
      ) {
        const swNode = srcNode.type === "switchNode" ? srcNode : dstNode;
        const vmNode = srcNode.type === "vmNode" ? srcNode : dstNode;
        if (swNode.type !== "switchNode" || vmNode.type !== "vmNode") return;
        const vlanId = swNode.data.vlanId;
        const edgeId = `e-${vmNode.id}-${swNode.id}-${Date.now()}`;
        const existing = flexInterfaces[vmNode.id] ?? [];
        const assignment = configureVmIface(vmNode.id, vlanId, existing);
        assignment.edgeId = edgeId;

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
        const srcExisting = flexInterfaces[srcNode.id] ?? [];
        const dstExisting = flexInterfaces[dstNode.id] ?? [];
        const bothEth0Free =
          !srcExisting.some((i) => i.iface === "eth0") &&
          !dstExisting.some((i) => i.iface === "eth0");
        const vlanId = bothEth0Free ? 1 : nextP2pVlanRef.current++;
        const edgeId = `e-${srcNode.id}-${dstNode.id}-${Date.now()}`;

        const srcAssign = configureVmIface(srcNode.id, vlanId, srcExisting);
        srcAssign.edgeId = edgeId;
        const dstAssign = configureVmIface(dstNode.id, vlanId, dstExisting);
        dstAssign.edgeId = edgeId;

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
    [flexLayoutNodes, flexEdges, flexInterfaces, sendOrQueueCommand],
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
              config: nextImp,
            });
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
      vlanId: tappedEdge.data.vlanId,
      portIds: tappedEdge.data.portIds,
    };
  }, [flexEdges]);

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="dot" />
          <strong>net-jvm-lab</strong>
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
              disabled={!activeNode}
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
