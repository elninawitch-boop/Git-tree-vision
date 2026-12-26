import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const serverEntry = path.join(repoRoot, "dist", "server.mjs");
const tmpRoot = path.join(repoRoot, ".tmp-verify");
const testDataDir = path.join(tmpRoot, "plugin-data");
const testRepoDir = path.join(tmpRoot, "sample-git-repo");

try {
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(testRepoDir, { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", testRepoDir, ...args], { encoding: "utf8" });

  git("init", "-b", "main");
  git("config", "user.name", "Git Tree Vision Test");
  git("config", "user.email", "test@example.com");
  fs.writeFileSync(path.join(testRepoDir, "README.md"), "# Sample Repo\nInitial commit\n");
  git("add", ".");
  git("commit", "-m", "feat: initial repository structure");

  git("checkout", "-b", "feat/spring-ui");
  fs.writeFileSync(path.join(testRepoDir, "ui.ts"), "export const spring = true;\n");
  git("add", ".");
  git("commit", "-m", "feat(ui): add spring tactile feedback");

  git("checkout", "main");
  fs.writeFileSync(path.join(testRepoDir, "README.md"), "# Sample Repo\nUpdated on main\n");
  git("add", ".");
  git("commit", "-m", "docs: update main documentation");

  const transport = new StdioClientTransport({
    command: "node",
    args: [serverEntry, `--data_dir=${testDataDir}`]
  });

  const client = new Client({ name: "verifier", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);

  const resources = await client.listResources();
  console.log("Resources:", resources.resources.map((r) => ({ uri: r.uri, mimeType: r.mimeType })));

  const readRes = await client.readResource({ uri: "ui://git-graph/app.html" });
  const htmlLen = readRes.contents[0]?.text?.length || 0;
  console.log("Read ui://git-graph/app.html bytes:", htmlLen);
  if (htmlLen < 100_000) throw new Error("Bundled app.html unexpectedly small!");

  const tools = await client.listTools();
  console.log("Tools count:", tools.tools.length);

  const openRes = await client.callTool({
    name: "open_git_graph",
    arguments: { path: testRepoDir, mode: "local" }
  });
  const bundle = openRes.structuredContent;
  console.log("Opened repo:", bundle.local.repoName, "branch:", bundle.local.currentBranch);

  const histRes = await client.callTool({
    name: "app_local_graph_op",
    arguments: { op: "history", repositoryId: bundle.local.repoId }
  });
  console.log("History commits count:", histRes.structuredContent.data.commits.length);

  const switchRes = await client.callTool({
    name: "app_git_action",
    arguments: { path: testRepoDir, action: "checkout", target: "feat/spring-ui" }
  });
  console.log("After checkout currentBranch:", switchRes.structuredContent.local.currentBranch);

  await client.close();
  console.log("ALL VERIFICATION CHECKS PASSED!");
} finally {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (err) {
    console.warn("[verify-mcp] cleanup warning:", err instanceof Error ? err.message : String(err));
  }
}
