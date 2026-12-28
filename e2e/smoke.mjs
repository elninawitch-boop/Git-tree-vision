import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

import { launchHeadlessBrowser } from "./cdp-driver.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const wggRoot = path.resolve(rootDir, "vendor", "web-git-graph");
const tmpDir = path.join(rootDir, ".tmp-e2e");
const repoDir = path.join(tmpDir, "repo");
const dataDir = path.join(tmpDir, "data");
const appHtmlPath = path.join(rootDir, "dist", "app.html");

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.quotepath",
      GIT_CONFIG_VALUE_0: "false"
    }
  });
}

async function main() {
  let browser;
  let serverHandle;
  const startedAt = Date.now();
  try {
    assert.equal(fs.existsSync(appHtmlPath), true, "dist/app.html missing — run npm run build first");

    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    // Create sample diverged Git repo with an untracked file for commit modal verification.
    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["config", "user.name", "E2E User"]);
    git(repoDir, ["config", "user.email", "e2e@example.com"]);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# E2E Repo\n", "utf8");
    git(repoDir, ["add", "README.md"]);
    git(repoDir, ["commit", "-m", "initial commit"]);

    git(repoDir, ["checkout", "-b", "feat/demo"]);
    fs.writeFileSync(path.join(repoDir, "feat.txt"), "feature change\n", "utf8");
    git(repoDir, ["add", "feat.txt"]);
    git(repoDir, ["commit", "-m", "feat: add demo feature"]);

    git(repoDir, ["checkout", "main"]);
    fs.writeFileSync(path.join(repoDir, "base.txt"), "main change\n", "utf8");
    git(repoDir, ["add", "base.txt"]);
    git(repoDir, ["commit", "-m", "docs: update main base"]);

    fs.writeFileSync(path.join(repoDir, "notes.txt"), "untracked e2e note\n", "utf8");

    // Bundle server-http.ts for live standalone server.
    const serverBundle = path.join(tmpDir, "server-http.mjs");
    await esbuild.build({
      absWorkingDir: rootDir,
      entryPoints: [path.join(rootDir, "src", "server-http.ts")],
      bundle: true,
      platform: "node",
      target: "node22",
      format: "esm",
      outfile: serverBundle,
      banner: {
        js: [
          'import { createRequire as __agCreateRequire } from "node:module";',
          "const require = __agCreateRequire(import.meta.url);"
        ].join("\n")
      },
      alias: {
        "@web-git-graph/protocol": path.join(wggRoot, "protocol", "src"),
        "@web-git-graph/node": path.join(wggRoot, "node", "src"),
        "@web-git-graph/web": path.join(wggRoot, "web", "src")
      },
      logLevel: "warning"
    });

    const { startHttpWorkbenchServer } = await import(pathToFileURL(serverBundle).href);
    serverHandle = await startHttpWorkbenchServer({
      port: 0,
      dataDir,
      appHtmlPath,
      initialPath: repoDir
    });

    browser = await launchHeadlessBrowser();

    // 1. Load standalone workbench and verify fragment token is stripped.
    await browser.navigate(serverHandle.url);
    await browser.waitFor(
      'document.querySelectorAll("#branch-pills-strip .wb-branch-pill").length >= 2',
      10_000
    );
    const hashAfterLoad = await browser.evaluate("window.location.hash");
    assert.equal(hashAfterLoad, "", "Expected #token= hash to be stripped on connect");
    console.log("PASS 1/6: page load, branch pills rendered, token stripped");

    // 2. Click branch pill to checkout feat/demo.
    await browser.click('.wb-branch-pill[data-checkout-branch="feat/demo"]');
    await browser.waitFor(
      '(() => { const a = document.querySelector("#branch-pills-strip .wb-branch-pill.active"); return a && a.textContent.includes("feat/demo"); })()',
      8_000
    );
    console.log("PASS 2/6: branch pill checkout to feat/demo");

    // 3. Switch to interactive canvas, wait for checkout SSE settle, drag main onto feat/demo, verify preview modal & SVG.
    await browser.click('[data-local-view="canvas"]');
    await browser.waitFor('document.querySelectorAll(".ic-sticky[data-branch-name]").length >= 2', 8_000);
    // Wait for any SSE-triggered canvas reload from step 2 checkout to finish.
    await new Promise((r) => setTimeout(r, 700));
    await browser.waitFor('document.querySelectorAll(".ic-sticky[data-branch-name]").length >= 2', 8_000);

    const boxes = await browser.evaluate(`(() => {
      const pills = [...document.querySelectorAll(".ic-sticky[data-branch-name]")];
      const pick = (name) => {
        const el = pills.find((p) => p.getAttribute("data-branch-name") === name);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const hit = document.elementFromPoint(x, y)?.closest(".ic-sticky[data-branch-name]");
        return {
          x,
          y,
          width: r.width,
          height: r.height,
          name,
          hitName: hit ? hit.getAttribute("data-branch-name") : null
        };
      };
      return { main: pick("main"), feat: pick("feat/demo"), count: pills.length };
    })()`);
    assert.ok(boxes.main && boxes.feat, `Expected both main & feat/demo canvas stickies, got: ${JSON.stringify(boxes)}`);
    assert.equal(boxes.main.hitName, "main", `main sticky obscured at drag start: ${JSON.stringify(boxes)}`);

    await browser.dragPoints(boxes.main, boxes.feat, 12);
    await browser.waitFor(
      '(() => { const m = document.getElementById("modal-backdrop"); return m && !m.hidden && Boolean(m.querySelector(".ic-preview-svg")); })()',
      8_000
    );
    await browser.evaluate(
      '(() => { const btn = document.querySelector("#modal-box [data-close-modal], #modal-box .wb-modal-close"); if (btn) btn.click(); else { const b = document.getElementById("modal-backdrop"); if (b) b.click(); } })()'
    );
    await browser.waitFor('document.getElementById("modal-backdrop").hidden === true', 5_000);
    console.log("PASS 3/6: canvas drag-and-drop preview modal with animated SVG");

    // 4. Open Commit modal and confirm notes.txt appears.
    await browser.click("#btn-git-commit");
    await browser.waitFor(
      '(() => { const m = document.getElementById("modal-backdrop"); return m && !m.hidden && (m.textContent || "").includes("notes.txt"); })()',
      8_000
    );
    await browser.evaluate(
      '(() => { const btn = document.querySelector("#modal-box [data-close-modal], #modal-box .wb-modal-close"); if (btn) btn.click(); else { const b = document.getElementById("modal-backdrop"); if (b) b.click(); } })()'
    );
    await browser.waitFor('document.getElementById("modal-backdrop").hidden === true', 5_000);
    console.log("PASS 4/6: commit modal lists untracked notes.txt");

    // 5. Toggle dark/light theme twice.
    const themeBefore = await browser.evaluate("document.documentElement.dataset.theme");
    await browser.click("#btn-toggle-bg");
    await browser.waitFor(
      `document.documentElement.dataset.theme !== ${JSON.stringify(themeBefore)}`,
      4_000
    );
    await browser.click("#btn-toggle-bg");
    await browser.waitFor(
      `document.documentElement.dataset.theme === ${JSON.stringify(themeBefore)}`,
      4_000
    );
    console.log(`PASS 5/6: theme toggle round-trip (${themeBefore})`);

    // 6. SSE live auto-refresh on external git commit without manual refresh click.
    git(repoDir, ["commit", "--allow-empty", "-m", "e2e-external-commit"]);
    await browser.waitFor(
      '(document.getElementById("local-canvas-host")?.textContent || document.body.textContent || "").includes("e2e-external-commit")',
      8_000
    );
    console.log("PASS 6/6: SSE auto-refresh showed external commit");

    console.log(`E2E SMOKE PASSED in ${((Date.now() - startedAt) / 1000).toFixed(2)}s`);
  } finally {
    if (browser) await browser.close();
    if (serverHandle) await serverHandle.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // ignore temp cleanup race
    }
  }
}

main().catch((err) => {
  console.error("E2E SMOKE FAILED:", err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});
