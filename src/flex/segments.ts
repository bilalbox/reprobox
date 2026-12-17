// Pure segment (VLAN) and host address allocation for the Sandbox canvas.
//
// Every broadcast domain gets its own VLAN ID: each visible switch is one
// segment shared by its members, and each direct VM-to-VM wire is an implicit
// two-port segment. The VLAN ID is also the third IPv4 octet (10.0.<vlan>.<host>/24),
// which caps concurrent segments at 254.

export const MIN_SEGMENT_VLAN = 1;
export const MAX_SEGMENT_VLAN = 254;
export const MIN_HOST = 1;
export const MAX_HOST = 250;

export interface SegmentAssignment {
  iface: string;
  ip: string;
  vlanId: number;
}

export interface TopologySnapshot {
  /** VLAN of every live switch node, including switches with no members. */
  switchVlans: Iterable<number>;
  /** VLAN of every live edge (direct and switch membership). */
  edgeVlans: Iterable<number>;
  /** Current interface assignments by node ID. */
  interfaces: Record<string, readonly SegmentAssignment[]>;
}

export type Allocation<T> = { ok: true; value: T } | { ok: false; error: string };

export function reservedVlans(topology: TopologySnapshot): Set<number> {
  const reserved = new Set<number>();
  for (const v of topology.switchVlans) reserved.add(v);
  for (const v of topology.edgeVlans) reserved.add(v);
  for (const list of Object.values(topology.interfaces)) {
    for (const a of list) reserved.add(a.vlanId);
  }
  return reserved;
}

/** Lowest free VLAN in 1..254. VLAN 1 is only handed out while no other segment holds it. */
export function allocateSegmentVlan(reserved: ReadonlySet<number>): Allocation<number> {
  for (let v = MIN_SEGMENT_VLAN; v <= MAX_SEGMENT_VLAN; v++) {
    if (!reserved.has(v)) return { ok: true, value: v };
  }
  return {
    ok: false,
    error: `All ${MAX_SEGMENT_VLAN} network segments are in use. Remove a link or switch first.`,
  };
}

/** VLAN 1 is carried untagged on eth0; every other segment uses an 802.1Q subinterface. */
export function ifaceForVlan(vlanId: number): string {
  return vlanId === 1 ? "eth0" : `eth0.${vlanId}`;
}

/** Host octet suggested by a node's display number (node-7 -> 7). */
export function preferredHost(nodeId: string): number {
  const m = nodeId.match(/(\d+)$/);
  return m ? ((Number(m[1]) - 1) % MAX_HOST) + MIN_HOST : 10;
}

function hostOf(ip: string): number | null {
  const m = ip.match(/^\d+\.\d+\.\d+\.(\d+)(?:\/\d+)?$/);
  return m ? Number(m[1]) : null;
}

export function usedHosts(
  interfaces: Record<string, readonly SegmentAssignment[]>,
  vlanId: number,
): Set<number> {
  const used = new Set<number>();
  for (const list of Object.values(interfaces)) {
    for (const a of list) {
      if (a.vlanId !== vlanId) continue;
      const h = hostOf(a.ip);
      if (h !== null) used.add(h);
    }
  }
  return used;
}

/** The preferred host if free in the segment, otherwise the next free one (wrapping within 1..250). */
export function allocateHost(preferred: number, used: ReadonlySet<number>): Allocation<number> {
  const span = MAX_HOST - MIN_HOST + 1;
  const start = Math.min(Math.max(preferred, MIN_HOST), MAX_HOST);
  for (let i = 0; i < span; i++) {
    const h = ((start - MIN_HOST + i) % span) + MIN_HOST;
    if (!used.has(h)) return { ok: true, value: h };
  }
  return { ok: false, error: `No free host address left in this segment (max ${span}).` };
}

export interface PlannedMember {
  nodeId: string;
  assignment: SegmentAssignment;
}

function planMember(
  nodeId: string,
  vlanId: number,
  interfaces: Record<string, readonly SegmentAssignment[]>,
  extraUsed: ReadonlySet<number> = new Set(),
): Allocation<PlannedMember> {
  const iface = ifaceForVlan(vlanId);
  if ((interfaces[nodeId] ?? []).some((a) => a.vlanId === vlanId || a.iface === iface)) {
    return { ok: false, error: `${nodeId} is already attached to VLAN ${vlanId}.` };
  }
  const used = usedHosts(interfaces, vlanId);
  for (const h of extraUsed) used.add(h);
  const host = allocateHost(preferredHost(nodeId), used);
  if (!host.ok) return host;
  return {
    ok: true,
    value: { nodeId, assignment: { iface, ip: `10.0.${vlanId}.${host.value}/24`, vlanId } },
  };
}

/** Plans a VM joining an existing switch segment. Performs no effects. */
export function planSwitchMember(
  topology: TopologySnapshot,
  switchVlan: number,
  vmId: string,
): Allocation<PlannedMember> {
  return planMember(vmId, switchVlan, topology.interfaces);
}

/** Plans a new direct VM-to-VM segment. Performs no effects. */
export function planDirectLink(
  topology: TopologySnapshot,
  aId: string,
  bId: string,
): Allocation<{ vlanId: number; members: [PlannedMember, PlannedMember] }> {
  const vlan = allocateSegmentVlan(reservedVlans(topology));
  if (!vlan.ok) return vlan;
  const a = planMember(aId, vlan.value, topology.interfaces);
  if (!a.ok) return a;
  const aHost = hostOf(a.value.assignment.ip);
  const b = planMember(bId, vlan.value, topology.interfaces, new Set(aHost === null ? [] : [aHost]));
  if (!b.ok) return b;
  return { ok: true, value: { vlanId: vlan.value, members: [a.value, b.value] } };
}

/** Plans the VLAN for a new switch. Performs no effects. */
export function planSwitchVlan(topology: TopologySnapshot): Allocation<number> {
  return allocateSegmentVlan(reservedVlans(topology));
}
