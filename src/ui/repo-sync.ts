import type { Transport } from "./transport";

export interface RepoAutoSyncOptions {
  transport: Transport;
  getActiveMode: () => "local" | "remote";
  getLocalState: () => any;
  populateRecentPaths: (paths: string[]) => void;
  renderLocalState: (local: any, mountGraphIfChanged?: boolean) => void;
}

export interface RepoAutoSyncController {
  start: () => void;
  stop: () => void;
  setLastKnownVersion: (version: string) => void;
  quietRefresh: () => void;
}

export const POLL_BACKOFF_SCHEDULE_MS = [2500, 2500, 2500, 5000, 5000, 8000] as const;

export function computeNextPollIntervalMs(unchangedStreak: number): number {
  const idx = Math.max(0, Math.min(POLL_BACKOFF_SCHEDULE_MS.length - 1, Math.floor(unchangedStreak)));
  return POLL_BACKOFF_SCHEDULE_MS[idx]!;
}

function normalizeRepoPathForCompare(p?: string): string {
  if (!p) return "";
  const trimmed = p.replace(/[\\/]+$/, "");
  return /^[a-z]:[\\/]/i.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

export function createRepoAutoSyncController(opts: RepoAutoSyncOptions): RepoAutoSyncController {
  const { transport, getActiveMode, getLocalState, populateRecentPaths, renderLocalState } = opts;

  let lastAutoRefreshAt = 0;
  let lastKnownRepoVersion = "";
  let refreshInFlight = false;
  let refreshPending = false;
  let refreshPendingTimer: number | null = null;
  let pollBackoffTimer: number | null = null;
  let pollUnchangedStreak = 0;
  let repoSyncCleanup: (() => void) | null = null;
  let windowListenersAttached = false;
  let resetPollBackoffFn: (() => void) | null = null;

  function scheduleTrailingRefresh(delayMs: number): void {
    if (refreshPendingTimer !== null) return;
    refreshPendingTimer = window.setTimeout(() => {
      refreshPendingTimer = null;
      refreshLocalFromChange({ coalesceIfThrottled: true });
    }, Math.max(20, delayMs));
  }

  function refreshLocalFromChange(options: { coalesceIfThrottled?: boolean } = {}): void {
    const coalesce = Boolean(options.coalesceIfThrottled);
    const localState = getLocalState();
    if (getActiveMode() !== "local" || !localState?.isGitRepo || !localState?.resolvedPath) return;
    if (refreshInFlight) {
      if (coalesce) refreshPending = true;
      return;
    }
    const elapsed = Date.now() - lastAutoRefreshAt;
    if (elapsed < 2500) {
      if (coalesce) scheduleTrailingRefresh(2500 - elapsed);
      return;
    }
    if (refreshPendingTimer !== null) {
      window.clearTimeout(refreshPendingTimer);
      refreshPendingTimer = null;
    }
    lastAutoRefreshAt = Date.now();
    refreshInFlight = true;
    refreshPending = false;

    const buildLocalSig = (s: any) => {
      const branchesSig =
        (s?.localBranches || []).map((b: any) => `${b.name}:${b.sha}`).join(",") +
        "|" +
        (s?.remoteBranches || []).map((r: any) => `${r.name}:${r.sha}`).join(",");
      return {
        branchesSig,
        sig: `${s?.headSha}|${s?.currentBranch}|${s?.workingTree?.total ?? 0}|${s?.repoVersion ?? ""}|${branchesSig}`
      };
    };
    const targetPath = localState.resolvedPath;
    const prevHead = localState.headSha;
    const prevBranch = localState.currentBranch;
    const prevWtTotal = localState.workingTree?.total ?? 0;
    const prev = buildLocalSig(localState);

    void transport
      .invoke("app_select_local_repo", { path: targetPath })
      .then((res) => {
        if (res.recentPaths) populateRecentPaths(res.recentPaths);
        const curState = getLocalState();
        if (
          res.local &&
          getActiveMode() === "local" &&
          normalizeRepoPathForCompare(curState?.resolvedPath) === normalizeRepoPathForCompare(targetPath)
        ) {
          if (typeof res.local.repoVersion === "string" && res.local.repoVersion) {
            lastKnownRepoVersion = res.local.repoVersion;
          }
          const next = buildLocalSig(res.local);
          if (next.sig === prev.sig) return;
          const graphChanged =
            res.local.headSha !== prevHead ||
            res.local.currentBranch !== prevBranch ||
            (res.local.workingTree?.total ?? 0) !== prevWtTotal ||
            next.branchesSig !== prev.branchesSig;
          renderLocalState(res.local, graphChanged);
        }
      })
      .catch(() => {
        // ignore background refresh failures
      })
      .finally(() => {
        refreshInFlight = false;
        if (refreshPending) {
          refreshPending = false;
          const wait = 2500 - (Date.now() - lastAutoRefreshAt);
          if (wait > 0) {
            scheduleTrailingRefresh(wait);
          } else {
            refreshLocalFromChange({ coalesceIfThrottled: true });
          }
        }
      });
  }

  function quietRefresh(): void {
    resetPollBackoffFn?.();
    refreshLocalFromChange({ coalesceIfThrottled: false });
  }

  const onWindowFocus = (): void => quietRefresh();
  const onVisibilityChange = (): void => {
    if (!document.hidden) quietRefresh();
  };

  function stop(): void {
    resetPollBackoffFn = null;
    if (pollBackoffTimer !== null) {
      window.clearTimeout(pollBackoffTimer);
      pollBackoffTimer = null;
    }
    if (repoSyncCleanup) {
      repoSyncCleanup();
      repoSyncCleanup = null;
    }
    if (windowListenersAttached) {
      window.removeEventListener("focus", onWindowFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      windowListenersAttached = false;
    }
  }

  function start(): void {
    stop();

    window.addEventListener("focus", onWindowFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    windowListenersAttached = true;

    if (typeof transport.subscribeRepoEvents === "function") {
      // Standalone HTTP shell: authenticated SSE push backed by RepoWatcher.
      const unsub = transport.subscribeRepoEvents((ev) => {
        const localState = getLocalState();
        if (getActiveMode() !== "local" || !localState?.isGitRepo) return;
        if (
          ev.repoRoot &&
          localState.resolvedPath &&
          normalizeRepoPathForCompare(ev.repoRoot) !== normalizeRepoPathForCompare(localState.resolvedPath)
        ) {
          return;
        }
        if (ev.version && ev.version === lastKnownRepoVersion) return;
        if (ev.version) lastKnownRepoVersion = ev.version;
        refreshLocalFromChange({ coalesceIfThrottled: true });
      });
      repoSyncCleanup = () => {
        if (refreshPendingTimer !== null) {
          window.clearTimeout(refreshPendingTimer);
          refreshPendingTimer = null;
        }
        unsub();
      };
      return;
    }

    // MCP App / VS Code fallback: lightweight version polling with idle backoff (2.5s -> 5s -> 8s cap).
    let polling = false;
    let active = true;
    pollUnchangedStreak = 0;

    const scheduleNextPoll = () => {
      if (!active) return;
      if (pollBackoffTimer !== null) {
        window.clearTimeout(pollBackoffTimer);
      }
      const delayMs = computeNextPollIntervalMs(pollUnchangedStreak);
      pollBackoffTimer = window.setTimeout(() => {
        pollBackoffTimer = null;
        void runPollTick();
      }, delayMs);
    };

    resetPollBackoffFn = () => {
      pollUnchangedStreak = 0;
      if (active && !polling) {
        scheduleNextPoll();
      }
    };

    const runPollTick = async () => {
      if (!active) return;
      const localState = getLocalState();
      if (
        polling ||
        document.hidden ||
        getActiveMode() !== "local" ||
        !localState?.isGitRepo ||
        !localState?.resolvedPath
      ) {
        scheduleNextPoll();
        return;
      }
      polling = true;
      try {
        const res = await transport.invoke("app_poll_state", { path: localState.resolvedPath });
        if (!res?.isGitRepo || !res.version) {
          pollUnchangedStreak += 1;
          return;
        }
        if (!lastKnownRepoVersion) {
          lastKnownRepoVersion = res.version;
          pollUnchangedStreak = 0;
          return;
        }
        if (res.version !== lastKnownRepoVersion) {
          lastKnownRepoVersion = res.version;
          pollUnchangedStreak = 0;
          refreshLocalFromChange({ coalesceIfThrottled: true });
        } else {
          pollUnchangedStreak += 1;
        }
      } catch {
        pollUnchangedStreak += 1;
      } finally {
        polling = false;
        scheduleNextPoll();
      }
    };

    scheduleNextPoll();

    repoSyncCleanup = () => {
      active = false;
      resetPollBackoffFn = null;
      if (refreshPendingTimer !== null) {
        window.clearTimeout(refreshPendingTimer);
        refreshPendingTimer = null;
      }
      if (pollBackoffTimer !== null) {
        window.clearTimeout(pollBackoffTimer);
        pollBackoffTimer = null;
      }
    };
  }

  return {
    start,
    stop,
    setLastKnownVersion: (version: string) => {
      if (version && version !== lastKnownRepoVersion) {
        pollUnchangedStreak = 0;
      }
      lastKnownRepoVersion = version;
    },
    quietRefresh
  };
}
