import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function findChromeExecutable() {
  const candidates = [];
  if (process.env.CHROME_PATH?.trim()) {
    candidates.push(process.env.CHROME_PATH.trim());
  }
  if (process.platform === "win32") {
    candidates.push(
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
      "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium"
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome-stable",
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser"
    );
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function launchHeadlessBrowser(options = {}) {
  const exe = options.executablePath || findChromeExecutable();
  if (!exe) {
    throw new Error("No Chromium/Chrome/Edge executable found. Set CHROME_PATH env var.");
  }

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "gtv-e2e-chrome-"));
  const args = [
    "--headless=new",
    "--no-sandbox",
    "--disable-crash-reporter",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-extensions",
    "--window-size=1280,900",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "about:blank"
  ];

  const proc = spawn(exe, args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });

  const wsUrl = await new Promise((resolve, reject) => {
    let stderrBuf = "";
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`Timed out waiting for Chrome DevTools URL. stderr:\n${stderrBuf}`));
    }, 15_000);
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited prematurely with code ${code}. stderr:\n${stderrBuf}`));
    });
    proc.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
  });

  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = (err) => reject(err);
  });

  let nextId = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(String(event.data));
    if (typeof msg.id === "number") {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        entry.resolve(msg.result);
      }
    }
  };

  function send(method, params = {}, sessionId) {
    const id = ++nextId;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify(payload));
    });
  }

  const targetsRes = await send("Target.getTargets");
  let pageTarget = targetsRes.targetInfos.find((t) => t.type === "page");
  if (!pageTarget) {
    const created = await send("Target.createTarget", { url: "about:blank" });
    pageTarget = { targetId: created.targetId };
  }
  const { sessionId } = await send("Target.attachToTarget", {
    targetId: pageTarget.targetId,
    flatten: true
  });

  await send("Page.enable", {}, sessionId);
  await send("Runtime.enable", {}, sessionId);

  async function evaluate(expression) {
    const res = await send(
      "Runtime.evaluate",
      {
        expression,
        awaitPromise: true,
        returnByValue: true
      },
      sessionId
    );
    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        "Runtime.evaluate exception";
      throw new Error(desc);
    }
    return res.result?.value;
  }

  async function navigate(url) {
    await send("Page.navigate", { url }, sessionId);
    await waitFor("document.readyState === 'complete'", 10_000);
  }

  async function waitFor(conditionExpr, timeoutMs = 8_000, intervalMs = 80) {
    const deadline = Date.now() + timeoutMs;
    let lastErr;
    while (Date.now() < deadline) {
      try {
        const val = await evaluate(`Boolean(${conditionExpr})`);
        if (val) return true;
      } catch (err) {
        lastErr = err;
      }
      await sleep(intervalMs);
    }
    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for: ${conditionExpr}${lastErr ? ` (last error: ${lastErr.message})` : ""}`
    );
  }

  async function click(selector) {
    const box = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "center" });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
    })()`);
    if (!box || box.width === 0 || box.height === 0) {
      throw new Error(`Element not visible for click: ${selector}`);
    }
    await send(
      "Input.dispatchMouseEvent",
      { type: "mouseMoved", x: box.x, y: box.y },
      sessionId
    );
    await send(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 },
      sessionId
    );
    await send(
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 },
      sessionId
    );
  }

  async function dispatchMouse(type, x, y, extra = {}) {
    await send(
      "Input.dispatchMouseEvent",
      { type, x, y, ...extra },
      sessionId
    );
  }

  async function dragPoints(from, to, steps = 10, modifiers = 0) {
    await send(
      "Input.dispatchMouseEvent",
      { type: "mouseMoved", x: from.x, y: from.y, modifiers },
      sessionId
    );
    await send(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x: from.x, y: from.y, button: "left", clickCount: 1, modifiers },
      sessionId
    );
    await sleep(60);
    for (let i = 1; i <= steps; i++) {
      const x = from.x + ((to.x - from.x) * i) / steps;
      const y = from.y + ((to.y - from.y) * i) / steps;
      await send(
        "Input.dispatchMouseEvent",
        { type: "mouseMoved", x, y, button: "left", buttons: 1, modifiers },
        sessionId
      );
      await sleep(20);
    }
    await sleep(60);
    await send(
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x: to.x, y: to.y, button: "left", clickCount: 1, modifiers },
      sessionId
    );
  }

  async function close() {
    try {
      ws.close();
    } catch {
      // ignore ws close errors
    }
    try {
      proc.kill();
    } catch {
      // ignore kill errors
    }
    await sleep(200);
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // ignore profile cleanup race on Windows
    }
  }

  return { navigate, evaluate, waitFor, click, dragPoints, dispatchMouse, close };
}
