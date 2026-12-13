import type { LinkImpairment } from "../workers/l2-switch.ts";

export type ChallengeTrack = "tls" | "networking" | "jvm";
export type ChallengeDifficulty = "beginner" | "intermediate" | "advanced";

export interface ChallengeAssetUpload {
  asset: string;
  destPath: string;
}

export interface ChallengeNodeSpec {
  id: string;
  label: string;
  role: "linux" | "nginx" | "jvm";
  ip: string;
  vlanId: number;
  terminalLocked?: boolean;
  impairment?: Partial<LinkImpairment>;
  uploads?: ChallengeAssetUpload[];
  setupCommands?: string[];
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
