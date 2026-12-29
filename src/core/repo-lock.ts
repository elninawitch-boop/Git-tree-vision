import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { resolveGitDirsSync } from "./repo-watcher";

const REPO_LOCK_STALE_MS = 30_000;
const REPO_LOCK_MAX_WAIT_MS = 45_000;
const REPO_LOCK_HEARTBEAT_MS = 5_000;
const REPO_LOCK_RETRY_BASE_MS = 30;

const heldLocksStorage = new AsyncLocalStorage<Set<string>>();

function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256Short(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, 16);
}

function normalizeKey(p: string): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function findEnclosingGitDirs(targetPath: string): { gitDir: string; commonDir: string } | undefined {
  let current = path.resolve(targetPath);
  try {
    if (fs.existsSync(current) && !fs.statSync(current).isDirectory()) {
      current = path.dirname(current);
    }
  } catch {
    current = path.dirname(current);
  }
  for (;;) {
    const dirs = resolveGitDirsSync(current);
    if (dirs) return dirs;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export function resolveRepoLockTarget(
  targetPath: string,
  dataDir: string
): { lockKey: string; lockFile: string; fallbackLockFile: string } {
  const dirs = findEnclosingGitDirs(targetPath);
  if (dirs) {
    const lockKey = normalizeKey(dirs.commonDir);
    const lockFile = path.join(dirs.commonDir, "gtv-op.lock");
    const fallbackLockFile = path.join(dataDir, "repo-locks", `${sha256Short(lockKey)}.lock`);
    return { lockKey, lockFile, fallbackLockFile };
  }
  const lockKey = normalizeKey(targetPath);
  const fallbackLockFile = path.join(dataDir, "repo-locks", `${sha256Short(lockKey)}.lock`);
  return { lockKey, lockFile: fallbackLockFile, fallbackLockFile };
}

function readLockSnapshot(lockFile: string, now: number): { content: string; stale: boolean } | undefined {
  let content: string;
  try {
    content = fs.readFileSync(lockFile, "utf8");
  } catch (err: any) {
    if (err?.code === "ENOENT") return undefined;
    try {
      return { content: "", stale: now - fs.statSync(lockFile).mtimeMs > REPO_LOCK_STALE_MS };
    } catch {
      return undefined;
    }
  }
  try {
    const stat = fs.statSync(lockFile);
    const ageByMtime = now - stat.mtimeMs;
    if (ageByMtime > REPO_LOCK_STALE_MS) {
      return { content, stale: true };
    }
    return { content, stale: false };
  } catch {
    return undefined;
  }
}

/**
 * Serializes mutating Git operations per repository both:
 *  - within a single Node.js process (FIFO Promise chain keyed by `commonDir`)
 *  - across separate OS processes (atomic lock file `gtv-op.lock` inside `commonDir`,
 *    falling back to `<dataDir>/repo-locks/<hash>.lock` if `commonDir` is read-only).
 *
 * Uses `AsyncLocalStorage` so nested calls on the same `lockKey` are reentrant and never deadlock.
 */
export class RepoOperationLock {
  private readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly dataDir: string) {}

  async withLock<T>(targetPath: string, fn: () => Promise<T>): Promise<T> {
    const { lockKey, lockFile, fallbackLockFile } = resolveRepoLockTarget(targetPath, this.dataDir);
    const existingHeld = heldLocksStorage.getStore();
    if (existingHeld?.has(lockKey)) {
      return fn();
    }

    const prev = this.queues.get(lockKey) ?? Promise.resolve();
    let releaseQueue!: () => void;
    const myTurn = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const tail = prev.then(() => myTurn, () => myTurn);
    this.queues.set(lockKey, tail);

    await prev.catch(() => {
      // Previous queued action error must not block subsequent actions.
    });

    try {
      return await this.acquireCrossProcessLock(lockKey, lockFile, fallbackLockFile, existingHeld, fn);
    } finally {
      releaseQueue();
      if (this.queues.get(lockKey) === tail) {
        this.queues.delete(lockKey);
      }
    }
  }

  private async acquireCrossProcessLock<T>(
    lockKey: string,
    primaryLockFile: string,
    fallbackLockFile: string,
    existingHeld: Set<string> | undefined,
    fn: () => Promise<T>
  ): Promise<T> {
    let activeLockFile = primaryLockFile;
    const startedAt = Date.now();
    const myToken = `${process.pid}:${crypto.randomUUID()}`;
    let lockContent = "";
    let consecutivePermErrors = 0;

    for (;;) {
      let fd: number | undefined;
      try {
        fs.mkdirSync(path.dirname(activeLockFile), { recursive: true });
        fd = fs.openSync(activeLockFile, "wx", 0o600);
        consecutivePermErrors = 0;
        lockContent = JSON.stringify({ token: myToken, pid: process.pid, createdAt: Date.now() });
        try {
          fs.writeFileSync(fd, lockContent, "utf8");
          fs.closeSync(fd);
          fd = undefined;
        } catch (writeErr) {
          if (fd !== undefined) {
            try {
              fs.closeSync(fd);
            } catch {
              // ignore
            }
            fd = undefined;
          }
          try {
            fs.rmSync(activeLockFile, { force: true });
          } catch {
            // ignore
          }
          throw writeErr;
        }
      } catch (err: any) {
        const code = err?.code;
        if (
          activeLockFile !== fallbackLockFile &&
          (code === "EACCES" || code === "EROFS" || code === "ENOENT")
        ) {
          activeLockFile = fallbackLockFile;
          consecutivePermErrors = 0;
          continue;
        }
        // Windows NTFS returns EPERM/EBUSY (STATUS_DELETE_PENDING) when another process
        // just unlinked the lock file while a third process is reading/opening it.
        if (code === "EPERM" || code === "EBUSY") {
          consecutivePermErrors += 1;
          if (
            consecutivePermErrors >= 10 &&
            activeLockFile !== fallbackLockFile &&
            !fs.existsSync(activeLockFile)
          ) {
            activeLockFile = fallbackLockFile;
            consecutivePermErrors = 0;
            continue;
          }
          if (Date.now() - startedAt >= REPO_LOCK_MAX_WAIT_MS) {
            throw err;
          }
          await sleepAsync(REPO_LOCK_RETRY_BASE_MS + Math.floor(Math.random() * 25));
          continue;
        }
        if (code !== "EEXIST") throw err;
        consecutivePermErrors = 0;

        const snapshot = readLockSnapshot(activeLockFile, Date.now());
        if (!snapshot) {
          if (Date.now() - startedAt >= REPO_LOCK_MAX_WAIT_MS) {
            throw new Error("等待仓库操作互斥锁超时，请稍后重试");
          }
          await sleepAsync(15);
          continue;
        }
        if (snapshot.stale && snapshot.content !== "") {
          try {
            const current = fs.readFileSync(activeLockFile, "utf8");
            if (current === snapshot.content) {
              fs.rmSync(activeLockFile, { force: true });
              continue;
            }
          } catch (unlinkErr: any) {
            if (unlinkErr?.code === "ENOENT") continue;
          }
        }
        if (Date.now() - startedAt >= REPO_LOCK_MAX_WAIT_MS) {
          throw new Error("等待仓库操作互斥锁超时（可能有其他 Git 操作仍在执行）");
        }
        await sleepAsync(REPO_LOCK_RETRY_BASE_MS + Math.floor(Math.random() * 25));
        continue;
      }

      const heartbeat = setInterval(() => {
        try {
          const now = new Date();
          fs.utimesSync(activeLockFile, now, now);
        } catch {
          // ignore transient touch errors
        }
      }, REPO_LOCK_HEARTBEAT_MS);
      heartbeat.unref?.();

      const nextHeld = new Set(existingHeld ?? []);
      nextHeld.add(lockKey);

      try {
        return await heldLocksStorage.run(nextHeld, fn);
      } finally {
        clearInterval(heartbeat);
        try {
          if (fs.readFileSync(activeLockFile, "utf8") === lockContent) {
            fs.rmSync(activeLockFile, { force: true });
          }
        } catch {
          // ignore release errors
        }
      }
    }
  }
}
