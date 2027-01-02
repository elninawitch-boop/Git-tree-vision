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
    console.log("PASS 1/13: page load, branch pills rendered, token stripped");

    // 2. Click branch pill to checkout feat/demo.
    await browser.click('.wb-branch-pill[data-checkout-branch="feat/demo"]');
    await browser.waitFor(
      '(() => { const a = document.querySelector("#branch-pills-strip .wb-branch-pill.active"); return a && a.textContent.includes("feat/demo"); })()',
      8_000
    );
    console.log("PASS 2/13: branch pill checkout to feat/demo");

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
    console.log("PASS 3/13: canvas drag-and-drop preview modal with animated SVG");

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
    const descHintOverlap = await browser.evaluate(`(() => {
      const desc = document.querySelector(".wb-commit-left #cm-desc")?.getBoundingClientRect();
      const hint = document.querySelector(".wb-commit-left .wb-commit-hint")?.getBoundingClientRect();
      return desc && hint ? { descBottom: desc.bottom, hintTop: hint.top } : null;
    })()`);
    assert.ok(
      descHintOverlap && descHintOverlap.descBottom <= descHintOverlap.hintTop + 1,
      `commit modal description overlaps hint: ${JSON.stringify(descHintOverlap)}`
    );
    await browser.evaluate(
      'document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))'
    );
    await browser.waitFor('document.getElementById("modal-backdrop").hidden === true', 5_000);
    console.log("PASS 4/13: commit modal lists notes.txt, previews 2-hunk README.md diff, stages both hunks consecutively, no desc/hint overlap, and closes on Esc");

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
    console.log(`PASS 5/13: theme toggle round-trip (${themeBefore})`);

    // 6. SSE live auto-refresh on external git commit without manual refresh click.
    git(repoDir, ["commit", "--allow-empty", "-m", "e2e-external-commit"]);
    await browser.waitFor(
      '(document.getElementById("local-canvas-host")?.textContent || document.body.textContent || "").includes("e2e-external-commit")',
      8_000
    );
    console.log("PASS 6/13: SSE auto-refresh showed external commit");

    // 7. Open Worktree modal and confirm main worktree is listed.
    await browser.click("#btn-worktrees");
    await browser.waitFor(
      '(() => { const m = document.getElementById("modal-backdrop"); return m && !m.hidden && (m.textContent || "").includes("主工作区"); })()',
      8_000
    );
    await browser.evaluate('(() => { const btn = document.querySelector("#wt-close"); if (btn) btn.click(); })()');
    await browser.waitFor('document.getElementById("modal-backdrop").hidden === true', 5_000);
    console.log("PASS 7/13: worktree modal lists main worktree");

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
    console.log("PASS 8/12: commit search modal matched feat: add demo feature");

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
    console.log("PASS 9/12: canvas quick filter highlighted match and dimmed others");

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
    console.log(`PASS 10/13: table view scrolled ${pagesLoaded} pages (1050 commits, 0 duplicate OIDs, refs intact)`);

    // 11. Interactive canvas minimap, bird's-eye overview, Alt box-zoom, viewport culling cap, and SSE drag protection.
    await browser.click('[data-local-view="canvas"]');
    await browser.waitFor(
      'Boolean(document.querySelector("#ic-minimap-canvas")) && document.querySelectorAll(".ic-node-anchor").length > 0 && (document.getElementById("ic-overlay")?.textContent || "").includes("large main commit #")',
      10_000
    );

    // 11a. Corner minimap collapse & expand
    const miniSize = await browser.evaluate('(() => { const c = document.querySelector("#ic-minimap-canvas"); const r = c.getBoundingClientRect(); return { w: r.width, h: r.height }; })()');
    assert.ok(miniSize.w > 0 && miniSize.h > 0, `expected visible minimap canvas, got ${JSON.stringify(miniSize)}`);
    await browser.click("#ic-minimap-collapse");
    await browser.waitFor('document.getElementById("ic-minimap-card").hidden === true && document.getElementById("ic-minimap-expand").hidden === false', 4_000);
    await browser.click("#ic-minimap-expand");
    await browser.waitFor('document.getElementById("ic-minimap-card").hidden === false && document.getElementById("ic-minimap-expand").hidden === true', 4_000);

    // 11b. Bird's-eye overview mode + box-zoom exit
    await browser.click("#ic-overview-btn");
    await browser.waitFor('document.getElementById("ic-overview-layer").hidden === false', 4_000);
    const overBox = await browser.evaluate('(() => { const r = document.getElementById("ic-overview-canvas").getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()');
    await browser.dragPoints(
      { x: overBox.x + overBox.w * 0.35, y: overBox.y + overBox.h * 0.35 },
      { x: overBox.x + overBox.w * 0.65, y: overBox.y + overBox.h * 0.65 },
      6
    );
    await browser.waitFor('document.getElementById("ic-overview-layer").hidden === true', 5_000);
    await new Promise((r) => setTimeout(r, 320));

    // 11c. Alt + Drag box-zoom inside already-visible detail canvas (and verify zoom increases)
    await browser.evaluate('(() => { const zv = document.querySelector(".ic-zoom-val"); if (zv) { /* ensure room to zoom in */ } })()');
    // Reset to ~100% by clicking zoom out/in if already maxed
    const zoomBeforeAlt = await browser.evaluate('parseInt((document.querySelector(".ic-zoom-val")?.textContent || "100"), 10)');
    if (zoomBeforeAlt >= 180) {
      await browser.click("#ic-zoom-out");
      await browser.click("#ic-zoom-out");
      await browser.click("#ic-zoom-out");
      await browser.click("#ic-zoom-out");
    }
    const zStart = await browser.evaluate('parseInt((document.querySelector(".ic-zoom-val")?.textContent || "100"), 10)');
    const vpBox = await browser.evaluate('(() => { const r = document.getElementById("ic-viewport").getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, sl: document.getElementById("ic-viewport").scrollLeft, st: document.getElementById("ic-viewport").scrollTop }; })()');
    await browser.dragPoints(
      { x: vpBox.x + vpBox.w * 0.35, y: vpBox.y + 40 },
      { x: vpBox.x + vpBox.w * 0.35 + 220, y: vpBox.y + 180 },
      8,
      1 // Alt modifier
    );
    await browser.waitFor(
      `parseInt((document.querySelector(".ic-zoom-val")?.textContent || "100"), 10) > ${zStart}`,
      5_000
    );

    // 11d. Alt + Drag inside minimap's already-visible blue area (must trigger box-zoom, not scrub)
    const miniBox = await browser.evaluate('(() => { const r = document.getElementById("ic-minimap-canvas").getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()');
    await browser.dragPoints(
      { x: miniBox.x + miniBox.w * 0.4, y: miniBox.y + miniBox.h * 0.3 },
      { x: miniBox.x + miniBox.w * 0.55, y: miniBox.y + miniBox.h * 0.65 },
      6,
      1 // Alt modifier
    );
    await new Promise((r) => setTimeout(r, 320));

    // 11e. Viewport culling DOM cap (< 300 mounted anchors)
    const mountedCount = await browser.evaluate('document.querySelectorAll(".ic-node-anchor").length');
    assert.ok(mountedCount > 0 && mountedCount < 300, `expected 0 < mountedCount < 300, got ${mountedCount}`);

    // 11f. SSE drag protection: external commit during active drag must not break tether; flushes on release
    await browser.click("#ic-zoom-reset");
    await browser.click("#ic-focus-head");
    await new Promise((r) => setTimeout(r, 700));
    const headSticky = await browser.evaluate(`(() => {
      const el = document.querySelector('.ic-sticky[data-branch-name="main"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    assert.ok(headSticky, "expected main sticky on canvas for SSE drag test");
    await browser.dispatchMouse("mouseMoved", headSticky.x, headSticky.y);
    await browser.dispatchMouse("mousePressed", headSticky.x, headSticky.y, { button: "left", clickCount: 1 });
    await browser.dispatchMouse("mouseMoved", headSticky.x + 80, headSticky.y + 40, { button: "left", buttons: 1 });
    await browser.waitFor('document.getElementById("ic-ghost-tether").hasAttribute("hidden") === false', 4_000);

    git(repoLargeDir, ["commit", "--allow-empty", "-m", "e2e-sse-during-drag"]);
    await new Promise((r) => setTimeout(r, 1200));
    const tetherStillVisible = await browser.evaluate('document.getElementById("ic-ghost-tether").hasAttribute("hidden") === false');
    assert.equal(tetherStillVisible, true, "SSE refresh must NOT interrupt an active drag session");

    await browser.dispatchMouse("mouseReleased", vpBox.x + 40, vpBox.y + 40, { button: "left", clickCount: 1 });
    await browser.waitFor(
      '(document.getElementById("local-canvas-host")?.textContent || document.body.textContent || "").includes("e2e-sse-during-drag")',
      8_000
    );
    console.log(`PASS 11/13: minimap, overview, Alt box-zoom, culling (${mountedCount} nodes), and SSE drag guard`);

    // 12. Search -> Canvas locate (out-of-window commit #123) and canvas scope filter (filePath)
    await browser.click("#btn-commit-search");
    await browser.waitFor('Boolean(document.querySelector("#cs-text"))', 8_000);
    await browser.evaluate(`(() => {
      const inp = document.querySelector("#cs-text");
      inp.value = "large main commit #123";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("#cs-run-btn")?.click();
    })()`);
    await browser.waitFor(
      '(document.querySelector("#cs-results")?.textContent || "").includes("large main commit #123") && Boolean(document.querySelector("#cs-results [data-cs-locate]"))',
      8_000
    );
    await browser.click("#cs-results [data-cs-locate]");
    await browser.waitFor(
      'document.getElementById("modal-backdrop").hidden === true && Boolean(document.getElementById("ic-reset-window-btn")) && Boolean(document.querySelector(".ic-node-anchor.is-selected")) && (document.getElementById("ic-overlay")?.textContent || "").includes("large main commit #123")',
      10_000
    );

    await browser.click("#ic-reset-window-btn");
    await browser.waitFor('!document.getElementById("ic-reset-window-btn")', 8_000);

    await browser.click("#ic-scope-filter-btn");
    await browser.waitFor('Boolean(document.getElementById("sf-file"))', 5_000);
    await browser.evaluate(`(() => {
      document.getElementById("sf-file").value = "f-0.txt";
      document.getElementById("sf-apply")?.click();
    })()`);
    await browser.waitFor(
      'Boolean(document.getElementById("ic-scope-banner")) && (document.getElementById("ic-scope-banner")?.textContent || "").includes("f-0.txt")',
      8_000
    );
    await browser.click("#ic-scope-clear");
    await browser.waitFor('!document.getElementById("ic-scope-banner")', 8_000);
    console.log("PASS 12/13: search->canvas locate re-anchored & highlighted commit #123; path scope filter applied & cleared");

    // 13. AI diff draft panel: default off, filters .env secret, parses pasted JSON draft without committing
    await browser.click('[data-local-view="graph"]');
    const headBeforeAi = git(repoLargeDir, ["rev-parse", "HEAD"]).trim();
    const e2eSecret = "E2E_TOP_SECRET_DO_NOT_LEAK=999";
    fs.writeFileSync(path.join(repoLargeDir, ".env"), `${e2eSecret}\n`, "utf8");
    fs.writeFileSync(path.join(repoLargeDir, "ai-demo.txt"), "safe e2e change\n", "utf8");
    try {
      await browser.click("#btn-git-commit");
      await browser.waitFor(
        '(() => { const m = document.getElementById("modal-backdrop"); return m && !m.hidden && Boolean(document.getElementById("cm-ai-open-btn")); })()',
        8_000
      );
      const panelDefaultPresent = await browser.evaluate('Boolean(document.getElementById("cm-ai-panel"))');
      assert.equal(panelDefaultPresent, false, "AI draft panel must be OFF by default when commit modal opens");

      await browser.click("#cm-ai-open-btn");
      await browser.waitFor('Boolean(document.getElementById("cm-ai-panel"))', 8_000);
      const aiCheck = await browser.evaluate(`(() => {
        const shield = document.getElementById("cm-ai-shield")?.textContent || "";
        const prompt = document.getElementById("cm-ai-prompt-pre")?.textContent || "";
        return { shield, prompt };
      })()`);
      assert.equal(aiCheck.shield.includes(".env"), true, "Expected .env to appear in sensitive exclusion shield");
      assert.equal(aiCheck.prompt.includes("E2E_TOP_SECRET_DO_NOT_LEAK"), false, "Secret .env contents must NEVER leak into prompt");

      await browser.evaluate(`(() => {
        const ta = document.getElementById("cm-ai-paste-input");
        ta.value = JSON.stringify({
          riskLevel: "low",
          riskSummary: ["Docs update only"],
          summary: "docs(e2e): verify ai draft fill",
          description: "草稿回填验证 / Draft-only verification"
        });
        document.getElementById("cm-ai-parse-apply-btn")?.click();
      })()`);
      await browser.waitFor(
        'document.getElementById("cm-summary")?.value === "docs(e2e): verify ai draft fill"',
        5_000
      );
      const descVal = await browser.evaluate('document.getElementById("cm-desc")?.value || ""');
      assert.equal(descVal.includes("Draft-only verification"), true, "Expected AI draft description to fill #cm-desc");
      assert.equal(git(repoLargeDir, ["rev-parse", "HEAD"]).trim(), headBeforeAi, "AI draft apply must NEVER auto-commit");

      await browser.evaluate(
        'document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))'
      );
      await browser.waitFor('document.getElementById("modal-backdrop").hidden === true', 5_000);
    } finally {
      fs.rmSync(path.join(repoLargeDir, ".env"), { force: true });
      fs.rmSync(path.join(repoLargeDir, "ai-demo.txt"), { force: true });
    }
    console.log("PASS 13/13: AI diff panel default off, .env secret filtered, pasted draft filled without auto-commit");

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
