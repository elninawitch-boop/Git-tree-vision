import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { promisify } from "node:util";

import type { GithubTokenSource, WorkbenchState } from "./types";

const execFileAsync = promisify(execFile);

/** Run a short-lived helper binary (e.g. `gh`) without ever blocking on user input. */
export async function runHelper(
  cmd: string,
  args: string[],
  timeoutMs = 4_000
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync(cmd, args, {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 256 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" }
    });
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err: any) {
    return {
      code: typeof err?.code === "number" ? err.code : 1,
      stdout: typeof err?.stdout === "string" ? err.stdout : "",
      stderr: typeof err?.stderr === "string" ? err.stderr : err?.message ?? ""
    };
  }
}

/**
 * Read a stored https://github.com credential from the user's Git credential helper
 * (Git Credential Manager, macOS Keychain, libsecret, `store`, ...) without prompting.
 * Resolves to undefined when nothing is stored or the helper is unavailable.
 */
export function readGitCredentialHelperToken(): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value?: string) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("git", ["-c", "credential.interactive=never", "credential", "fill"], {
        cwd: os.homedir(),
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      });
    } catch {
      return finish();
    }
    let stdout = "";
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish();
    }, 5_000);
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.on("error", () => {
      clearTimeout(timer);
      finish();
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return finish();
      const match = /^password=(.+)$/m.exec(stdout);
      finish(match && match[1].trim() ? match[1].trim() : undefined);
    });
    child.stdin?.end("protocol=https\nhost=github.com\n\n");
  });
}

export function scrubSecrets(text: string, token?: string, basicAuth?: string): string {
  let out = text;
  if (basicAuth) out = out.split(basicAuth).join("***");
  if (token) out = out.split(token).join("***");
  return out;
}

/**
 * Manages GitHub token resolution without persisting tokens into `state.json`.
 * Priority: explicit -> session memory -> GITHUB_TOKEN env -> secrets.json (opt-in) ->
 * `gh auth token` -> Git credential helper.
 */
export class TokenStore {
  private externalTokenCache?: { token?: string; source: GithubTokenSource; at: number };

  constructor(
    private readonly secretsFile: string,
    private readonly getState: () => WorkbenchState,
    private readonly writePrivateJson: (file: string, value: unknown) => void
  ) {}

  clearExternalCache(): void {
    this.externalTokenCache = undefined;
  }

  readStoredToken(): string | undefined {
    try {
      if (!fs.existsSync(this.secretsFile)) return undefined;
      const raw = JSON.parse(fs.readFileSync(this.secretsFile, "utf8"));
      const token = typeof raw.githubToken === "string" ? raw.githubToken.trim() : "";
      return token || undefined;
    } catch {
      return undefined;
    }
  }

  writeSecrets(token: string | undefined): void {
    try {
      if (token) {
        this.writePrivateJson(this.secretsFile, { githubToken: token });
      } else {
        fs.rmSync(this.secretsFile, { force: true });
      }
    } catch {
      // ignore write failures
    }
  }

  /** Cheap synchronous check for status payloads (never spawns helper processes). */
  hasConfiguredToken(): boolean {
    return Boolean(
      this.getState().githubToken?.trim() ||
        process.env.GITHUB_TOKEN?.trim() ||
        this.readStoredToken() ||
        this.externalTokenCache?.token
    );
  }

  async resolveToken(explicit?: string): Promise<{ token?: string; source: GithubTokenSource }> {
    const direct = explicit?.trim();
    if (direct) return { token: direct, source: "explicit" };
    const session = this.getState().githubToken?.trim();
    if (session) return { token: session, source: "session" };
    const env = process.env.GITHUB_TOKEN?.trim();
    if (env) return { token: env, source: "env" };
    const stored = this.readStoredToken();
    if (stored) return { token: stored, source: "secrets" };
    return this.resolveExternalToken();
  }

  private async resolveExternalToken(): Promise<{ token?: string; source: GithubTokenSource }> {
    const now = Date.now();
    if (this.externalTokenCache && now - this.externalTokenCache.at < 60_000) {
      return { token: this.externalTokenCache.token, source: this.externalTokenCache.source };
    }
    let resolved: { token?: string; source: GithubTokenSource } = { source: "none" };

    // 1) GitHub CLI — reuses an existing `gh auth login` session; nothing is stored by this plugin.
    const gh = await runHelper("gh", ["auth", "token"]);
    if (gh.code === 0 && gh.stdout.trim()) {
      resolved = { token: gh.stdout.trim(), source: "gh" };
    } else {
      // 2) Git credential helper — reuses the credential `git push` already uses.
      const helperToken = await readGitCredentialHelperToken();
      if (helperToken) resolved = { token: helperToken, source: "credential-helper" };
    }
    this.externalTokenCache = { ...resolved, at: now };
    return resolved;
  }
}
