import { escapeHtml } from "./render-github";
import type { Transport } from "./transport";

export interface TerminalContext {
  cwd: string;
  branch: string;
  isGitRepo: boolean;
}

export interface TerminalCallbacks {
  getContext: () => TerminalContext;
  onRepoUpdated: (local: any, recentPaths?: string[]) => void;
  onShowToast: (msg: string, isError?: boolean) => void;
  onVisibilityChange?: (open: boolean) => void;
}

interface TerminalCommandResult {
  terminal?: {
    command?: string;
    cwd?: string;
    code?: number;
    exitCode?: number;
    stdout?: string;
    stderr?: string;
    durationMs?: number;
  };
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  code?: number;
  durationMs?: number;
  local?: any;
  recentPaths?: string[];
  message?: string;
}

const MIN_HEIGHT = 140;
const MAX_HEIGHT = 460;
const DEFAULT_HEIGHT = 220;

const QUICK_COMMANDS = [
  "git status",
  "git push",
  "git pull",
  "git log --oneline -8"
];

const AUTH_FAILURE_RE =
  /authentication failed|could not read username|terminal prompts disabled|permission denied|password/i;

export class WorkbenchTerminal {
  private readonly container: HTMLElement;
  private readonly transport: Pick<Transport, "invoke" | "openExternalTerminal">;
  private readonly callbacks: TerminalCallbacks;

  private openState = false;
  private running = false;
  private currentHeight = DEFAULT_HEIGHT;
  private history: string[] = [];
  private historyIndex = -1;
  private draftInput = "";

  private cwdEl!: HTMLElement;
  private branchEl!: HTMLElement;
  private outputEl!: HTMLElement;
  private inputEl!: HTMLInputElement;
  private runBtn!: HTMLButtonElement;
  private extBtn!: HTMLButtonElement;

  constructor(
    container: HTMLElement,
    transport: Pick<Transport, "invoke" | "openExternalTerminal">,
    callbacks: TerminalCallbacks
  ) {
    this.container = container;
    this.transport = transport;
    this.callbacks = callbacks;
    this.render();
    this.syncContext();
  }

  private render(): void {
    this.container.classList.add("wb-terminal-drawer");
    this.container.style.height = `${this.currentHeight}px`;
    this.container.hidden = true;

    const chipsHtml = QUICK_COMMANDS.map(
      (cmd) =>
        `<button type="button" class="wb-term-chip" data-cmd="${escapeHtml(cmd)}">${escapeHtml(cmd)}</button>`
    ).join("");

    this.container.innerHTML = `
      <div class="wb-term-resize-handle" title="拖动调整终端高度" role="separator" aria-orientation="horizontal"></div>
      <div class="wb-term-header">
        <span class="wb-term-title">&gt;_ 交互终端</span>
        <span class="wb-term-cwd" title=""></span>
        <span class="wb-term-branch"></span>
        <div class="wb-term-chips">${chipsHtml}</div>
        <div class="wb-term-actions">
          <button type="button" class="wb-term-btn" data-action="external" title="在系统终端中打开当前目录">↗ 系统终端</button>
          <button type="button" class="wb-term-btn" data-action="clear" title="清空输出 (Ctrl+L)">清空</button>
          <button type="button" class="wb-term-btn" data-action="close" title="关闭终端">✕</button>
        </div>
      </div>
      <div class="wb-term-output" role="log" aria-live="polite">
        <div class="wb-term-welcome">输入 Git 或 Shell 命令，按 Enter 执行。支持 ↑/↓ 历史记录与 Ctrl+L 清屏。需要交互输入密码/令牌时可点击右上角 <strong>↗ 系统终端</strong>。</div>
      </div>
      <div class="wb-term-input-row">
        <span class="wb-term-prompt">$</span>
        <input type="text" class="wb-term-input" placeholder="输入命令，例如 git status / git pull / git push" autocomplete="off" spellcheck="false" />
        <button type="button" class="wb-term-btn wb-term-run-btn" data-action="run">执行</button>
      </div>
    `;

    this.cwdEl = this.container.querySelector(".wb-term-cwd") as HTMLElement;
    this.branchEl = this.container.querySelector(".wb-term-branch") as HTMLElement;
    this.outputEl = this.container.querySelector(".wb-term-output") as HTMLElement;
    this.inputEl = this.container.querySelector(".wb-term-input") as HTMLInputElement;
    this.runBtn = this.container.querySelector('[data-action="run"]') as HTMLButtonElement;
    this.extBtn = this.container.querySelector('[data-action="external"]') as HTMLButtonElement;

    this.bindResize();
    this.bindEvents();
  }

  private bindResize(): void {
    const handle = this.container.querySelector(".wb-term-resize-handle") as HTMLElement | null;
    if (!handle) return;

    handle.addEventListener("pointerdown", (event: PointerEvent) => {
      event.preventDefault();
      const startY = event.clientY;
      const startHeight = this.container.getBoundingClientRect().height || this.currentHeight;
      handle.setPointerCapture?.(event.pointerId);

      const onMove = (e: PointerEvent) => {
        const delta = startY - e.clientY;
        const next = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(startHeight + delta)));
        this.currentHeight = next;
        this.container.style.height = `${next}px`;
      };

      const onUp = () => {
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", onUp);
        handle.removeEventListener("pointercancel", onUp);
      };

      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", onUp);
      handle.addEventListener("pointercancel", onUp);
    });
  }

  private bindEvents(): void {
    this.container.querySelectorAll<HTMLButtonElement>(".wb-term-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        const cmd = chip.dataset.cmd?.trim();
        if (cmd) {
          void this.executeCommand(cmd);
        }
      });
    });

    this.extBtn.addEventListener("click", () => {
      void this.openExternal();
    });

    this.container.querySelector('[data-action="clear"]')?.addEventListener("click", () => {
      this.clearOutput();
    });

    this.container.querySelector('[data-action="close"]')?.addEventListener("click", () => {
      this.close();
    });

    this.runBtn.addEventListener("click", () => {
      const cmd = this.inputEl.value.trim();
      if (cmd) {
        void this.executeCommand(cmd);
      }
    });

    this.inputEl.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.ctrlKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === "l") {
        event.preventDefault();
        this.clearOutput();
        return;
      }

      if (event.key === "Enter") {
        event.preventDefault();
        const cmd = this.inputEl.value.trim();
        if (cmd) {
          void this.executeCommand(cmd);
        }
        return;
      }

      if (event.key === "ArrowUp") {
        if (this.history.length === 0) return;
        event.preventDefault();
        if (this.historyIndex === -1) {
          this.draftInput = this.inputEl.value;
          this.historyIndex = this.history.length - 1;
        } else if (this.historyIndex > 0) {
          this.historyIndex -= 1;
        }
        this.inputEl.value = this.history[this.historyIndex] ?? "";
        return;
      }

      if (event.key === "ArrowDown") {
        if (this.historyIndex === -1) return;
        event.preventDefault();
        if (this.historyIndex < this.history.length - 1) {
          this.historyIndex += 1;
          this.inputEl.value = this.history[this.historyIndex] ?? "";
        } else {
          this.historyIndex = -1;
          this.inputEl.value = this.draftInput;
        }
      }
    });
  }

  private setRunning(busy: boolean): void {
    this.running = busy;
    this.inputEl.disabled = busy;
    this.runBtn.disabled = busy;
    this.runBtn.textContent = busy ? "执行中…" : "执行";
  }

  private clearOutput(): void {
    this.outputEl.innerHTML = `<div class="wb-term-welcome">输出已清空。</div>`;
  }

  private async openExternal(): Promise<void> {
    const ctx = this.callbacks.getContext();
    if (!ctx.cwd) {
      this.callbacks.onShowToast("当前没有可用的工作目录", true);
      return;
    }
    try {
      const res = await this.transport.openExternalTerminal(ctx.cwd);
      this.callbacks.onShowToast(res?.message || "已在系统终端中打开");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.callbacks.onShowToast(`打开系统终端失败：${message}`, true);
    }
  }

  private async executeCommand(command: string): Promise<void> {
    if (this.running) return;

    const ctx = this.callbacks.getContext();
    if (!ctx.cwd) {
      this.callbacks.onShowToast("当前没有可用的工作目录", true);
      return;
    }

    if (this.history[this.history.length - 1] !== command) {
      this.history.push(command);
    }
    this.historyIndex = -1;
    this.draftInput = "";
    this.inputEl.value = "";

    const entry = document.createElement("div");
    entry.className = "wb-term-entry";
    entry.innerHTML = `
      <div class="wb-term-cmd-line"><span>$ ${escapeHtml(command)}</span><span class="wb-term-meta">running…</span></div>
    `;
    this.outputEl.appendChild(entry);
    this.outputEl.scrollTop = this.outputEl.scrollHeight;

    const metaEl = entry.querySelector(".wb-term-meta") as HTMLElement;
    this.setRunning(true);
    const startedAt = Date.now();

    try {
      const res = await this.transport.invoke<TerminalCommandResult>("app_git_action", {
        path: ctx.cwd,
        action: "run_terminal_command",
        command
      });

      const term = res?.terminal ?? res;
      const exitCode =
        typeof term?.exitCode === "number"
          ? term.exitCode
          : typeof term?.code === "number"
            ? term.code
            : 0;
      const durationMs =
        typeof term?.durationMs === "number" ? term.durationMs : Date.now() - startedAt;
      const stdout = typeof term?.stdout === "string" ? term.stdout : "";
      const stderr = typeof term?.stderr === "string" ? term.stderr : "";

      metaEl.textContent = `exit ${exitCode} · ${durationMs}ms`;
      if (exitCode !== 0) {
        metaEl.classList.add("error");
      }

      if (stdout) {
        const pre = document.createElement("pre");
        pre.className = "wb-term-stdout";
        pre.textContent = stdout;
        entry.appendChild(pre);
      }

      if (stderr) {
        const pre = document.createElement("pre");
        pre.className = "wb-term-stderr";
        pre.textContent = stderr;
        entry.appendChild(pre);
      }

      if (!stdout && !stderr && res?.message) {
        const pre = document.createElement("pre");
        pre.className = "wb-term-stdout";
        pre.textContent = res.message;
        entry.appendChild(pre);
      }

      if (AUTH_FAILURE_RE.test(stderr) || AUTH_FAILURE_RE.test(stdout)) {
        const hint = document.createElement("div");
        hint.className = "wb-term-hint";
        hint.innerHTML = `检测到认证或交互式提示失败，建议点击右上角 <strong>↗ 系统终端</strong> 完成登录/授权后重试。`;
        entry.appendChild(hint);
      }

      if (res?.local) {
        this.callbacks.onRepoUpdated(res.local, res.recentPaths);
        this.syncContext();
      }
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const message = err instanceof Error ? err.message : String(err);
      metaEl.textContent = `exit 1 · ${durationMs}ms`;
      metaEl.classList.add("error");

      const pre = document.createElement("pre");
      pre.className = "wb-term-stderr";
      pre.textContent = message;
      entry.appendChild(pre);

      if (AUTH_FAILURE_RE.test(message)) {
        const hint = document.createElement("div");
        hint.className = "wb-term-hint";
        hint.innerHTML = `检测到认证或交互式提示失败，建议点击右上角 <strong>↗ 系统终端</strong> 完成登录/授权后重试。`;
        entry.appendChild(hint);
      }
    } finally {
      this.setRunning(false);
      this.outputEl.scrollTop = this.outputEl.scrollHeight;
      if (this.openState) {
        this.inputEl.focus();
      }
    }
  }

  isOpen(): boolean {
    return this.openState;
  }

  toggle(): void {
    if (this.openState) {
      this.close();
    } else {
      this.open();
    }
  }

  open(prefillCommand?: string): void {
    this.openState = true;
    this.container.hidden = false;
    this.syncContext();
    if (typeof prefillCommand === "string") {
      this.inputEl.value = prefillCommand;
    }
    this.callbacks.onVisibilityChange?.(true);
    this.inputEl.focus();
  }

  close(): void {
    this.openState = false;
    this.container.hidden = true;
    this.callbacks.onVisibilityChange?.(false);
  }

  syncContext(): void {
    const ctx = this.callbacks.getContext();
    this.cwdEl.textContent = ctx.cwd || "未选择仓库";
    this.cwdEl.title = ctx.cwd || "";

    if (ctx.isGitRepo && ctx.branch) {
      this.branchEl.textContent = ctx.branch;
      this.branchEl.hidden = false;
    } else {
      this.branchEl.textContent = ctx.isGitRepo ? "HEAD" : "非 Git 仓库";
      this.branchEl.hidden = false;
    }
  }
}
