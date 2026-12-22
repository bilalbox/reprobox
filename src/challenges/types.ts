import type { LinkImpairment } from "../workers/l2-switch.ts";

export type ChallengeTrack = "tls" | "networking" | "jvm";
export type ChallengeDifficulty = "beginner" | "intermediate" | "advanced";

export interface ChallengeAssetUpload {
  asset: string;
  destPath: string;
}

/**
 * Non-destructive check that a node reached its intended starting condition.
 * Polled inside the guest after setup until it passes or `deadlineMs` ends.
 * Never checks learner success criteria (for example, a TLS chain that is
 * meant to be broken is not validated).
 */
export type ChallengeReadinessProbe =
  | { kind: "tcp-listen"; port: number; deadlineMs?: number }
  | { kind: "http"; url: string; expectBody: string; deadlineMs?: number };

export interface ChallengeNodeSpec {
  id: string;
  label: string;
  role: "linux" | "nginx" | "jvm";
  ip: string;
  vlanId: number;
  /**
   * Guest commands this node's setup, probe or walkthrough needs. Checked right
   * after boot, so an older cached VM image is reported as such instead of
   * failing halfway through setup.
   */
  requires?: string[];
  terminalLocked?: boolean;
  impairment?: Partial<LinkImpairment>;
  uploads?: ChallengeAssetUpload[];
  setupCommands?: string[];
  readiness?: ChallengeReadinessProbe;
}

export interface ChallengeLinkSpec {
  from: string;
  to: string;
  label: string;
}

export interface ChallengeScenario {
  id: string;
  order: number;
  title: string;
  track: ChallengeTrack;
  difficulty: ChallengeDifficulty;
  teaser: string;
  mission: string;
  flagFormat: string;
  flagSha256: string;
  defaultNodeId: string;
  nodes: ChallengeNodeSpec[];
  links: ChallengeLinkSpec[];
  hints: string[];
  walkthrough: string;
}

export interface ResolvedChallengeScenario extends ChallengeScenario {
  assetUrls: Record<string, string>;
}
