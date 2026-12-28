export interface BranchPickerItem {
  kind: "local" | "remote";
  name: string;
  track?: string;
  isCurrent?: boolean;
}

export interface BranchPickerGroup {
  key: "current" | "recent" | "local" | "remote";
  title: string;
  items: BranchPickerItem[];
}

export const BRANCH_COMPACT_PILL_LIMIT = 6;
export const BRANCH_PICKER_RECENT_MAX = 5;

/**
 * Keep direct one-click pills for small repos; switch to the compact dropdown bar
 * once local branch count exceeds BRANCH_COMPACT_PILL_LIMIT.
 */
export function shouldUseCompactBranchBar(localBranchCount: number): boolean {
  return localBranchCount > BRANCH_COMPACT_PILL_LIMIT;
}

/**
 * Track the branch we switched away from in a bounded, deduplicated list.
 * Only non-sensitive branch names live in memory (never written to state.json).
 */
export function updateRecentBranches(
  recent: string[],
  previousBranch: string | undefined,
  nextBranch: string | undefined
): string[] {
  if (!previousBranch || previousBranch === nextBranch) {
    return recent.filter((name) => Boolean(name)).slice(0, BRANCH_PICKER_RECENT_MAX);
  }
  const merged = [previousBranch, ...recent.filter((name) => name && name !== previousBranch && name !== nextBranch)];
  return merged.slice(0, BRANCH_PICKER_RECENT_MAX);
}

function scoreMatch(branchName: string, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const name = branchName.toLowerCase();
  if (name === q) return 0;
  if (name.startsWith(q)) return 1;
  return name.includes(q) ? 2 : -1;
}

function sortByMatch(items: BranchPickerItem[], query: string): BranchPickerItem[] {
  const hasQuery = query.trim().length > 0;
  return items
    .map((item) => ({ item, rank: scoreMatch(item.name, query) }))
    .filter((entry) => entry.rank >= 0)
    .sort((a, b) => {
      if (!hasQuery) return 0;
      if (a.rank !== b.rank) return a.rank - b.rank;
      const aCur = a.item.isCurrent ? 0 : 1;
      const bCur = b.item.isCurrent ? 0 : 1;
      if (aCur !== bCur) return aCur - bCur;
      return a.item.name.localeCompare(b.item.name);
    })
    .map((entry) => entry.item);
}

/**
 * Partition branches into non-overlapping groups (every option appears once).
 * When searching, group order stays predictable (local -> remote) with match-rank sorting.
 */
export function buildBranchPickerGroups(
  items: BranchPickerItem[],
  recentNames: string[],
  query = ""
): BranchPickerGroup[] {
  const locals = items.filter((i) => i.kind === "local");
  const remotes = items.filter((i) => i.kind === "remote");
  const current = locals.filter((i) => i.isCurrent);
  const nonCurrentLocals = locals.filter((i) => !i.isCurrent);
  const recentSet = new Set(recentNames.slice(0, BRANCH_PICKER_RECENT_MAX));

  const recents: BranchPickerItem[] = [];
  for (const name of recentNames.slice(0, BRANCH_PICKER_RECENT_MAX)) {
    const found = nonCurrentLocals.find((i) => i.name === name);
    if (found && recentSet.has(name) && !recents.includes(found)) recents.push(found);
  }
  const restLocals = nonCurrentLocals.filter((i) => !recentSet.has(i.name));

  const groups: BranchPickerGroup[] = [];
  const hasQuery = query.trim().length > 0;

  if (hasQuery) {
    const allLocalMatches = sortByMatch(locals, query);
    const remoteMatches = sortByMatch(remotes, query);
    if (allLocalMatches.length) groups.push({ key: "local", title: "本地分支", items: allLocalMatches });
    if (remoteMatches.length) groups.push({ key: "remote", title: "远程分支 · 检出为本地跟踪", items: remoteMatches });
    return groups;
  }

  const currentMatches = sortByMatch(current, query);
  const recentMatches = sortByMatch(recents, query);
  const restMatches = sortByMatch(restLocals, query);
  const remoteMatches = sortByMatch(remotes, query);

  if (currentMatches.length) groups.push({ key: "current", title: "当前分支", items: currentMatches });
  if (recentMatches.length) groups.push({ key: "recent", title: "最近使用", items: recentMatches });
  if (restMatches.length) groups.push({ key: "local", title: "本地分支", items: restMatches });
  if (remoteMatches.length) groups.push({ key: "remote", title: "远程分支 · 检出为本地跟踪", items: remoteMatches });
  return groups;
}

export function flattenBranchGroups(groups: BranchPickerGroup[]): BranchPickerItem[] {
  return groups.flatMap((g) => g.items);
}
