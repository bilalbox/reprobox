import { useState } from "react";
import type { PacketSummary } from "../lib/packet-dissector.ts";

export interface TapFilter {
  label: string;
  vlanId: number;
  portIds: string[];
}

interface PacketInspectorProps {
  packets: PacketSummary[];
  keylogCount: number;
  onExportPcapng: () => void;
  onClearCapture: () => void;
  tapFilter?: TapFilter | null;
  onClearTapFilter?: () => void;
}

function formatRelTime(tsUs: number, firstTsUs: number): string {
  return ((tsUs - firstTsUs) / 1_000_000).toFixed(4);
}

export function PacketInspector({
  packets,
  keylogCount,
  onExportPcapng,
  onClearCapture,
  tapFilter,
  onClearTapFilter,
}: PacketInspectorProps) {
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [filter, setFilter] = useState("");

  const firstTs = packets.length > 0 ? packets[0].tsUs : 0;
  const tapFiltered = tapFilter
    ? packets.filter(
        (p) =>
          p.vlanId === tapFilter.vlanId &&
          (tapFilter.portIds.length === 0 || tapFilter.portIds.includes(p.srcPortId)),
      )
    : packets;

  const q = filter.trim().toLowerCase();
  const visible = q
    ? tapFiltered.filter(
        (p) =>
          p.proto.toLowerCase().includes(q) ||
          p.srcIp.toLowerCase().includes(q) ||
          p.dstIp.toLowerCase().includes(q) ||
          p.info.toLowerCase().includes(q) ||
          (p.tls?.sni?.toLowerCase().includes(q) ?? false),
      )
    : tapFiltered;

  const selected = visible.find((p) => p.id === selectedId) ?? null;

  return (
    <aside className="inspector-pane">
      <div className="panel-header">
        <div className="panel-title">
          <strong>L2 Switch &amp; TLS X-Ray</strong>
          <span className="pill">{packets.length} frames</span>
          <span className="pill pill-green">{keylogCount} TLS keys</span>
        </div>
        <div className="panel-actions">
          <button type="button" className="btn-secondary" onClick={onClearCapture}>
            Clear
          </button>
          <button type="button" className="btn-primary" onClick={onExportPcapng}>
            Export PCAPNG
          </button>
        </div>
      </div>

      <div className="filter-bar">
        {tapFilter && (
          <div className="tap-filter-pill">
            <span>Tap: {tapFilter.label}</span>
            {onClearTapFilter && (
              <button
                type="button"
                className="tap-clear-btn"
                aria-label="Clear link tap filter"
                onClick={onClearTapFilter}
              >
                ×
              </button>
            )}
          </div>
        )}
        <input
          type="text"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter by proto, IP, SNI, info..."
        />
      </div>

      <div className="packet-table-wrap">
        <table className="packet-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Time</th>
              <th>Proto</th>
              <th>Src</th>
              <th>Dst</th>
              <th>Info</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((p) => (
              <tr
                key={p.id}
                className={selectedId === p.id ? "selected" : ""}
                onClick={() => setSelectedId(p.id)}
              >
                <td>{p.id}</td>
                <td className="mono">{formatRelTime(p.tsUs, firstTs)}</td>
                <td>
                  <span className={`proto proto-${p.proto.toLowerCase().replace(/[^a-z0-9]/g, "")}`}>
                    {p.proto}
                  </span>
                </td>
                <td className="mono">{p.srcIp}</td>
                <td className="mono">{p.dstIp}</td>
                <td className="info-cell" title={p.info}>
                  {p.info}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {selected && (
        <div className="packet-detail">
          <div className="detail-row">
            <span>
              Frame {selected.id} · {selected.proto} · {selected.length} bytes
            </span>
            <span className="mono">
              VLAN {selected.vlanId} · port {selected.srcPortId}
            </span>
          </div>
          {selected.tls && (
            <div className="detail-tls">
              TLS {selected.tls.version ?? "?"}
              {selected.tls.sni ? ` · SNI ${selected.tls.sni}` : ""}
              {selected.tls.alpn?.length ? ` · ALPN ${selected.tls.alpn.join(",")}` : ""}
            </div>
          )}
          <pre className="hex-preview mono">{selected.hexPreview}</pre>
        </div>
      )}
    </aside>
  );
}
