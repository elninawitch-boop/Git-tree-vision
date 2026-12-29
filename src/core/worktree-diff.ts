import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";

function sha256Short(input: string | Buffer): string {
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, 16);
}

import type {
  DiffHunk,
  DiffHunkLine,
  RunGitFn,
  WorkingTreeFileDiff
} from "./types";

const MAX_DIFF_BYTES = 400_000;
const MAX_UNTRACKED_BYTES = 200_000;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function assertSafeRepoRelativePath(repoRoot: string, filePath: string): string {
  if (!filePath || typeof filePath !== "string") {
    throw new Error("文件路径不能为空");
  }
  if (filePath.includes("\0")) {
    throw new Error("文件路径包含非法空字符");
  }
  if (path.isAbsolute(filePath) || /^[a-zA-Z]:/.test(filePath)) {
    throw new Error(`不允许使用绝对路径: ${filePath}`);
  }
  const normalizedRoot = path.resolve(repoRoot);
  const resolved = path.resolve(normalizedRoot, filePath);
  const rel = path.relative(normalizedRoot, resolved);
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    throw new Error(`文件路径超出仓库根目录: ${filePath}`);
  }
  return filePath.replace(/\\/g, "/");
}

function stripTrailingCr(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

export function parseUnifiedDiffHunks(rawPatch: string): {
  binary: boolean;
  fileHeader: string[];
  hunks: DiffHunk[];
} {
  if (!rawPatch) {
    return { binary: false, fileHeader: [], hunks: [] };
  }
  const rawLines = rawPatch.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const fileHeader: string[] = [];
  const hunks: DiffHunk[] = [];
  let binary = false;
  let current: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const rawLine of rawLines) {
    const clean = stripTrailingCr(rawLine);
    if (!current) {
      if (
        clean.startsWith("Binary files ") ||
        clean === "GIT binary patch"
      ) {
        binary = true;
      }
      const match = HUNK_HEADER_RE.exec(clean);
      if (match) {
        oldLine = Number(match[1]);
        const oldCount = match[2] !== undefined ? Number(match[2]) : 1;
        newLine = Number(match[3]);
        const newCount = match[4] !== undefined ? Number(match[4]) : 1;
        current = {
          index: hunks.length,
          header: rawLine,
          oldStart: oldLine,
          oldCount,
          newStart: newLine,
          newCount,
          lines: [],
          rawLines: []
        };
        hunks.push(current);
      } else {
        fileHeader.push(rawLine);
      }
      continue;
    }

    const match = HUNK_HEADER_RE.exec(clean);
    if (match) {
      oldLine = Number(match[1]);
      const oldCount = match[2] !== undefined ? Number(match[2]) : 1;
      newLine = Number(match[3]);
      const newCount = match[4] !== undefined ? Number(match[4]) : 1;
      current = {
        index: hunks.length,
        header: rawLine,
        oldStart: oldLine,
        oldCount,
        newStart: newLine,
        newCount,
        lines: [],
        rawLines: []
      };
      hunks.push(current);
      continue;
    }

    if (clean.startsWith("\\")) {
      current.rawLines.push(rawLine);
      current.lines.push({
        type: "meta",
        content: clean
      });
    } else if (clean.startsWith("+")) {
      current.rawLines.push(rawLine);
      current.lines.push({
        type: "add",
        content: clean.slice(1),
        newLine
      });
      newLine += 1;
    } else if (clean.startsWith("-")) {
      current.rawLines.push(rawLine);
      current.lines.push({
        type: "del",
        content: clean.slice(1),
        oldLine
      });
      oldLine += 1;
    } else if (clean.startsWith(" ") || clean === "") {
      current.rawLines.push(rawLine === "" ? " " : rawLine);
      current.lines.push({
        type: "context",
        content: clean.startsWith(" ") ? clean.slice(1) : "",
        oldLine,
        newLine
      });
      oldLine += 1;
      newLine += 1;
    } else {
      // Unexpected trailing metadata (e.g. next file header) ends current hunk.
      current = null;
    }
  }

  return { binary, fileHeader, hunks };
}

export function buildSingleHunkPatch(fileHeader: string[], hunk: DiffHunk): string {
  const hasFrom = fileHeader.some((l) => stripTrailingCr(l).startsWith("--- "));
  const hasTo = fileHeader.some((l) => stripTrailingCr(l).startsWith("+++ "));
  if (!hasFrom || !hasTo) {
    throw new Error("Diff 文件头缺失 ---/+++ 信息，无法构建单块补丁");
  }
  return [...fileHeader, hunk.header, ...hunk.rawLines].join("\n") + "\n";
}

function runGitWithStdin(
  cwd: string,
  args: string[],
  stdinText: string,
  timeoutMs = 30_000
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("git", ["-C", cwd, ...args], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.quotepath",
        GIT_CONFIG_VALUE_0: "false"
      }
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let finished = false;
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try {
        child.kill();
      } catch {
        // ignore kill errors
      }
      resolve({ code: 1, stdout: "", stderr: "Git 命令执行超时" });
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ code: 1, stdout: "", stderr: err.message });
    });
    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({
        code: typeof code === "number" ? code : 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8")
      });
    });

    if (child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE if git exits before consuming stdin.
      });
      child.stdin.end(stdinText, "utf8");
    }
  });
}

export async function buildWorkingTreeFileDiff(
  repoRoot: string,
  filePath: string,
  mode: "unstaged" | "staged" | "untracked",
  runGit: RunGitFn
): Promise<WorkingTreeFileDiff> {
  const safePath = assertSafeRepoRelativePath(repoRoot, filePath);

  if (mode === "untracked") {
    const fullPath = path.join(path.resolve(repoRoot), safePath);
    const stat = await fsp.lstat(fullPath);
    if (!stat.isFile()) {
      return {
        path: safePath,
        mode,
        binary: false,
        truncated: false,
        diffHash: "",
        fileHeader: [],
        hunks: [],
        rawPatch: ""
      };
    }
    const truncated = stat.size > MAX_UNTRACKED_BYTES;
    const handle = await fsp.open(fullPath, "r");
    let buf: Buffer;
    try {
      const readLen = Math.min(stat.size, MAX_UNTRACKED_BYTES);
      buf = Buffer.alloc(readLen);
      await handle.read(buf, 0, readLen, 0);
    } finally {
      await handle.close();
    }
    if (buf.includes(0)) {
      return {
        path: safePath,
        mode,
        binary: true,
        truncated,
        diffHash: sha256Short(buf),
        fileHeader: [],
        hunks: [],
        rawPatch: ""
      };
    }
    const text = buf.toString("utf8");
    const lines = text.split("\n");
    const hasTrailingNewline = text.endsWith("\n");
    if (hasTrailingNewline) lines.pop();
    const header = [
      `diff --git a/${safePath} b/${safePath}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/${safePath}`
    ];
    if (lines.length === 0) {
      const rawPatch = header.join("\n") + "\n";
      return {
        path: safePath,
        mode,
        binary: false,
        truncated,
        diffHash: sha256Short(rawPatch),
        fileHeader: header,
        hunks: [],
        rawPatch
      };
    }
    const added = lines.map((l) => `+${l}`);
    if (!hasTrailingNewline) {
      added.push("\\ No newline at end of file");
    }
    const hunkHeader = `@@ -0,0 +1,${lines.length} @@`;
    const rawPatch = [...header, hunkHeader, ...added].join("\n") + "\n";
    const parsed = parseUnifiedDiffHunks(rawPatch);
    return {
      path: safePath,
      mode,
      binary: false,
      truncated,
      diffHash: sha256Short(rawPatch),
      fileHeader: parsed.fileHeader,
      hunks: parsed.hunks,
      rawPatch
    };
  }

  const diffArgs = [
    "--no-optional-locks",
    "--literal-pathspecs",
    "diff",
    ...(mode === "staged" ? ["--cached"] : []),
    "--no-ext-diff",
    "--no-color",
    "--unified=3",
    "--",
    safePath
  ];
  const res = await runGit(repoRoot, diffArgs, { allowFailure: true });
  const rawFull = res.stdout || "";
  const truncated = rawFull.length > MAX_DIFF_BYTES;
  const rawPatch = truncated ? rawFull.slice(0, MAX_DIFF_BYTES) : rawFull;
  const parsed = parseUnifiedDiffHunks(rawPatch);

  return {
    path: safePath,
    mode,
    binary: parsed.binary,
    truncated,
    diffHash: sha256Short(rawFull),
    fileHeader: parsed.fileHeader,
    hunks: parsed.hunks,
    rawPatch
  };
}

export async function applyWorkingTreeHunk(
  repoRoot: string,
  filePath: string,
  hunkIndex: number,
  direction: "stage" | "unstage",
  runGit: RunGitFn,
  options?: { diffHash?: string; expectedHeader?: string }
): Promise<void> {
  const safePath = assertSafeRepoRelativePath(repoRoot, filePath);
  if (!Number.isInteger(hunkIndex) || hunkIndex < 0) {
    throw new Error("无效的代码块索引（hunkIndex）");
  }
  const mode = direction === "stage" ? "unstaged" : "staged";
  const diffArgs = [
    "--no-optional-locks",
    "--literal-pathspecs",
    "diff",
    ...(mode === "staged" ? ["--cached"] : []),
    "--no-ext-diff",
    "--no-color",
    "--unified=3",
    "--",
    safePath
  ];
  const res = await runGit(repoRoot, diffArgs, { allowFailure: true });
  if (res.code !== 0) {
    throw new Error((res.stderr || res.stdout || "读取文件 Diff 失败").trim());
  }
  const rawOut = res.stdout || "";
  const currentDiffHash = sha256Short(rawOut);
  if (options?.diffHash && options.diffHash !== currentDiffHash) {
    throw new Error("文件差异已变化（可能刚暂存了其他代码块或文件已被修改），请刷新后重试");
  }
  const parsed = parseUnifiedDiffHunks(rawOut);
  if (parsed.binary) {
    throw new Error("二进制文件不支持按块暂存，请直接暂存或取消暂存整个文件");
  }
  if (direction === "stage" && parsed.hunks.length === 0) {
    const statusRes = await runGit(
      repoRoot,
      ["--no-optional-locks", "--literal-pathspecs", "status", "--porcelain=v1", "--", safePath],
      { allowFailure: true }
    );
    if (/^\?\? /m.test(statusRes.stdout || "")) {
      throw new Error("未跟踪新文件不支持单块暂存，请使用整文件暂存");
    }
  }
  const hunk = parsed.hunks[hunkIndex];
  if (!hunk) {
    throw new Error(`找不到索引为 ${hunkIndex} 的代码块（可能文件已变更，请刷新后重试）`);
  }
  if (
    options?.expectedHeader &&
    hunk.header.replace(/\r$/, "") !== options.expectedHeader.replace(/\r$/, "")
  ) {
    throw new Error("目标代码块位置已变化，请刷新后重试");
  }
  const patch = buildSingleHunkPatch(parsed.fileHeader, hunk);
  const applyArgs = [
    "apply",
    "--cached",
    ...(direction === "unstage" ? ["--reverse"] : []),
    "--whitespace=nowarn",
    "-"
  ];
  const applyRes = await runGitWithStdin(repoRoot, applyArgs, patch);
  if (applyRes.code !== 0) {
    const detail = (applyRes.stderr || applyRes.stdout || "未知错误").trim();
    throw new Error(
      `${direction === "stage" ? "暂存代码块" : "取消暂存代码块"}失败: ${detail}`
    );
  }
}

export type { DiffHunkLine };
