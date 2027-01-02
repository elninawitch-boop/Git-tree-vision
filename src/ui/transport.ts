import { App, applyDocumentTheme, applyHostFonts } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { extractStandaloneTokenFromHash, resolveSafeHttpRpcEndpoint } from "./transport-helpers";

export type WorkbenchHostKind = "mcp-app" | "vscode-webview" | "http-standalone";

export interface HostCapabilities {
  canSendMessage: boolean;
  canUpdateContext: boolean;
  canOpenHostFile: boolean;
}

export interface HostContextSnapshot {
  theme?: "dark" | "light";
  fontsCss?: string;
}

export interface RepoChangeEvent {
  repoRoot?: string;
  branch?: string;
  headSha?: string;
  refsHash?: string;
  workingTreeTotal?: number;
  version?: string;
}

export interface TransportConnectCallbacks {
  onHydrate: (bundle: any) => void;
  onContextChange: (ctx: HostContextSnapshot) => void;
}

export interface TransportConnectResult {
  capabilities: HostCapabilities;
  initialContext: HostContextSnapshot;
}

/**
 * Platform-agnostic Frontend Transport Interface.
 * Decouples UI views (`app.ts`, `canvas.ts`) from any specific IDE / Harness SDK
 * (Antigravity MCP Apps, VS Code Webview `acquireVsCodeApi`, Electron IPC, or standalone HTTP).
 */
export interface Transport {
  readonly kind: WorkbenchHostKind;
  connect(callbacks: TransportConnectCallbacks): Promise<TransportConnectResult>;
  invoke<T = any>(command: string, args?: Record<string, unknown>): Promise<T>;
  applyTheme(theme: "dark" | "light"): void;
  sendMessage(text: string): Promise<void>;
  updateModelContext(text: string): Promise<void>;
  openHostFile(fileUri: string): Promise<void>;
  openExternalTerminal(cwd: string): Promise<{ message?: string }>;
  subscribeRepoEvents?(onEvent: (ev: RepoChangeEvent) => void): () => void;
}

function injectCustomFontsCss(cssText?: string): void {
  if (!cssText) return;
  applyHostFonts(cssText);
}

/**
 * 1. Antigravity / Standard MCP Apps Transport (`@modelcontextprotocol/ext-apps`)
 */
export class McpAppTransport implements Transport {
  readonly kind: WorkbenchHostKind = "mcp-app";
  private readonly app = new App({ name: "Git Graph", version: "1.3.0" }, {});

  async connect(callbacks: TransportConnectCallbacks): Promise<TransportConnectResult> {
    this.app.ontoolresult = (result) => {
      if (result.structuredContent) {
        callbacks.onHydrate(result.structuredContent);
      }
    };

    this.app.onhostcontextchanged = (ctx) => {
      const fontsCss = ctx.styles?.css?.fonts;
      if (fontsCss) injectCustomFontsCss(fontsCss);
      callbacks.onContextChange({
        theme: ctx.theme ? (ctx.theme === "light" ? "light" : "dark") : undefined,
        fontsCss
      });
    };

    await this.app.connect();

    const caps = this.app.getHostCapabilities();
    const ctx = this.app.getHostContext();
    const fontsCss = ctx?.styles?.css?.fonts;
    if (fontsCss) injectCustomFontsCss(fontsCss);

    return {
      capabilities: {
        canSendMessage: Boolean(caps?.message),
        canUpdateContext: Boolean(caps?.updateModelContext),
        canOpenHostFile: true
      },
      initialContext: {
        theme: ctx?.theme ? (ctx.theme === "light" ? "light" : "dark") : undefined,
        fontsCss
      }
    };
  }

  async invoke<T = any>(command: string, args: Record<string, unknown> = {}): Promise<T> {
    const res = await this.app.callServerTool({ name: command, arguments: args });
    if (res.isError) {
      const errText =
        res.content
          ?.map((c: any) => ("text" in c ? c.text : ""))
          .filter(Boolean)
          .join("\n") || "调用后端服务失败";
      throw new Error(errText);
    }
    return (res.structuredContent ?? {}) as T;
  }

  applyTheme(theme: "dark" | "light"): void {
    applyDocumentTheme(theme);
  }

  async sendMessage(text: string): Promise<void> {
    await this.app.sendMessage({
      role: "user",
      content: [{ type: "text", text }]
    });
  }

  async updateModelContext(text: string): Promise<void> {
    await this.app.updateModelContext({
      content: [{ type: "text", text }]
    });
  }

  async openHostFile(fileUri: string): Promise<void> {
    const sendCustomRequest = this.app.request.bind(this.app) as (
      request: { method: string; params?: Record<string, unknown> },
      schema: z.ZodTypeAny
    ) => Promise<unknown>;

    await sendCustomRequest(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri: fileUri }
      },
      z.object({ isError: z.boolean().optional() }).passthrough()
    );
  }

  openExternalTerminal(cwd: string): Promise<{ message?: string }> {
    return this.invoke("app_git_action", { path: cwd, action: "open_terminal" });
  }
}

interface VsCodeWebviewApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}

/**
 * 2. VS Code Extension Webview Transport (`acquireVsCodeApi` postMessage bridge)
 * Ready for mounting `dist/app.html` directly inside a VS Code WebviewPanel / WebviewView
 * backed by `GitWorkbenchEngine.invoke(command, args)` in the Extension Host.
 */
export class VsCodeWebviewTransport implements Transport {
  readonly kind: WorkbenchHostKind = "vscode-webview";
  private readonly vscode: VsCodeWebviewApi;
  private seq = 0;
  private readonly pending = new Map<
    string,
    { resolve: (val: any) => void; reject: (err: Error) => void }
  >();

  constructor(vscodeApi: VsCodeWebviewApi) {
    this.vscode = vscodeApi;
  }

  async connect(callbacks: TransportConnectCallbacks): Promise<TransportConnectResult> {
    window.addEventListener("message", (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "git-workbench-rpc-result" && typeof msg.id === "string") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.ok === false) {
          entry.reject(new Error(msg.error || "VS Code 扩展后端调用失败"));
        } else {
          entry.resolve(msg.data ?? {});
        }
      } else if (msg.type === "git-workbench-hydrate" && msg.bundle) {
        callbacks.onHydrate(msg.bundle);
      } else if (msg.type === "git-workbench-theme") {
        callbacks.onContextChange({
          theme: msg.theme === "light" ? "light" : "dark"
        });
      }
    });

    const detectVsCodeTheme = (): "dark" | "light" =>
      document.body.classList.contains("vscode-light") ? "light" : "dark";

    const observer = new MutationObserver(() => {
      callbacks.onContextChange({ theme: detectVsCodeTheme() });
    });
    observer.observe(document.body, { attributes: true, attributeFilter: ["class"] });

    this.vscode.postMessage({ type: "git-workbench-ready" });

    return {
      capabilities: {
        canSendMessage: false,
        canUpdateContext: false,
        canOpenHostFile: true
      },
      initialContext: {
        theme: detectVsCodeTheme()
      }
    };
  }

  invoke<T = any>(command: string, args: Record<string, unknown> = {}): Promise<T> {
    const id = `rpc_${++this.seq}_${Date.now()}`;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.vscode.postMessage({
        type: "git-workbench-rpc",
        id,
        command,
        args
      });
    });
  }

  applyTheme(theme: "dark" | "light"): void {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
  }

  async sendMessage(_text: string): Promise<void> {
    // No-op unless wired to VS Code Chat participant
  }

  async updateModelContext(_text: string): Promise<void> {
    // No-op in standalone VS Code webview
  }

  async openHostFile(fileUri: string): Promise<void> {
    this.vscode.postMessage({
      type: "git-workbench-open-file",
      uri: fileUri
    });
  }

  async openExternalTerminal(cwd: string): Promise<{ message?: string }> {
    this.vscode.postMessage({ type: "git-workbench-open-terminal", cwd });
    return { message: "已在 VS Code 终端中打开" };
  }
}

/**
 * 3. Standalone HTTP / Desktop App Transport (`POST /api/rpc`)
 * Ready for running `GitWorkbenchEngine` inside a lightweight local Node HTTP server, Tauri, or Electron shell.
 */
export class HttpStandaloneTransport implements Transport {
  readonly kind: WorkbenchHostKind = "http-standalone";
  private readonly endpoint: string;
  private readonly token?: string;

  constructor(endpoint = "/api/rpc", token?: string) {
    this.endpoint = endpoint;
    this.token = token ?? (typeof window !== "undefined" ? extractStandaloneTokenFromHash(window.location.hash) : undefined);
  }

  async connect(_callbacks: TransportConnectCallbacks): Promise<TransportConnectResult> {
    if (typeof window !== "undefined" && extractStandaloneTokenFromHash(window.location.hash)) {
      try {
        window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
      } catch {
        // ignore history API restriction
      }
    }
    const prefersLight =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: light)").matches;

    return {
      capabilities: {
        canSendMessage: false,
        canUpdateContext: false,
        canOpenHostFile: false
      },
      initialContext: {
        theme: prefersLight ? "light" : "dark"
      }
    };
  }

  async invoke<T = any>(command: string, args: Record<string, unknown> = {}): Promise<T> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.token) headers["X-GTV-Token"] = this.token;
    const res = await fetch(this.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ command, args })
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || (json && json.ok === false)) {
      throw new Error(json?.error || `HTTP RPC 调用失败 (${res.status})`);
    }
    return ((json && "data" in json && "ok" in json ? json.data : json) ?? {}) as T;
  }

  applyTheme(theme: "dark" | "light"): void {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
  }

  async sendMessage(_text: string): Promise<void> {
    // Not applicable in standalone browser mode
  }

  async updateModelContext(_text: string): Promise<void> {
    // Not applicable in standalone browser mode
  }

  async openHostFile(_fileUri: string): Promise<void> {
    throw new Error("当前独立网页模式未关联外部 IDE 编辑器");
  }

  openExternalTerminal(cwd: string): Promise<{ message?: string }> {
    return this.invoke("app_git_action", { path: cwd, action: "open_terminal" });
  }

  subscribeRepoEvents(onEvent: (ev: RepoChangeEvent) => void): () => void {
    let closed = false;
    let controller: AbortController | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 1500;

    const connectLoop = async () => {
      while (!closed) {
        controller = new AbortController();
        try {
          const headers: Record<string, string> = { Accept: "text/event-stream" };
          if (this.token) headers["X-GTV-Token"] = this.token;
          const res = await fetch("/api/events", {
            method: "GET",
            headers,
            signal: controller.signal
          });
          if (!res.ok || !res.body) {
            throw new Error(`SSE HTTP ${res.status}`);
          }
          backoffMs = 1500;
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          while (!closed) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const frames = buffer.split(/\r?\n\r?\n/);
            buffer = frames.pop() ?? "";
            for (const frame of frames) {
              const dataLines = frame
                .split(/\r?\n/)
                .filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).trim());
              if (dataLines.length === 0) continue;
              try {
                const parsed = JSON.parse(dataLines.join("\n")) as RepoChangeEvent;
                onEvent(parsed);
              } catch {
                // ignore malformed SSE frame
              }
            }
          }
        } catch {
          // reconnect with backoff unless closed
        }
        if (closed) break;
        await new Promise<void>((resolve) => {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            resolve();
          }, backoffMs);
        });
        backoffMs = Math.min(5000, backoffMs + 1000);
      }
    };

    void connectLoop();
    return () => {
      closed = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      controller?.abort();
    };
  }
}

/**
 * Auto-detects the current host runtime and returns the appropriate `Transport` adapter.
 */
export function createTransport(): Transport {
  const win = window as unknown as {
    __GIT_WORKBENCH_TRANSPORT__?: Transport;
    __GIT_WORKBENCH_STANDALONE__?: boolean;
    __GIT_WORKBENCH_RPC_URL__?: string;
    acquireVsCodeApi?: () => VsCodeWebviewApi;
  };

  if (win.__GIT_WORKBENCH_TRANSPORT__) {
    return win.__GIT_WORKBENCH_TRANSPORT__;
  }

  if (typeof win.acquireVsCodeApi === "function") {
    return new VsCodeWebviewTransport(win.acquireVsCodeApi());
  }

  const params = new URLSearchParams(window.location.search);
  const isHttpPage = window.location.protocol === "http:" || window.location.protocol === "https:";
  if (win.__GIT_WORKBENCH_STANDALONE__ || (isHttpPage && params.get("transport") === "http")) {
    const safeEndpoint = resolveSafeHttpRpcEndpoint(
      win.__GIT_WORKBENCH_RPC_URL__ || params.get("rpc"),
      window.location.protocol
    );
    return new HttpStandaloneTransport(safeEndpoint);
  }

  return new McpAppTransport();
}
