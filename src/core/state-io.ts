import fs from "node:fs";
import path from "node:path";

import { DEFAULT_REMOTES, type WorkbenchState } from "./types";

export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function mergeRecentLists(primary: string[], secondary: string[], max = 15): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of [...primary, ...secondary]) {
    if (typeof item !== "string" || !item) continue;
    const key = process.platform === "win32" ? item.toLowerCase() : item;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Write a JSON file that may contain user paths / secrets.
 * - atomic: write to a unique temp file in the same directory, then rename (retrying transient Windows locks)
 * - private: 0o600 on POSIX; on Windows the file lives under the user profile ACL
 */
export function writePrivateJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
    let lastRenameErr: unknown;
    for (let attempt = 0; attempt <= 5; attempt++) {
      try {
        fs.renameSync(tmp, file);
        lastRenameErr = undefined;
        break;
      } catch (err: any) {
        lastRenameErr = err;
        if (attempt < 5 && (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES")) {
          sleepSync(20);
          continue;
        }
        throw err;
      }
    }
    if (lastRenameErr) throw lastRenameErr;
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort cleanup
    }
    throw err;
  }
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // best effort
    }
  }
}

export function loadWorkbenchState(stateFile: string): WorkbenchState {
  try {
    if (fs.existsSync(stateFile)) {
      const raw = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      return {
        activeMode: raw.activeMode === "remote" ? "remote" : "local",
        activePath: typeof raw.activePath === "string" ? raw.activePath : undefined,
        recentPaths: Array.isArray(raw.recentPaths)
          ? raw.recentPaths.filter((x: unknown) => typeof x === "string")
          : [],
        activeRemote:
          typeof raw.activeRemote === "string" && raw.activeRemote ? raw.activeRemote : DEFAULT_REMOTES[0],
        recentRemotes:
          Array.isArray(raw.recentRemotes) && raw.recentRemotes.length > 0
            ? raw.recentRemotes.filter((x: unknown) => typeof x === "string")
            : [...DEFAULT_REMOTES],
        // Legacy only: a token left in state.json is loaded as a session token and scrubbed by caller.
        // Opt-in persisted tokens live in secrets.json and are read lazily by resolveToken().
        githubToken:
          typeof raw.githubToken === "string" && raw.githubToken.trim() ? raw.githubToken.trim() : undefined,
        repoIdMap: raw.repoIdMap && typeof raw.repoIdMap === "object" ? raw.repoIdMap : {},
        canvasUndoMap: raw.canvasUndoMap && typeof raw.canvasUndoMap === "object" ? raw.canvasUndoMap : {}
      };
    }
  } catch {
    // ignore corrupt state
  }
  return {
    activeMode: "local",
    activePath: process.cwd(),
    recentPaths: [],
    activeRemote: DEFAULT_REMOTES[0],
    recentRemotes: [...DEFAULT_REMOTES],
    repoIdMap: {},
    canvasUndoMap: {}
  };
}

export function readPersistedStateFromDisk(
  stateFile: string
): Omit<WorkbenchState, "githubToken"> | undefined {
  try {
    if (!fs.existsSync(stateFile)) return undefined;
    const raw = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return {
      activeMode: raw.activeMode === "remote" ? "remote" : "local",
      activePath: typeof raw.activePath === "string" ? raw.activePath : undefined,
      recentPaths: Array.isArray(raw.recentPaths)
        ? raw.recentPaths.filter((x: unknown) => typeof x === "string")
        : [],
      activeRemote:
        typeof raw.activeRemote === "string" && raw.activeRemote ? raw.activeRemote : DEFAULT_REMOTES[0],
      recentRemotes:
        Array.isArray(raw.recentRemotes) && raw.recentRemotes.length > 0
          ? raw.recentRemotes.filter((x: unknown) => typeof x === "string")
          : [...DEFAULT_REMOTES],
      repoIdMap: raw.repoIdMap && typeof raw.repoIdMap === "object" ? raw.repoIdMap : {},
      canvasUndoMap: raw.canvasUndoMap && typeof raw.canvasUndoMap === "object" ? raw.canvasUndoMap : {}
    };
  } catch {
    return undefined;
  }
}
