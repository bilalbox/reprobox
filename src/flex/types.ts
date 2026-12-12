import type { Edge, Node } from "@xyflow/react";
import type { LinkImpairment } from "../workers/l2-switch.ts";
import type { NodeTelemetry } from "../workers/vm-node.ts";

export type FlexNodeTemplateId = "linux" | "jvm" | "nginx" | "switch";

export interface FlexNodeTemplate {
  id: FlexNodeTemplateId;
  label: string;
  shortLabel: string;
  kind: "vm" | "switch";
  description: string;
  initCommands: string[];
}

export const FLEX_NODE_TEMPLATES: FlexNodeTemplate[] = [
  {
    id: "linux",
    label: "Linux Net/TLS Node",
    shortLabel: "LINUX",
    kind: "vm",
    description: "Debian/Linux node with iproute2, curl, openssl, tcpdump, nft",
    initCommands: [],
  },
  {
    id: "jvm",
    label: "JVM 21 App Node",
    shortLabel: "JVM 21",
    kind: "vm",
    description: "Starts LabServer (:8080 HTTP / :8443 TLS) with jSSLKeyLog",
    initCommands: ["/opt/lab/start-server.sh >/tmp/lab.log 2>&1 &"],
  },
  {
    id: "nginx",
    label: "Nginx Reverse Proxy",
    shortLabel: "NGINX",
    kind: "vm",
    description: "Starts Nginx reverse proxy inside the guest",
    initCommands: ["mkdir -p /var/log/nginx /run && nginx >/tmp/nginx.log 2>&1 &"],
  },
  {
    id: "switch",
    label: "Virtual L2 Switch",
    shortLabel: "L2 SW",
    kind: "switch",
    description: "Virtual 802.1Q L2 switch segment inside l2-switch.ts",
    initCommands: [],
  },
];

export interface NodeInterfaceAssignment {
  edgeId: string;
  iface: string;
  ip: string;
  vlanId: number;
}

export type NodeUploadStatus =
  | { state: "idle" }
  | { state: "picking"; fileName: string; destPath: string; file: File }
  | { state: "uploading"; fileName: string; destPath: string; pct: number }
  | { state: "done"; fileName: string; destPath: string }
  | { state: "error"; fileName: string; destPath: string; message: string };

export interface FlexVmNodeData extends Record<string, unknown> {
  nodeId: string;
  templateId: Exclude<FlexNodeTemplateId, "switch">;
  status: "booting" | "ready" | "error";
  bootMs?: number;
  error?: string;
  telemetry?: NodeTelemetry;
  upload: NodeUploadStatus;
  isActiveTerminal: boolean;
  showTelemetryPinned: boolean;
  isConnectSource: boolean;
  isConnectMode: boolean;
  interfaces: NodeInterfaceAssignment[];
  onStartConnect: (id: string) => void;
  onDeleteNode: (id: string) => void;
  onPickUploadFile: (nodeId: string, file: File) => void;
  onChangeUploadPath: (nodeId: string, destPath: string) => void;
  onConfirmUpload: (nodeId: string) => void;
  onCancelUpload: (nodeId: string) => void;
}

export interface FlexSwitchNodeData extends Record<string, unknown> {
  switchId: string;
  vlanId: number;
  connectedCount: number;
  isConnectSource: boolean;
  isConnectMode: boolean;
  onStartConnect: (id: string) => void;
  onDeleteSwitch: (id: string) => void;
}

export interface FlexLinkData extends Record<string, unknown> {
  vlanId: number;
  portIds: string[];
  ifaceLabel: string;
  impairment: LinkImpairment;
  tapped: boolean;
}

export type FlexFlowNode = Node<FlexVmNodeData, "vmNode"> | Node<FlexSwitchNodeData, "switchNode">;
export type FlexFlowEdge = Edge<FlexLinkData>;
