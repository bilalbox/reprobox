import { useId, useRef, useState } from "react";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import type { FlexSwitchNodeData, FlexVmNodeData } from "../flex/types.ts";

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

const TEMPLATE_LABELS: Record<FlexVmNodeData["templateId"], string> = {
  linux: "LINUX",
  jvm: "JVM 21",
  nginx: "NGINX",
};

export function FlexVmNode({ data }: NodeProps<Node<FlexVmNodeData, "vmNode">>) {
  const [hovered, setHovered] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pathId = useId();
  const showOverlay = hovered || data.showTelemetryPinned;
  const upload = data.upload;
  const canUpload = data.status === "ready" && upload.state !== "uploading";

  const activeIps =
    data.telemetry?.ips ||
    data.interfaces.map((i) => `${i.iface}=${i.ip}`).join(", ") ||
    "unwired";

  return (
    <div
      className={[
        "flex-node",
        "flex-vm-node",
        `tpl-${data.templateId}`,
        data.isActiveTerminal ? "is-active-term" : "",
        data.isConnectSource ? "is-connect-src" : "",
        data.isConnectMode && !data.isConnectSource ? "is-connect-target" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <Handle type="target" position={Position.Left} id="left" />
      <Handle type="source" position={Position.Right} id="right" />
      <Handle type="target" position={Position.Top} id="top" />
      <Handle type="source" position={Position.Bottom} id="bottom" />

      <div className="flex-node-head">
        <span className={`state-dot state-${data.status}`} />
        <span className="flex-tpl-badge">{TEMPLATE_LABELS[data.templateId]}</span>
        <strong className="flex-node-title">{data.nodeId}</strong>
        <span className="flex-node-boot">
          {data.status === "ready" && data.bootMs !== undefined
            ? `${data.bootMs}ms`
            : data.status}
        </span>
      </div>

      <div className="flex-node-ifaces">
        {data.interfaces.length === 0 ? (
          <span className="flex-iface-empty">No links wired</span>
        ) : (
          data.interfaces.map((item) => (
            <span key={item.edgeId} className="flex-iface-pill" title={`VLAN ${item.vlanId}`}>
              {item.iface} · {item.ip}
            </span>
          ))
        )}
      </div>

      <div className="flex-node-actions">
        <button
          type="button"
          className={`btn-node-action ${data.isConnectSource ? "is-armed" : ""}`}
          onClick={(e) => {
            e.stopPropagation();
            data.onStartConnect(data.nodeId);
          }}
        >
          {data.isConnectSource
            ? "Connecting..."
            : data.isConnectMode
              ? "Wire Here"
              : "Connect"}
        </button>
        <button
          type="button"
          className="btn-node-action"
          disabled={!canUpload}
          title="Upload a file into this node's filesystem (lost on Reset Snapshot)"
          onClick={(e) => {
            e.stopPropagation();
            fileInputRef.current?.click();
          }}
        >
          Upload
        </button>
        <input
          ref={fileInputRef}
          type="file"
          className="visually-hidden"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) data.onPickUploadFile(data.nodeId, file);
          }}
        />
        <button
          type="button"
          className="btn-node-remove"
          aria-label={`Remove ${data.nodeId}`}
          title={`Remove ${data.nodeId}`}
          onClick={(e) => {
            e.stopPropagation();
            data.onDeleteNode(data.nodeId);
          }}
        >
          ×
        </button>
      </div>

      {upload.state === "picking" && (
        <form
          className="upload-panel"
          aria-label={`Upload to ${data.nodeId}`}
          onClick={(e) => e.stopPropagation()}
          onSubmit={(e) => {
            e.preventDefault();
            data.onConfirmUpload(data.nodeId);
          }}
        >
          <div className="upload-file-name mono" title={upload.fileName}>
            {upload.fileName}
          </div>
          <label className="upload-path-label" htmlFor={pathId}>
            Guest path
          </label>
          <input
            id={pathId}
            name="destPath"
            className="upload-path-input mono"
            value={upload.destPath}
            onChange={(e) => data.onChangeUploadPath(data.nodeId, e.target.value)}
            spellCheck={false}
            autoComplete="off"
            required
          />
          <div className="upload-panel-actions">
            <button type="submit" className="btn-node-action">
              Confirm
            </button>
            <button
              type="button"
              className="btn-node-action"
              onClick={() => data.onCancelUpload(data.nodeId)}
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {upload.state === "uploading" && (
        <div className="upload-status" role="status">
          <span>
            Uploading {upload.fileName}… {upload.pct}%
          </span>
          <progress max={100} value={upload.pct} aria-label="Upload progress">
            {upload.pct}%
          </progress>
        </div>
      )}

      {upload.state === "done" && (
        <div className="upload-status upload-done" role="status">
          Saved {upload.destPath}
        </div>
      )}

      {upload.state === "error" && (
        <div className="upload-status upload-error" role="alert">
          {upload.message}
        </div>
      )}

      {showOverlay && (
        <div className="telemetry-card" role="status" aria-label={`${data.nodeId} telemetry`}>
          <div className="telemetry-row">
            <span className="t-key">Host</span>
            <span className="t-val mono">{data.telemetry?.host ?? data.nodeId}</span>
          </div>
          <div className="telemetry-row">
            <span className="t-key">IPs</span>
            <span className="t-val mono t-ips" title={activeIps}>
              {activeIps}
            </span>
          </div>
          {data.telemetry ? (
            <>
              <div className="telemetry-grid">
                <div>
                  <span className="t-key">CPU</span>
                  <span className="t-val mono">{data.telemetry.cpu}%</span>
                </div>
                <div>
                  <span className="t-key">Mem</span>
                  <span className="t-val mono">
                    {data.telemetry.memUsedMb}/{data.telemetry.memTotalMb}M
                  </span>
                </div>
                <div>
                  <span className="t-key">Disk</span>
                  <span className="t-val mono">{data.telemetry.diskPct}%</span>
                </div>
                <div>
                  <span className="t-key">Up</span>
                  <span className="t-val mono">{formatUptime(data.telemetry.uptimeS)}</span>
                </div>
              </div>
            </>
          ) : (
            <div className="telemetry-waiting">Waiting for guest telemetry...</div>
          )}
        </div>
      )}
    </div>
  );
}

export function FlexSwitchNode({ data }: NodeProps<Node<FlexSwitchNodeData, "switchNode">>) {
  return (
    <div
      className={[
        "flex-node",
        "flex-switch-node",
        data.isConnectSource ? "is-connect-src" : "",
        data.isConnectMode && !data.isConnectSource ? "is-connect-target" : "",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <Handle type="target" position={Position.Left} id="left" />
      <Handle type="source" position={Position.Right} id="right" />
      <Handle type="target" position={Position.Top} id="top" />
      <Handle type="source" position={Position.Bottom} id="bottom" />

      <div className="flex-node-head">
        <span className="switch-dot" />
        <span className="flex-tpl-badge switch-badge">L2 SW</span>
        <strong className="flex-node-title">{data.switchId}</strong>
      </div>

      <div className="flex-switch-meta">
        <span>VLAN {data.vlanId}</span>
        <span>·</span>
        <span>{data.connectedCount} port{data.connectedCount === 1 ? "" : "s"}</span>
      </div>

      <div className="flex-node-actions">
        <button
          type="button"
          className={`btn-node-action ${data.isConnectSource ? "is-armed" : ""}`}
          onClick={(e) => {
            e.stopPropagation();
            data.onStartConnect(data.switchId);
          }}
        >
          {data.isConnectSource
            ? "Connecting..."
            : data.isConnectMode
              ? "Wire Here"
              : "Connect"}
        </button>
        <button
          type="button"
          className="btn-node-remove"
          aria-label={`Remove ${data.switchId}`}
          title={`Remove ${data.switchId}`}
          onClick={(e) => {
            e.stopPropagation();
            data.onDeleteSwitch(data.switchId);
          }}
        >
          ×
        </button>
      </div>
    </div>
  );
}
