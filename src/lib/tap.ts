// View semantics for a tapped Sandbox link. A packet matches when the switch
// recorded that it traversed the tapped edge (as admitted source or as an
// accepted destination) on the tapped VLAN.

export interface TapSelection {
  edgeId: string;
  vlanId: number;
}

export interface TapCandidate {
  vlanId: number;
  edgeIds: readonly string[];
}

export function matchesTap(packet: TapCandidate, tap: TapSelection | null | undefined): boolean {
  if (!tap) return true;
  return packet.vlanId === tap.vlanId && packet.edgeIds.includes(tap.edgeId);
}
