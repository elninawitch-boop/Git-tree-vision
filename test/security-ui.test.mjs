import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { renderBranchPillHtml, escapeHtml } from "../.tmp-test/render-helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

describe("P1-1 HTML attribute & content escaping", () => {
  it("escapes double quotes in renderBranchPillHtml to prevent attribute injection", () => {
    const payload = 'x"onmouseover="alert(1)';
    const html = renderBranchPillHtml({ name: payload, isCurrent: false });

    assert.equal(html.includes("&quot;"), true);
    assert.equal(html.includes('"onmouseover='), false);
    assert.equal(/\sonmouseover=/i.test(html), false);
  });

  it("escapes HTML tags and single quotes in escapeHtml and renderBranchPillHtml", () => {
    const imgPayload = "<img src=x onerror=alert(1)>";
    const escapedImg = escapeHtml(imgPayload);
    assert.equal(escapedImg, "&lt;img src=x onerror=alert(1)&gt;");

    const pillImg = renderBranchPillHtml({ name: imgPayload, isCurrent: false });
    assert.equal(pillImg.includes("<img"), false);
    assert.equal(pillImg.includes("&lt;img"), true);

    assert.equal(escapeHtml("'single'"), "&#39;single&#39;");
  });
});

describe("Core & UI host decoupling", () => {
  const decoupledFiles = [
    "src/core/git-actions.ts",
    "src/ui/app.ts",
    "src/ui/canvas.ts",
    "src/ui/render-helpers.ts"
  ];

  for (const relPath of decoupledFiles) {
    it(`${relPath} has zero imports from @modelcontextprotocol/ or zod`, () => {
      const fullPath = path.join(rootDir, relPath);
      const source = fs.readFileSync(fullPath, "utf8");
      const importRegex = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'](@modelcontextprotocol\/[^"']*|zod(?:\/[^"']*)?)["']/g;
      const matches = [...source.matchAll(importRegex)].map((m) => m[1]);
      assert.deepEqual(matches, []);
    });
  }
});

describe("Graph description lane dot indicator", () => {
  it("renders a lane-colored dot inside .subject in web-component.ts", () => {
    const src = fs.readFileSync(
      path.join(rootDir, "vendor/web-git-graph/web/src/web-component.ts"),
      "utf8"
    );
    assert.match(src, /\.lane-dot\s*\{/);
    assert.match(src, /row\.style\.setProperty\("--lane-color",\s*laneColour\)/);
    assert.match(src, /<div class="subject"[^>]*><span class="lane-dot"/);
  });
});
