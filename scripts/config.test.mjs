import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigError, configPath, loadConfig, minimalConfig, resolveConfig } from "./lib/config.mjs";

const home = path.join(path.sep, "home", "someone");

async function temporaryFile(t, content) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mexxi-config-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "config.json");
  if (content !== undefined) await writeFile(file, content);
  return file;
}

test("config.json lives in ~/.config/mexxi unless MEXXI_CONFIG names another file", () => {
  assert.equal(configPath({ env: {}, home }), path.join(home, ".config/mexxi/config.json"));
  assert.equal(configPath({ env: { MEXXI_CONFIG: "/tmp/other.json" }, home }), path.resolve("/tmp/other.json"));
});

test("a missing config.json means every default, with ~ expanded", async (t) => {
  const { exists, config } = await loadConfig({ file: await temporaryFile(t), home });
  assert.equal(exists, false);
  assert.equal(config.paths.checkout, path.join(home, "workspace/mexxi"));
  assert.equal(config.paths.worktreeRoot, path.join(home, ".local/share/mexxi/worktrees"));
  assert.equal(config.browser.outputDir, config.paths.worktreeRoot);
  assert.deepEqual(config.hosts, { opencode: true, claude: true, codex: true, antigravity: true });
  // Portable defaults: every role inherits the host's model, Playwright picks
  // its own browser, and only publishing, merges and force pushes are denied.
  assert.deepEqual(config.models.opencode, { general: null, explore: null, reviewer: null });
  assert.deepEqual(config.models.claude, { reviewer: null });
  assert.deepEqual(config.models.codex, { reviewer: null });
  assert.deepEqual(config.models.antigravity, { reviewer: null });
  assert.equal(config.browser.executablePath, null);
  assert.equal(config.review.tool, "ocr");
  assert.deepEqual(config.guard.deny, ["npm publish", "gh pr merge", "gh release create", "git push --force", "git push -f"]);
  assert.equal(config.workflow.branchPrefix, "agent/");
  assert.deepEqual(config.workflow.viewports, [1440, 768, 390]);
  // Catches: prepare pruning abandoned workspaces after another age, or never.
  assert.equal(config.workflow.pruneAfterDays, 14);
  assert.deepEqual(config.claude, { bashMaxTimeoutMs: 900000 });
});

test("a user sets only what differs: objects merge, arrays and null replace", async () => {
  const config = await resolveConfig({
    paths: { worktreeRoot: "/srv/worktrees" },
    hosts: { antigravity: false },
    models: { opencode: { explore: "openai/gpt-5.6-luna" }, antigravity: { reviewer: "pro" } },
    workflow: { viewports: [1280] },
    browser: { outputDir: "~/evidence", executablePath: "~/bin/chromium" },
    review: { tool: "none" },
  }, { home });
  assert.equal(config.paths.checkout, path.join(home, "workspace/mexxi"));
  assert.equal(config.paths.worktreeRoot, "/srv/worktrees");
  assert.deepEqual(config.hosts, { opencode: true, claude: true, codex: true, antigravity: false });
  assert.equal(config.models.opencode.explore, "openai/gpt-5.6-luna");
  assert.equal(config.models.opencode.general, null);
  assert.equal(config.models.antigravity.reviewer, "pro");
  assert.equal(config.browser.executablePath, path.join(home, "bin/chromium"));
  assert.equal(config.review.tool, "none");
  assert.deepEqual(config.workflow.viewports, [1280]);
  assert.equal(config.workflow.branchPrefix, "agent/");
  assert.equal(config.browser.outputDir, path.join(home, "evidence"));
});

test("validation names every invalid key", async () => {
  await assert.rejects(resolveConfig({
    paths: { worktreeRoot: "relative" },
    hosts: { opencode: "yes", antigravity: 1 },
    models: { claude: { explore: "haiku" }, antigravity: { reviewer: 42 } },
    workflow: { branchPrefix: "agent", viewports: [100], ports: { last: 70000, blockSize: 1.5 }, pruneAfterDays: 0 },
    review: { tool: "codex" },
    browser: { executablePath: "chromium" },
    extra: true,
  }, { home, source: "test config" }), (error) => {
    assert.ok(error instanceof ConfigError);
    for (const expected of [
      /^test config is invalid/,
      /config\.paths\.worktreeRoot: does not match/,
      /config\.hosts\.opencode: expected boolean, got string/,
      /config\.hosts\.antigravity: expected boolean, got integer/,
      /config\.models\.claude\.explore: unknown key/,
      /config\.models\.antigravity\.reviewer: expected string or null, got integer/,
      /config\.workflow\.branchPrefix: does not match/,
      /config\.workflow\.viewports\[0\]: below 200/,
      /config\.workflow\.ports\.last: above 65535/,
      /config\.workflow\.ports\.blockSize: expected integer, got number/,
      /config\.workflow\.pruneAfterDays: below 1/,
      /config\.review\.tool: expected one of ocr, none/,
      /config\.browser\.executablePath: does not match/,
      /config\.extra: unknown key/,
    ]) assert.match(error.message, expected);
    return true;
  });
});

test("unreadable JSON is reported against its file", async (t) => {
  const file = await temporaryFile(t, "{ not json");
  await assert.rejects(loadConfig({ file, home }), new RegExp(`${file.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")} is not valid JSON`));
});

test("the first-run file records only the clone's location", async (t) => {
  const minimal = minimalConfig({ checkout: path.join(home, "code/mexxi"), home });
  assert.deepEqual(minimal.paths, { checkout: "~/code/mexxi" });
  assert.deepEqual(minimalConfig({ checkout: "/opt/mexxi", home }).paths, { checkout: "/opt/mexxi" });
  const file = await temporaryFile(t, JSON.stringify(minimal));
  const { exists, config } = await loadConfig({ file, home });
  assert.equal(exists, true);
  assert.equal(config.paths.checkout, path.join(home, "code/mexxi"));
});

test("workflow.ports must not be empty, counting the defaults", async () => {
  await assert.rejects(resolveConfig({ workflow: { ports: { first: 5000, last: 4000 } } }, { home }), /config\.workflow\.ports: first \(5000\) is above last \(4000\)/);
  await assert.rejects(resolveConfig({ workflow: { ports: { first: 5000 } } }, { home }), /first \(5000\) is above last \(4999\)/);
  assert.deepEqual((await resolveConfig({ workflow: { ports: { first: 4000, last: 4000, blockSize: 1 } } }, { home })).workflow.ports, { first: 4000, last: 4000, blockSize: 1 });
});

// Break: a range smaller than one block, or a mapped offset past the block,
// loads, and prepare or verify fails later with a less clear message.
test("workflow.ports must hold one block, and every portVariables offset must fall inside it", async () => {
  await assert.rejects(resolveConfig({ workflow: { ports: { first: 4000, last: 4008 } } }, { home }), /4000 to 4008 cannot hold one block of 10/);
  await assert.rejects(
    resolveConfig({ workflow: { portVariables: { shop: { E2E_PORT: 10 } } } }, { home }),
    /config\.workflow\.portVariables\.shop\.E2E_PORT: offset 10 is outside a block of 10/,
  );
  const variables = { shop: { E2E_PORT: 1, MCP_PORT: 9 } };
  assert.deepEqual((await resolveConfig({ workflow: { portVariables: variables } }, { home })).workflow.portVariables, variables);
});

test("forge.hosts maps any hostname to github or gitlab, and nothing else", async () => {
  const hosts = { "git.example.com": "gitlab", "github.example.com": "github" };
  assert.deepEqual((await resolveConfig({ forge: { hosts } }, { home })).forge.hosts, hosts);
  assert.deepEqual((await resolveConfig({}, { home })).forge.hosts, {});
  await assert.rejects(resolveConfig({ forge: { hosts: { "git.example.com": "bitbucket" }, extra: 1 } }, { home }), (error) => {
    assert.match(error.message, /config\.forge\.hosts\.git\.example\.com: expected one of github, gitlab/);
    assert.match(error.message, /config\.forge\.extra: unknown key/);
    return true;
  });
  await assert.rejects(resolveConfig({ forge: { hosts: { "git.example.com": 1 } } }, { home }), /config\.forge\.hosts\.git\.example\.com: expected string, got integer/);
});

// Break caught: an upgrade that makes an existing config.json carrying retired
// keys (hares, segwi, mods, claude.contextNudgePercent, models.*.uiDesigner,
// jev, guard.blockUnquotedGlobs, models.*.crossFamilyReviewer) fail to load,
// or drops them without naming each one to delete.
test("a config with retired keys still loads, ignores them and names each one to remove", async (t) => {
  const file = await temporaryFile(t, JSON.stringify({
    hares: { enabled: true, bind: { port: 4280 } },
    segwi: { enabled: false },
    mods: ["run-pane", "command-fixer"],
    jev: { enabled: true },
    claude: { bashMaxTimeoutMs: 600000, contextNudgePercent: 70 },
    models: {
      claude: { reviewer: "opus", uiDesigner: "sonnet", crossFamilyReviewer: "gpt" },
      opencode: { uiDesigner: "x/y", crossFamilyReviewer: "a/b" },
      codex: { uiDesigner: "gpt-5" },
    },
    guard: { blockUnquotedGlobs: true, deny: ["npm publish"] },
  }));
  const { config, retired } = await loadConfig({ file, home });
  assert.deepEqual(retired.sort(), [
    "claude.contextNudgePercent",
    "guard.blockUnquotedGlobs",
    "hares",
    "jev",
    "models.claude.crossFamilyReviewer",
    "models.claude.uiDesigner",
    "models.codex.uiDesigner",
    "models.opencode.crossFamilyReviewer",
    "models.opencode.uiDesigner",
    "mods",
    "segwi",
  ]);
  assert.equal(config.claude.bashMaxTimeoutMs, 600000);
  assert.equal("contextNudgePercent" in config.claude, false);
  assert.equal(config.models.claude.reviewer, "opus");
  assert.equal("uiDesigner" in config.models.claude, false);
  assert.deepEqual(config.guard.deny, ["npm publish"]);
  assert.equal("hares" in config, false);
  assert.equal("segwi" in config, false);
  assert.equal("mods" in config, false);
  assert.equal("jev" in config, false);
});
