import { useCallback, useEffect, useRef, type DragEvent } from "react";
import {
  Background,
  ConnectionMode,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type OnEdgesChange,
  type OnNodesChange,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  FLEX_NODE_TEMPLATES,
  type FlexFlowEdge,
  type FlexFlowNode,
  type FlexNodeTemplateId,
} from "../flex/types.ts";
import type { LinkImpairment } from "../workers/l2-switch.ts";
import { FlexSwitchNode, FlexVmNode } from "./FlexNodes.tsx";

const nodeTypes = {
  vmNode: FlexVmNode,
  switchNode: FlexSwitchNode,
};

interface FlexCanvasProps {
  nodes: FlexFlowNode[];
  edges: FlexFlowEdge[];
  opfsReady: boolean;
  showAllTelemetry: boolean;
  connectSourceId: string | null;
  selectedEdgeId: string | null;
  onNodesChange: OnNodesChange<FlexFlowNode>;
  onEdgesChange: OnEdgesChange<FlexFlowEdge>;
  onSpawnTemplate: (templateId: FlexNodeTemplateId, position?: { x: number; y: number }) => void;
  onToggleAllTelemetry: () => void;
  onCancelConnect: () => void;
  onWireNodes: (sourceId: string, targetId: string) => void;
  onNodeClickFocus: (nodeId: string) => void;
  onSelectEdge: (edgeId: string | null) => void;
  onChangeEdgeImpairment: (edgeId: string, patch: Partial<LinkImpairment>) => void;
  onToggleEdgeTap: (edgeId: string) => void;
  onDisconnectEdge: (edgeId: string) => void;
}

function FlexCanvasInner({
  nodes,
  edges,
  opfsReady,
  showAllTelemetry,
  connectSourceId,
  selectedEdgeId,
  onNodesChange,
  onEdgesChange,
  onSpawnTemplate,
  onToggleAllTelemetry,
  onCancelConnect,
  onWireNodes,
  onNodeClickFocus,
  onSelectEdge,
  onChangeEdgeImpairment,
  onToggleEdgeTap,
  onDisconnectEdge,
}: FlexCanvasProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const { screenToFlowPosition } = useReactFlow<FlexFlowNode, FlexFlowEdge>();

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && connectSourceId) {
        onCancelConnect();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [connectSourceId, onCancelConnect]);

  const handleConnect = useCallback(
    (conn: Connection) => {
      if (!conn.source || !conn.target || conn.source === conn.target) return;
      onWireNodes(conn.source, conn.target);
    },
    [onWireNodes],
  );

  const handleDragStart = (e: DragEvent<HTMLButtonElement>, templateId: FlexNodeTemplateId) => {
    e.dataTransfer.setData("application/reprobox-template", templateId);
    e.dataTransfer.effectAllowed = "copy";
  };

  const handleDragOver = useCallback((e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }, []);

  const handleDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      const tpl = e.dataTransfer.getData("application/reprobox-template") as FlexNodeTemplateId;
      if (!tpl) return;
      if (!opfsReady && tpl !== "switch") return;
      const position = screenToFlowPosition({ x: e.clientX, y: e.clientY });
      onSpawnTemplate(tpl, position);
    },
    [opfsReady, screenToFlowPosition, onSpawnTemplate],
  );

  const selectedEdge = edges.find((e) => e.id === selectedEdgeId) ?? null;

  return (
    <div className="flex-canvas-shell">
      <div
        className="flex-palette-bar"
        role="toolbar"
        aria-label="Topology node spawner and canvas controls"
      >
        <div className="flex-palette-group" role="group" aria-label="Node templates">
          <span className="palette-label">Spawn (click or drag):</span>
          {FLEX_NODE_TEMPLATES.map((tpl) => {
            const disabled = !opfsReady && tpl.kind === "vm";
            return (
              <button
                key={tpl.id}
                type="button"
                className={`btn-palette tpl-btn-${tpl.id}`}
                draggable={!disabled}
                disabled={disabled}
                title={tpl.description}
                onDragStart={(e) => handleDragStart(e, tpl.id)}
                onClick={() => onSpawnTemplate(tpl.id)}
              >
                + {tpl.label}
              </button>
            );
          })}
        </div>

        <span role="separator" aria-orientation="vertical" className="toolbar-sep" />

        <div className="flex-palette-group" role="group" aria-label="Canvas overlays">
          <button
            type="button"
            className="btn-secondary btn-telemetry-toggle"
            aria-pressed={showAllTelemetry}
            onClick={onToggleAllTelemetry}
          >
            {showAllTelemetry ? "Hide Telemetry" : "Show Telemetry"}
          </button>
        </div>
      </div>

      {connectSourceId && (
        <div className="connect-banner" role="status">
          <span>
            Wiring from <strong>{connectSourceId}</strong> — click a target node or L2 switch to
            connect
          </span>
          <button type="button" className="btn-secondary" onClick={onCancelConnect}>
            Cancel (Esc)
          </button>
        </div>
      )}

      <div className="flex-flow-wrap" ref={wrapperRef} onDragOver={handleDragOver} onDrop={handleDrop}>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          className="dark"
          connectionMode={ConnectionMode.Loose}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={handleConnect}
          onNodeClick={(_e, node) => {
            if (connectSourceId) {
              if (node.id !== connectSourceId) {
                onWireNodes(connectSourceId, node.id);
              }
              return;
            }
            if (node.type === "vmNode") {
              onNodeClickFocus(node.id);
            }
            onSelectEdge(null);
          }}
          onEdgeClick={(_e, edge) => {
            onSelectEdge(edge.id);
          }}
          onPaneClick={() => {
            onSelectEdge(null);
          }}
          fitView
          deleteKeyCode={null}
        >
          <Background gap={18} size={1} color="#21262d" />
          <Controls />
          <MiniMap
            pannable
            zoomable
            nodeColor={(n) => (n.type === "switchNode" ? "#a371f7" : "#388bfd")}
            maskColor="rgba(13, 17, 23, 0.72)"
          />
        </ReactFlow>
      </div>

      {selectedEdge && selectedEdge.data && (
        <div className="link-inspector-bar" role="region" aria-label="Selected link controls">
          <div className="link-inspector-title">
            <strong>
              {selectedEdge.source} &harr; {selectedEdge.target}
            </strong>
            <span className="pill">VLAN {selectedEdge.data.vlanId}</span>
            <span className="pill">{selectedEdge.data.ifaceLabel}</span>
          </div>

          <div className="link-inspector-controls">
            <button
              type="button"
              className="btn-secondary"
              aria-pressed={selectedEdge.data.tapped}
              onClick={() => onToggleEdgeTap(selectedEdge.id)}
            >
              {selectedEdge.data.tapped ? "Tap Active" : "Tap Link"}
            </button>

            <label className="check-label">
              <input
                type="checkbox"
                checked={selectedEdge.data.impairment.linkUp}
                onChange={(e) =>
                  onChangeEdgeImpairment(selectedEdge.id, { linkUp: e.target.checked })
                }
              />
              Link Up
            </label>

            <label className="range-label">
              Latency ({selectedEdge.data.impairment.latencyMs}ms)
              <input
                type="range"
                min={0}
                max={1000}
                step={5}
                value={selectedEdge.data.impairment.latencyMs}
                onChange={(e) =>
                  onChangeEdgeImpairment(selectedEdge.id, {
                    latencyMs: Number(e.target.value),
                  })
                }
              />
            </label>

            <label className="range-label">
              Jitter ({selectedEdge.data.impairment.jitterMs}ms)
              <input
                type="range"
                min={0}
                max={300}
                step={5}
                value={selectedEdge.data.impairment.jitterMs}
                onChange={(e) =>
                  onChangeEdgeImpairment(selectedEdge.id, {
                    jitterMs: Number(e.target.value),
                  })
                }
              />
            </label>

            <label className="range-label">
              Drop ({selectedEdge.data.impairment.dropPct}%)
              <input
                type="range"
                min={0}
                max={100}
                step={1}
                value={selectedEdge.data.impairment.dropPct}
                onChange={(e) =>
                  onChangeEdgeImpairment(selectedEdge.id, {
                    dropPct: Number(e.target.value),
                  })
                }
              />
            </label>

            <label className="num-label">
              MTU
              <input
                type="number"
                min={0}
                max={9000}
                value={selectedEdge.data.impairment.mtuClamp}
                onChange={(e) =>
                  onChangeEdgeImpairment(selectedEdge.id, {
                    mtuClamp: Math.max(0, Number(e.target.value) || 0),
                  })
                }
              />
            </label>

            <button
              type="button"
              className="btn-danger-sm"
              onClick={() => onDisconnectEdge(selectedEdge.id)}
            >
              Disconnect
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function FlexCanvas(props: FlexCanvasProps) {
  return (
    <ReactFlowProvider>
      <FlexCanvasInner {...props} />
    </ReactFlowProvider>
  );
}
