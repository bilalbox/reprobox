// Shell command rendering for canvas-owned guest network configuration.
// One renderer serves live wiring and snapshot-reset replay so both paths
// configure the guest identically.

export interface InterfaceSpec {
  iface: string;
  ip: string;
  vlanId: number;
}

/**
 * Idempotent commands that bring up `spec` in the guest: the parent link,
 * the 802.1Q subinterface when tagged, and the address. Each step is grouped
 * explicitly so a failure is not swallowed by a broad fallback.
 */
export function renderInterfaceCommand(spec: InterfaceSpec): string {
  if (spec.iface === "eth0") {
    return `ip link set eth0 up && ip addr replace ${spec.ip} dev eth0`;
  }
  return (
    `ip link set eth0 up && ` +
    `{ ip link show ${spec.iface} >/dev/null 2>&1 || ip link add link eth0 name ${spec.iface} type vlan id ${spec.vlanId}; } && ` +
    `ip link set ${spec.iface} up && ip addr replace ${spec.ip} dev ${spec.iface}`
  );
}

/** Undo `renderInterfaceCommand` for one assignment. */
export function renderInterfaceRemoval(spec: InterfaceSpec): string {
  if (spec.iface === "eth0") {
    return `ip addr flush dev eth0 2>/dev/null || true`;
  }
  return `ip link del ${spec.iface} 2>/dev/null || true`;
}

/**
 * A command that ends with a background operator must not be joined with
 * `&&` directly: `a && b &` backgrounds the whole list. Group it so it is
 * launched on its own and the chain continues.
 */
export function groupBackground(command: string): string {
  const trimmed = command.trim();
  if (trimmed.endsWith("&") && !trimmed.endsWith("&&")) {
    return `{ ${trimmed} }`;
  }
  return trimmed;
}

/** Joins commands into one `&&` chain, grouping background commands. */
export function joinShellCommands(commands: readonly string[]): string {
  return commands.filter((c) => c.trim()).map(groupBackground).join(" && ");
}

/**
 * Commands replayed after a snapshot reset: hostname first, the canvas-owned
 * network configuration next (in assignment order), and the unchanged
 * template commands last. Uploads are intentionally not restored (ADR 0002).
 */
export function buildResetCommands(
  hostname: string,
  interfaces: readonly InterfaceSpec[],
  templateCommands: readonly string[],
): string[] {
  return [
    `hostname ${hostname}`,
    ...interfaces.map(renderInterfaceCommand),
    ...templateCommands,
  ];
}

/**
 * Host-side queue of guest shell commands per node. Commands sent while a
 * node boots or restores are held and drained once, in order, when it is
 * ready again.
 */
export class GuestCommandQueue {
  private readonly queued = new Map<string, string[]>();
  private readonly isReady: (nodeId: string) => boolean;
  private readonly post: (nodeId: string, data: string) => void;

  constructor(
    isReady: (nodeId: string) => boolean,
    post: (nodeId: string, data: string) => void,
  ) {
    this.isReady = isReady;
    this.post = post;
  }

  send(nodeId: string, command: string): void {
    if (this.isReady(nodeId)) {
      this.post(nodeId, `${command}\n`);
      return;
    }
    const q = this.queued.get(nodeId) ?? [];
    q.push(command);
    this.queued.set(nodeId, q);
  }

  /** Call once per ready event. */
  drain(nodeId: string): void {
    const q = this.queued.get(nodeId);
    this.queued.delete(nodeId);
    if (q && q.length > 0) this.post(nodeId, `${joinShellCommands(q)}\n`);
  }

  pending(nodeId: string): readonly string[] {
    return this.queued.get(nodeId) ?? [];
  }

  forget(nodeId: string): void {
    this.queued.delete(nodeId);
  }

  clear(): void {
    this.queued.clear();
  }
}

/** A Sandbox reset is only allowed on a ready node with no transfer in flight. */
export function canResetNode(
  status: "booting" | "ready" | "error" | undefined,
  uploadActive: boolean,
): boolean {
  return status === "ready" && !uploadActive;
}

/**
 * Worker-side gate for ttyS0 input around a boot or reset bootstrap: input
 * that arrives before the bootstrap line is sent is held, then released right
 * after it, so it cannot interleave with or precede guest setup.
 */
export class SerialInputGate {
  private held: string[] = [];
  private isOpen = true;

  /** Starts a new boot/reset generation; input held for an older one is dropped. */
  close(): void {
    this.isOpen = false;
    this.held = [];
  }

  submit(data: string, send: (data: string) => void): void {
    if (this.isOpen) send(data);
    else this.held.push(data);
  }

  release(send: (data: string) => void): void {
    this.isOpen = true;
    const held = this.held;
    this.held = [];
    for (const data of held) send(data);
  }
}
