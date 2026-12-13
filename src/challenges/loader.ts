import type { ChallengeScenario, ResolvedChallengeScenario } from "./types.ts";

const SOLVED_STORAGE_KEY = "reprobox.solvedChallenges.v1";

const manifestModules = import.meta.glob<ChallengeScenario>(
  "../../scenarios/*/scenario.json",
  { eager: true, import: "default" },
);

const assetModules = import.meta.glob<string>(
  "../../scenarios/*/assets/*",
  { eager: true, query: "?url", import: "default" },
);

function parseScenarioSlug(path: string): string | null {
  const match = path.match(/scenarios\/([^/]+)\//);
  return match ? match[1] : null;
}

const assetsBySlug = new Map<string, Record<string, string>>();
for (const [path, url] of Object.entries(assetModules)) {
  const slug = parseScenarioSlug(path);
  if (!slug) continue;
  const filename = path.slice(path.lastIndexOf("/") + 1);
  const map = assetsBySlug.get(slug) ?? {};
  map[filename] = url;
  assetsBySlug.set(slug, map);
}

export const CHALLENGES: ResolvedChallengeScenario[] = Object.entries(manifestModules)
  .map(([path, manifest]) => {
    const slug = parseScenarioSlug(path) ?? manifest.id;
    return {
      ...manifest,
      assetUrls: assetsBySlug.get(slug) ?? {},
    };
  })
  .sort((a, b) => a.order - b.order);

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function loadSolvedIds(): Set<string> {
  try {
    const raw = localStorage.getItem(SOLVED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === "string"));
  } catch {
    return new Set();
  }
}

export function markChallengeSolved(id: string): Set<string> {
  const next = loadSolvedIds();
  next.add(id);
  try {
    localStorage.setItem(SOLVED_STORAGE_KEY, JSON.stringify([...next]));
  } catch {
    // Ignore storage quota errors
  }
  return next;
}
