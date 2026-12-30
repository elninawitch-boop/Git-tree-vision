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
    const readmeLines = Array.from({ length: 25 }, (_, i) =>
      i === 0 ? "# E2E Repo" : i === 24 ? "Footer" : `Line ${i + 1}`
    );
    fs.writeFileSync(path.join(repoDir, "README.md"), readmeLines.join("\n") + "\n", "utf8");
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
    const modifiedReadme = [...readmeLines];
    modifiedReadme[0] = "# E2E Repo (modified)";
    modifiedReadme[24] = "Footer (modified)";
    fs.writeFileSync(path.join(repoDir, "README.md"), modifiedReadme.join("\n") + "\n", "utf8");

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
    console.log("PASS 1/10: page load, branch pills rendered, token stripped");

    // 2. Click branch pill to checkout feat/demo.
    await browser.click('.wb-branch-pill[data-checkout-branch="feat/demo"]');
    await browser.waitFor(
      '(() => { const a = document.querySelector("#branch-pills-strip .wb-branch-pill.active"); return a && a.textContent.includes("feat/demo"); })()',
      8_000
    );
    console.log("PASS 2/10: branch pill checkout to feat/demo");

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
    console.log("PASS 3/10: canvas drag-and-drop preview modal with animated SVG");

    // 4. Open Commit modal, confirm notes.txt & README.md appear, preview 2-hunk README.md Diff, and stage both hunks consecutively.
    await browser.click("#btn-git-commit");
    await browser.waitFor(
      '(() => { const m = document.getElementById("modal-backdrop"); return m && !m.hidden && (m.textContent || "").includes("notes.txt") && (m.textContent || "").includes("README.md"); })()',
      8_000
    );
    await browser.evaluate(
      '(() => { const btn = document.querySelector(\'.wb-commit-file-row[data-row-path="README.md"] [data-preview-file-idx]\'); if (btn) btn.click(); })()'
    );
    await browser.waitFor(
      'document.querySelectorAll(\'#cm-diff-pane [data-hunk-action="stage"]\').length === 2',
      8_000
    );
    await browser.click('#cm-diff-pane [data-hunk-action="stage"]');
    await browser.waitFor(
      'Boolean(document.querySelector("#cm-commit-staged")) && document.querySelectorAll(\'#cm-diff-pane [data-hunk-action="stage"]\').length === 1',
      8_000
    );
    await browser.click('#cm-diff-pane [data-hunk-action="stage"]');
    await browser.waitFor(
      'document.querySelectorAll(\'#cm-diff-pane [data-hunk-action="stage"]\').length === 0 && document.querySelectorAll(\'#cm-diff-pane [data-hunk-action="unstage"]\').length === 2',
      8_000
    );
    const stagedReadmeDiff = git(repoDir, ["diff", "--cached", "--", "README.md"]);
    assert.equal(stagedReadmeDiff.includes("# E2E Repo (modified)"), true, "first hunk must be staged");
    assert.equal(stagedReadmeDiff.includes("Footer (modified)"), true, "second hunk must be staged");
    assert.equal(git(repoDir, ["diff", "--", "README.md"]).trim(), "", "no unstaged hunks should remain");
    await browser.evaluate(
      'document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))'
    );
    await browser.waitFor('document.getElementById("modal-backdrop").hidden === true', 5_000);
    console.log("PASS 4/10: commit modal lists notes.txt, previews 2-hunk README.md diff, stages both hunks consecutively, and closes on Esc");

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
    console.log(`PASS 5/10: theme toggle round-trip (${themeBefore})`);

    // 6. SSE live auto-refresh on external git commit without manual refresh click.
    git(repoDir, ["commit", "--allow-empty", "-m", "e2e-external-commit"]);
    await browser.waitFor(
      '(document.getElementById("local-canvas-host")?.textContent || document.body.textContent || "").includes("e2e-external-commit")',
      8_000
    );
    console.log("PASS 6/10: SSE auto-refresh showed external commit");

    // 7. Open Worktree modal and confirm main worktree is listed.
    await browser.click("#btn-worktrees");
    await browser.waitFor(
      '(() => { const m = document.getElementById("modal-backdrop"); return m && !m.hidden && (m.textContent || "").includes("主工作区"); })()',
      8_000
    );
    await browser.evaluate('(() => { const btn = document.querySelector("#wt-close"); if (btn) btn.click(); })()');
    await browser.waitFor('document.getElementById("modal-backdrop").hidden === true', 5_000);
    console.log("PASS 7/10: worktree modal lists main worktree");

    // 8. Open Commit Search modal and search for "demo".
    await browser.click("#btn-commit-search");
    await browser.waitFor('Boolean(document.querySelector("#cs-text"))', 8_000);
    await browser.evaluate(`(() => {
      const inp = document.querySelector("#cs-text");
      inp.value = "demo";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("#cs-run-btn")?.click();
    })()`);
    await browser.waitFor(
      '(document.querySelector("#cs-results")?.textContent || "").includes("feat: add demo feature")',
      8_000
    );
    await browser.evaluate('(() => { const btn = document.querySelector("#cs-close"); if (btn) btn.click(); })()');
    await browser.waitFor('document.getElementById("modal-backdrop").hidden === true', 5_000);
    console.log("PASS 8/10: commit search modal matched feat: add demo feature");

    // 9. Canvas live quick filter highlights matching nodes and dims non-matching ones.
    await browser.waitFor('Boolean(document.querySelector("#ic-filter-input"))', 8_000);
    await browser.evaluate(`(() => {
      const inp = document.querySelector("#ic-filter-input");
      inp.value = "demo";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await browser.waitFor(
      'document.querySelectorAll(".ic-node-anchor.is-filter-match").length >= 1 && document.querySelectorAll(".ic-node-anchor.is-filter-dim").length >= 1',
      5_000
    );
    await browser.evaluate(`(() => {
      const inp = document.querySelector("#ic-filter-input");
      inp.value = "";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    console.log("PASS 9/10: canvas quick filter highlighted match and dimmed others");

    // 10. Large-repo table view cursor pagination (1,050 commits, 5+ pages, 0 duplicate OIDs, refs intact).
    const repoLargeDir = path.join(tmpDir, "repo-large");
    fs.mkdirSync(repoLargeDir, { recursive: true });
    git(repoLargeDir, ["init", "-b", "main"]);
    git(repoLargeDir, ["config", "user.name", "E2E Bench"]);
    git(repoLargeDir, ["config", "user.email", "bench@example.com"]);
    {
      const fiLines = [];
      let mark = 0;
      let mainMark = 0;
      let featMark = 0;
      let ts = 1700000000;
      const emit = (ref, msg, from, merge) => {
        mark += 1;
        ts += 60;
        const payload = `c-${mark}\n`;
        fiLines.push(`commit ${ref}`);
        fiLines.push(`mark :${mark}`);
        fiLines.push(`committer E2E Bench <bench@example.com> ${ts} +0000`);
        fiLines.push(`data ${Buffer.byteLength(msg, "utf8")}\n${msg}`);
        if (from) fiLines.push(`from :${from}`);
        if (merge) fiLines.push(`merge :${merge}`);
        fiLines.push(`M 100644 inline f-${mark % 5}.txt`);
        fiLines.push(`data ${Buffer.byteLength(payload, "utf8")}\n${payload}`);
        return mark;
      };
      for (let i = 1; i <= 1040; i += 1) {
        mainMark = emit("refs/heads/main", `large main commit #${i}`, mainMark);
        if (i === 500) {
          for (let j = 1; j <= 10; j += 1) {
            featMark = emit("refs/heads/feat/paginated", `feat paginated #${j}`, j === 1 ? mainMark : featMark);
          }
        }
      }
      execFileSync("git", ["-C", repoLargeDir, "fast-import", "--quiet"], {
        input: fiLines.join("\n") + "\n",
        encoding: "utf8",
        windowsHide: true
      });
      git(repoLargeDir, ["checkout", "-f", "main"]);
      git(repoLargeDir, ["tag", "-a", "v1.0-large", "-m", "Large tag", "main~5"]);
    }

    await browser.evaluate(`(() => {
      const inp = document.getElementById("local-path-input");
      inp.value = ${JSON.stringify(repoLargeDir)};
      document.getElementById("btn-go-local")?.click();
    })()`);
    await browser.waitFor(
      `Boolean(document.querySelector('.wb-branch-pill[data-checkout-branch="feat/paginated"]'))`,
      10_000
    );
    await browser.click('[data-local-view="graph"]');
    await browser.waitFor(
      '(() => { const g = document.getElementById("local-git-graph"); return g && g.data && g.data.repositoryName === "repo-large" && g.data.commits.length === 200 && g.data.hasMore === true; })()',
      15_000
    );

    let pagesLoaded = 1;
    for (let step = 0; step < 6; step += 1) {
      const state = await browser.evaluate(
        '(() => { const g = document.getElementById("local-git-graph"); return { count: g.data.commits.length, hasMore: g.data.hasMore }; })()'
      );
      if (!state.hasMore) break;
      await browser.evaluate(`(() => {
        const g = document.getElementById("local-git-graph");
        const sc = g.shadowRoot.querySelector(".scroller");
        if (sc) { sc.scrollTop = sc.scrollHeight; sc.dispatchEvent(new Event("scroll")); }
      })()`);
      await browser.waitFor(
        `(() => { const g = document.getElementById("local-git-graph"); return g && g.data && g.data.commits.length > ${state.count}; })()`,
        10_000
      );
      pagesLoaded += 1;
    }

    const finalStats = await browser.evaluate(`(() => {
      const g = document.getElementById("local-git-graph");
      const oids = g.data.commits.map((c) => c.oid);
      const refNames = (g.data.refs || []).map((r) => r.name);
      return {
        total: oids.length,
        unique: new Set(oids).size,
        hasMore: g.data.hasMore,
        hasMain: refNames.includes("refs/heads/main"),
        hasFeat: refNames.includes("refs/heads/feat/paginated"),
        hasTag: refNames.includes("refs/tags/v1.0-large")
      };
    })()`);
    assert.ok(pagesLoaded >= 5, `expected >= 5 pages loaded, got ${pagesLoaded}`);
    assert.equal(finalStats.total, 1050);
    assert.equal(finalStats.unique, 1050);
    assert.equal(finalStats.hasMore, false);
    assert.equal(finalStats.hasMain, true);
    assert.equal(finalStats.hasFeat, true);
    assert.equal(finalStats.hasTag, true);
    console.log(`PASS 10/10: table view scrolled ${pagesLoaded} pages (1050 commits, 0 duplicate OIDs, refs intact)`);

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
