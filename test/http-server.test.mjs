import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { buildBrowserOpenSpec, parseCliArgs } from "../.tmp-test/cli-helpers.mjs";
import { startHttpWorkbenchServer } from "../.tmp-test/server-http.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const appHtmlPath = path.join(rootDir, "dist", "app.html");
const TMP_BASE = process.env.GTV_TEST_TMP || os.tmpdir();
const SHA1 = "a".repeat(40);

function createTempRepo() {
  fs.mkdirSync(TMP_BASE, { recursive: true });
  const root = fs.mkdtempSync(path.join(TMP_BASE, "gtv-http-"));
  const repo = path.join(root, "repo");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  execFileSync("git", ["-C", repo, "init", "-b", "main"], { encoding: "utf8" });
  execFileSync("git", ["-C", repo, "config", "user.name", "HTTP Test"], { encoding: "utf8" });
  execFileSync("git", ["-C", repo, "config", "user.email", "http@example.com"], { encoding: "utf8" });
  fs.writeFileSync(path.join(repo, "README.md"), "# HTTP Test\n", "utf8");
  execFileSync("git", ["-C", repo, "add", "."], { encoding: "utf8" });
  execFileSync("git", ["-C", repo, "commit", "-m", "initial"], { encoding: "utf8" });
  return {
    root,
    repo,
    dataDir,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
}

function sendRequest({ port, method = "GET", reqPath = "/", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers: {
          Host: `127.0.0.1:${port}`,
          ...headers
        }
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function hasAnyCorsHeader(headers) {
  return Object.keys(headers).some((k) => k.toLowerCase().startsWith("access-control-allow-"));
}

describe("Task 2.1 hardened standalone HTTP server", () => {
  it("enforces Host, Origin, Content-Type, method, token, and no-CORS defenses", async () => {
    const env = createTempRepo();
    const handle = await startHttpWorkbenchServer({
      port: 0,
      dataDir: env.dataDir,
      appHtmlPath,
      initialPath: env.repo
    });
    try {
      const validBody = JSON.stringify({ command: "app_get_state", args: {} });

      // 1. Missing token -> 401 & no CORS
      const noToken = await sendRequest({
        port: handle.port,
        method: "POST",
        reqPath: "/api/rpc",
        headers: { "Content-Type": "application/json" },
        body: validBody
      });
      assert.equal(noToken.status, 401);
      assert.equal(hasAnyCorsHeader(noToken.headers), false);

      // 2. Wrong token -> 401
      const badToken = await sendRequest({
        port: handle.port,
        method: "POST",
        reqPath: "/api/rpc",
        headers: { "Content-Type": "application/json", "X-GTV-Token": "wrong-token" },
        body: validBody
      });
      assert.equal(badToken.status, 401);
      assert.equal(hasAnyCorsHeader(badToken.headers), false);

      // 3. Invalid Host -> 403 on both GET / and POST /api/rpc
      const badHostGet = await sendRequest({
        port: handle.port,
        method: "GET",
        reqPath: "/",
        headers: { Host: `evil.com:${handle.port}` }
      });
      assert.equal(badHostGet.status, 403);

      const badHostRpc = await sendRequest({
        port: handle.port,
        method: "POST",
        reqPath: "/api/rpc",
        headers: {
          Host: `evil.com:${handle.port}`,
          "Content-Type": "application/json",
          "X-GTV-Token": handle.token
        },
        body: validBody
      });
      assert.equal(badHostRpc.status, 403);

      // 4. Cross-origin Origin -> 403
      const badOrigin = await sendRequest({
        port: handle.port,
        method: "POST",
        reqPath: "/api/rpc",
        headers: {
          Origin: "https://evil.com",
          "Content-Type": "application/json",
          "X-GTV-Token": handle.token
        },
        body: validBody
      });
      assert.equal(badOrigin.status, 403);

      // 5. Wrong Content-Type -> 415
      const badCt = await sendRequest({
        port: handle.port,
        method: "POST",
        reqPath: "/api/rpc",
        headers: {
          "Content-Type": "text/plain",
          "X-GTV-Token": handle.token
        },
        body: validBody
      });
      assert.equal(badCt.status, 415);

      // 6. OPTIONS and GET on /api/rpc -> 405 & no CORS
      const optRes = await sendRequest({ port: handle.port, method: "OPTIONS", reqPath: "/api/rpc" });
      assert.equal(optRes.status, 405);
      assert.equal(hasAnyCorsHeader(optRes.headers), false);

      const getRpcRes = await sendRequest({ port: handle.port, method: "GET", reqPath: "/api/rpc" });
      assert.equal(getRpcRes.status, 405);
      assert.equal(hasAnyCorsHeader(getRpcRes.headers), false);

      // 7. Valid GET / -> 200 HTML with strict CSP
      const pageRes = await sendRequest({ port: handle.port, method: "GET", reqPath: "/" });
      assert.equal(pageRes.status, 200);
      assert.match(String(pageRes.headers["content-type"]), /text\/html/i);
      assert.match(String(pageRes.headers["content-security-policy"]), /frame-ancestors 'none'/);
      assert.equal(hasAnyCorsHeader(pageRes.headers), false);

      // 8. Valid POST /api/rpc (app_get_state) -> 200 structured data
      const okRpc = await sendRequest({
        port: handle.port,
        method: "POST",
        reqPath: "/api/rpc",
        headers: {
          Origin: handle.origin,
          "Content-Type": "application/json",
          "X-GTV-Token": handle.token
        },
        body: validBody
      });
      assert.equal(okRpc.status, 200);
      assert.equal(hasAnyCorsHeader(okRpc.headers), false);
      const parsed = JSON.parse(okRpc.text);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.data.local.isGitRepo, true);

      // 9. Invalid app_local_graph_op revision -> 400
      const invalidSchema = await sendRequest({
        port: handle.port,
        method: "POST",
        reqPath: "/api/rpc",
        headers: {
          Origin: handle.origin,
          "Content-Type": "application/json",
          "X-GTV-Token": handle.token
        },
        body: JSON.stringify({
          command: "app_local_graph_op",
          args: { op: "details", repositoryId: parsed.data.local.repoId, revision: { oid: SHA1 } }
        })
      });
      assert.equal(invalidSchema.status, 400);
      assert.equal(JSON.parse(invalidSchema.text).ok, false);
    } finally {
      await handle.close();
      env.cleanup();
    }
  });

  it("builds safe cross-platform browser open specs preserving query and fragment", () => {
    const url = "http://127.0.0.1:59712/?transport=http#token=abc123";

    const win = buildBrowserOpenSpec("win32", url);
    assert.equal(win.cmd, "powershell.exe");
    assert.equal(win.detached, false);
    assert.equal(win.windowsHide, true);
    assert.equal(win.env?.GTV_OPEN_URL, url);
    assert.equal(win.args.includes("-WindowStyle"), false);
    assert.equal(win.args.join(" ").includes("Start-Process -FilePath $env:GTV_OPEN_URL"), true);
    assert.equal(win.cmd.toLowerCase().includes("explorer"), false);
    assert.equal(win.cmd.toLowerCase().includes("cmd.exe"), false);
    assert.equal(win.args.join(" ").includes("abc123"), false);

    const mac = buildBrowserOpenSpec("darwin", url);
    assert.equal(mac.cmd, "open");
    assert.equal(mac.detached, true);
    assert.deepEqual(mac.args, [url]);

    const linux = buildBrowserOpenSpec("linux", url);
    assert.equal(linux.cmd, "xdg-open");
    assert.equal(linux.detached, true);
    assert.deepEqual(linux.args, [url]);
  });

  it("parses CLI flags and positional repository path", () => {
    assert.deepEqual(parseCliArgs([]), {
      path: undefined,
      port: undefined,
      dataDir: undefined,
      openBrowser: true,
      help: false
    });

    assert.deepEqual(
      parseCliArgs(["E:/repo", "--port=4123", "--data_dir=E:/data", "--no-open"]),
      {
        path: "E:/repo",
        port: 4123,
        dataDir: "E:/data",
        openBrowser: false,
        help: false
      }
    );

    assert.deepEqual(parseCliArgs(["--path=D:/other", "--help"]), {
      path: "D:/other",
      port: undefined,
      dataDir: undefined,
      openBrowser: true,
      help: true
    });
  });

  it("protects GET /api/events SSE endpoint and pushes repo-changed frames on external commit", async () => {
    const env = createTempRepo();
    const handle = await startHttpWorkbenchServer({
      port: 0,
      dataDir: env.dataDir,
      appHtmlPath,
      initialPath: env.repo
    });
    try {
      // Security checks
      const noToken = await sendRequest({ port: handle.port, method: "GET", reqPath: "/api/events" });
      assert.equal(noToken.status, 401);
      assert.equal(hasAnyCorsHeader(noToken.headers), false);

      const badHost = await sendRequest({
        port: handle.port,
        method: "GET",
        reqPath: "/api/events",
        headers: { Host: `evil.com:${handle.port}`, "X-GTV-Token": handle.token }
      });
      assert.equal(badHost.status, 403);

      const badOrigin = await sendRequest({
        port: handle.port,
        method: "GET",
        reqPath: "/api/events",
        headers: { Origin: "https://evil.com", "X-GTV-Token": handle.token }
      });
      assert.equal(badOrigin.status, 403);

      const postEvents = await sendRequest({
        port: handle.port,
        method: "POST",
        reqPath: "/api/events",
        headers: { "X-GTV-Token": handle.token }
      });
      assert.equal(postEvents.status, 405);

      // Start watching repo via app_get_state
      const stateRes = await sendRequest({
        port: handle.port,
        method: "POST",
        reqPath: "/api/rpc",
        headers: {
          Origin: handle.origin,
          "Content-Type": "application/json",
          "X-GTV-Token": handle.token
        },
        body: JSON.stringify({ command: "app_get_state", args: {} })
      });
      assert.equal(stateRes.status, 200);

      // Open authenticated SSE stream and trigger external commit
      const receivedEvent = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          req.destroy();
          reject(new Error("Timed out waiting for SSE repo-changed event"));
        }, 5000);
        const req = http.request(
          {
            host: "127.0.0.1",
            port: handle.port,
            method: "GET",
            path: "/api/events",
            headers: {
              Host: `127.0.0.1:${handle.port}`,
              Origin: handle.origin,
              Accept: "text/event-stream",
              "X-GTV-Token": handle.token
            }
          },
          (res) => {
            assert.equal(res.statusCode, 200);
            assert.match(String(res.headers["content-type"]), /text\/event-stream/i);
            assert.equal(hasAnyCorsHeader(res.headers), false);
            let buf = "";
            res.on("data", (chunk) => {
              buf += chunk.toString("utf8");
              if (buf.includes("event: repo-changed")) {
                clearTimeout(timer);
                req.destroy();
                resolve(buf);
              }
            });
            setTimeout(() => {
              execFileSync("git", ["-C", env.repo, "commit", "--allow-empty", "-m", "sse-trigger"], {
                encoding: "utf8"
              });
            }, 150);
          }
        );
        req.on("error", (err) => {
          if (bufIncludesErrorIgnore(err)) return;
          clearTimeout(timer);
          reject(err);
        });
        req.end();

        function bufIncludesErrorIgnore(err) {
          return err && (err.code === "ECONNRESET" || err.message === "socket hang up");
        }
      });

      assert.match(String(receivedEvent), /event:\s*repo-changed/);
      assert.match(String(receivedEvent), /"version":/);
    } finally {
      await handle.close();
      env.cleanup();
    }
  });

  it("emits SSE frames on repeated pure working-tree saves (W1)", async () => {
    const env = createTempRepo();
    const tracked = path.join(env.repo, "work.txt");
    fs.writeFileSync(tracked, "1111\n", "utf8");
    execFileSync("git", ["-C", env.repo, "add", "work.txt"], { encoding: "utf8" });
    execFileSync("git", ["-C", env.repo, "commit", "-m", "add work.txt"], { encoding: "utf8" });

    const handle = await startHttpWorkbenchServer({
      port: 0,
      dataDir: env.dataDir,
      appHtmlPath,
      initialPath: env.repo
    });
    let sseReq;
    try {
      const stateRes = await sendRequest({
        port: handle.port,
        method: "POST",
        reqPath: "/api/rpc",
        headers: {
          Origin: handle.origin,
          "Content-Type": "application/json",
          "X-GTV-Token": handle.token
        },
        body: JSON.stringify({ command: "app_get_state", args: {} })
      });
      assert.equal(stateRes.status, 200);

      const versions = [];
      const parseFrames = (raw) => {
        const out = [];
        for (const chunk of raw.split("\n\n")) {
          const m = /data:\s*(\{.+\})/.exec(chunk);
          if (m) {
            try {
              out.push(JSON.parse(m[1]));
            } catch {
              // ignore incomplete
            }
          }
        }
        return out;
      };

      await new Promise((resolve, reject) => {
        let stage = 0;
        let buf = "";
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for W1 SSE frames (got ${versions.length}): ${buf}`));
        }, 8000);
        sseReq = http.request(
          {
            host: "127.0.0.1",
            port: handle.port,
            method: "GET",
            path: "/api/events",
            headers: {
              Host: `127.0.0.1:${handle.port}`,
              Origin: handle.origin,
              Accept: "text/event-stream",
              "X-GTV-Token": handle.token
            }
          },
          (res) => {
            assert.equal(res.statusCode, 200);
            res.on("data", (chunk) => {
              buf += chunk.toString("utf8");
              const frames = parseFrames(buf);
              for (let i = versions.length; i < frames.length; i++) {
                versions.push(frames[i].version);
              }
              if (stage === 1 && versions.length >= 1) {
                stage = 2;
                setTimeout(() => {
                  fs.writeFileSync(tracked, "3333\n", "utf8");
                }, 120);
              } else if (stage === 2 && versions.length >= 2) {
                clearTimeout(timer);
                resolve();
              }
            });
            setTimeout(() => {
              stage = 1;
              fs.writeFileSync(tracked, "2222\n", "utf8");
            }, 120);
          }
        );
        sseReq.on("error", (err) => {
          if (err && (err.code === "ECONNRESET" || err.message === "socket hang up")) return;
          clearTimeout(timer);
          reject(err);
        });
        sseReq.end();
      });

      assert.equal(versions.length >= 2, true);
      assert.notEqual(versions[0], versions[1]);
    } finally {
      if (sseReq) sseReq.destroy();
      await handle.close();
      env.cleanup();
    }
  });

  it("does not miss an immediate external commit right after switching repos (W2)", async () => {
    const envA = createTempRepo();
    const envB = createTempRepo();
    const handle = await startHttpWorkbenchServer({
      port: 0,
      dataDir: envA.dataDir,
      appHtmlPath,
      initialPath: envA.repo
    });
    let sseReq;
    try {
      const initRes = await sendRequest({
        port: handle.port,
        method: "POST",
        reqPath: "/api/rpc",
        headers: {
          Origin: handle.origin,
          "Content-Type": "application/json",
          "X-GTV-Token": handle.token
        },
        body: JSON.stringify({ command: "app_get_state", args: {} })
      });
      assert.equal(initRes.status, 200);

      let resolveFrame;
      let rejectFrame;
      const framePromise = new Promise((resolve, reject) => {
        resolveFrame = resolve;
        rejectFrame = reject;
      });
      const timer = setTimeout(() => {
        rejectFrame(new Error("Timed out waiting for immediate post-switch SSE frame"));
      }, 6000);

      let readyResolve;
      const ready = new Promise((r) => {
        readyResolve = r;
      });

      sseReq = http.request(
        {
          host: "127.0.0.1",
          port: handle.port,
          method: "GET",
          path: "/api/events",
          headers: {
            Host: `127.0.0.1:${handle.port}`,
            Origin: handle.origin,
            Accept: "text/event-stream",
            "X-GTV-Token": handle.token
          }
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          let buf = "";
          res.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            const m = /event:\s*repo-changed\ndata:\s*(\{.+\})/.exec(buf);
            if (m) {
              clearTimeout(timer);
              resolveFrame(JSON.parse(m[1]));
            }
          });
          setTimeout(readyResolve, 80);
        }
      );
      sseReq.on("error", (err) => {
        if (err && (err.code === "ECONNRESET" || err.message === "socket hang up")) return;
        clearTimeout(timer);
        rejectFrame(err);
      });
      sseReq.end();
      await ready;

      // Switch to repoB and immediately commit with 0ms delay
      const switchRes = await sendRequest({
        port: handle.port,
        method: "POST",
        reqPath: "/api/rpc",
        headers: {
          Origin: handle.origin,
          "Content-Type": "application/json",
          "X-GTV-Token": handle.token
        },
        body: JSON.stringify({ command: "app_select_local_repo", args: { path: envB.repo } })
      });
      assert.equal(switchRes.status, 200);

      execFileSync("git", ["-C", envB.repo, "commit", "--allow-empty", "-m", "post-switch-immediate"], {
        encoding: "utf8"
      });
      const expectedSha = execFileSync("git", ["-C", envB.repo, "rev-parse", "HEAD"], {
        encoding: "utf8"
      }).trim();

      const payload = await framePromise;
      assert.equal(payload.headSha, expectedSha);
    } finally {
      if (sseReq) sseReq.destroy();
      await handle.close();
      envA.cleanup();
      envB.cleanup();
    }
  });
});
