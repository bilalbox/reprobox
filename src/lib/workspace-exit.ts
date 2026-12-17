export type WorkspaceMode = "challenges" | "sandbox";

/** What switching workspaces would irreversibly discard. */
export interface LiveWork {
  /** A challenge is selected (running, booting or failed). */
  activeChallenge: boolean;
  /** Sandbox canvas nodes, including switches. */
  layoutNodes: number;
  /** VM workers, including ones still booting. */
  vms: number;
  /** Uploads that have not finished yet. */
  pendingUploads: number;
  /** Captured frames shown in the packet inspector. */
  captureFrames: number;
  /** TLS key log lines held for export. */
  captureKeys: number;
}

const MODE_LABEL: Record<WorkspaceMode, string> = {
  challenges: "Challenges",
  sandbox: "Sandbox",
};

export function hasLiveWork(live: LiveWork): boolean {
  return (
    live.activeChallenge ||
    live.layoutNodes > 0 ||
    live.vms > 0 ||
    live.pendingUploads > 0 ||
    live.captureFrames > 0 ||
    live.captureKeys > 0
  );
}

export function workspaceExitMessage(target: WorkspaceMode): string {
  return (
    `Switch to ${MODE_LABEL[target]}? This discards the current workspace: ` +
    "all running nodes, any files uploaded to guests, and the packet capture."
  );
}

/**
 * Decides whether a workspace switch may proceed. Asks at most once, and only
 * when the switch would discard something.
 */
export function confirmWorkspaceExit(
  current: WorkspaceMode,
  target: WorkspaceMode,
  live: LiveWork,
  confirm: (message: string) => boolean,
): boolean {
  if (current === target) return false;
  if (!hasLiveWork(live)) return true;
  return confirm(workspaceExitMessage(target));
}
