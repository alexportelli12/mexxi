import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { install, parseArguments } from "./install.mjs";
import { playwrightArguments, registrationCommands } from "./lib/browser.mjs";
import { ConfigError, loadConfig, resolveConfig } from "./lib/config.mjs";
import { ANTIGRAVITY_HOOK_NAME, antigravityHooks, claudeHooks } from "./lib/host-hooks.mjs";
import { globalInstructionsFile, renderHostFiles } from "./lib/render.mjs";
import { check } from "./check-config.mjs";

const checkout = fileURLToPath(new URL("../", import.meta.url));
const verifikaCli = path.join(checkout, "node_modules/verifika/dist/cli.js");

// The installer only runs from the clone config.json names, so each throwaway
// home first gets a config.json pointing at the clone under test.
async function configure(home, config = {}, clone = checkout) {
  const file = path.join(home, ".config/mexxi/config.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ ...config, paths: { checkout: clone, ...config.paths } }));
  return file;
}

// Installed dependencies and build output are not sources.
const notSources = new Set(["node_modules", "dist", ".angular"]);
const sourcesOnly = (source) => !notSources.has(path.basename(source));

// A disposable copy of the clone whose sources a test may change.
async function copyCheckout(base) {
  for (const directory of ["agent", "claude", "codex", "commands", "opencode", "rules", "scripts", "skills"]) {
    try {
      await cp(path.join(checkout, directory), path.join(base, directory), { recursive: true, filter: sourcesOnly });
    } catch (error) {
      if (directory === "rules" && error.code === "ENOENT") continue;
      throw error;
    }
  }
  await cp(path.join(checkout, "docs"), path.join(base, "docs"), { recursive: true });
  for (const file of ["AGENTS.md", "README.md", "config.example.json", "config.schema.json", "mexxi.schema.json", "names.json", "package.json", "prompts.json", "verifika.config.json"]) {
    await cp(path.join(checkout, file), path.join(base, file));
  }
}

// What `claude mcp add`, `codex mcp add`, and Antigravity's mcp_config.json
// leave behind, so --check has the registrations the installer asks the user
// to make. The installer never writes these files itself.
// It also stands in for the pinned @playwright/mcp the installer puts under
// the home, which tests never fetch from npm.
async function registerPlaywright(home, { codex = path.join(home, ".codex"), antigravity = path.join(home, ".gemini/config") } = {}) {
  const { config } = await loadConfig({ file: path.join(home, ".config/mexxi/config.json"), home });
  await fakePlaywrightMcp(home, config.browser.playwrightMcpVersion);
  const args = playwrightArguments(config.browser, home);
  if (config.hosts.claude) {
    await writeFile(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { playwright: { type: "stdio", command: "node", args, env: {} } } }));
  }
  if (config.hosts.codex) {
    await mkdir(codex, { recursive: true });
    const file = path.join(codex, "config.toml");
    const existing = await readFile(file, "utf8").catch(() => "");
    await writeFile(file, `${existing}[mcp_servers.playwright]\ncommand = "node"\nargs = ${JSON.stringify(args)}\n`);
  }
  if (config.hosts.antigravity) {
    await mkdir(antigravity, { recursive: true });
    await writeFile(path.join(antigravity, "mcp_config.json"), JSON.stringify({ mcpServers: { playwright: { command: "node", args } } }));
  }
}

async function fakePlaywrightMcp(home, version) {
  const directory = path.join(home, ".local/share/mexxi/playwright-mcp", version, "node_modules/@playwright/mcp");
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "package.json"), JSON.stringify({ name: "@playwright/mcp", version }));
  await writeFile(path.join(directory, "cli.js"), "");
}

function execute(command, args, cwd, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (data) => { output += data; });
    child.stderr.on("data", (data) => { output += data; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, output }));
  });
}

test("shared setup is idempotent and installs the pinned Verifika skill across all four hosts", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "coding-agent-install-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await configure(home);
  await registerPlaywright(home);
  const options = { home, checkout, hookDirectory: path.join(home, "git-hooks") };
  assert.ok((await install(options)).created > 0);
  assert.equal((await install(options)).created, 0);
  await install({ ...options, check: true });
  const instructions = await readFile(await globalInstructionsFile(checkout), "utf8");
  const verifikaSkill = await readFile(path.join(checkout, "node_modules/verifika/skills/verifika/SKILL.md"), "utf8");
  assert.equal(await readFile(path.join(home, ".config/opencode/skills/verifika/SKILL.md"), "utf8"), verifikaSkill);
  assert.equal(await readFile(path.join(home, ".claude/skills/verifika/SKILL.md"), "utf8"), verifikaSkill);
  assert.equal(await readFile(path.join(home, ".agents/skills/verifika/SKILL.md"), "utf8"), verifikaSkill);
  assert.equal(await readFile(path.join(home, ".gemini/config/skills/verifika/SKILL.md"), "utf8"), verifikaSkill);
  const executables = ["ibni", "implementation-workspace"].map((name) => process.platform === "win32" ? `${name}.cmd` : name);
  assert.deepEqual((await readdir(path.join(home, ".local/bin"))).sort(), executables);
  assert.match(await readFile(path.join(home, ".claude/CLAUDE.md"), "utf8"), /senior engineering deputy/);
  assert.equal(await readFile(path.join(home, ".config/opencode/AGENTS.md"), "utf8"), instructions);
  assert.equal(await readFile(path.join(home, ".codex/AGENTS.md"), "utf8"), instructions);
  assert.equal(await readFile(path.join(home, ".gemini/config/AGENTS.md"), "utf8"), instructions);
  assert.match(await readFile(path.join(home, ".codex/agents/code-reviewer.toml"), "utf8"), /sandbox_mode = "read-only"/);
  assert.match(await readFile(path.join(home, ".agents/skills/mexxi-wettaq/SKILL.md"), "utf8"), /ibni prepare/);
  assert.match(await readFile(path.join(home, ".agents/skills/mexxi-wettaq/agents/openai.yaml"), "utf8"), /allow_implicit_invocation: false/);
  assert.match(await readFile(path.join(home, ".gemini/config/skills/mexxi-wettaq/SKILL.md"), "utf8"), /ibni prepare/);
  assert.match(await readFile(path.join(home, ".gemini/config/skills/code-reviewer/SKILL.md"), "utf8"), /^name: code-reviewer$/m);
  assert.match(await readFile(path.join(home, "git-hooks/post-merge"), "utf8"), /--after-merge/);
  const generated = path.join(home, ".local/share/mexxi/generated");
  assert.equal(await readlink(path.join(home, ".claude/agents/code-reviewer.md")), path.join(generated, "claude/agents/code-reviewer.md"));
  const opencode = JSON.parse(await readFile(path.join(home, ".config/opencode/opencode.json"), "utf8"));
  assert.equal(opencode.agent["code-reviewer"].prompt, `{file:${path.join(checkout, "agent/code-reviewer.md")}}`);
  // By default every OpenCode role inherits OpenCode's own model.
  for (const name of ["general", "explore", "code-reviewer"]) assert.equal(opencode.agent[name]?.model, undefined, name);
  assert.equal(opencode.permission.external_directory[`${path.join(home, ".local/share/mexxi/worktrees")}/**`], "allow");
});

// Break caught: skills carrying metadata.install: false (like ibda, docs-writing,
// workflow-for-alex) being linked globally into hosts, or staying linked after
// a skill is marked install: false.
test("setup skips skills with metadata.install: false on all hosts and retires them if previously linked", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "mexxi-install-false-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const clone = path.join(base, "clone");
  const home = path.join(base, "home");
  await copyCheckout(clone);
  await symlink(path.join(checkout, "node_modules"), path.join(clone, "node_modules"), process.platform === "win32" ? "junction" : undefined);
  await mkdir(path.join(clone, "skills/repo-only"), { recursive: true });
  await writeFile(path.join(clone, "skills/repo-only/SKILL.md"), "---\nname: repo-only\ndescription: Repo local only\nmetadata:\n  install: false\n  group: mexxi\n---\n\nBody.\n");
  await mkdir(path.join(clone, "skills/shared-skill"), { recursive: true });
  await writeFile(path.join(clone, "skills/shared-skill/SKILL.md"), "---\nname: shared-skill\ndescription: Installed everywhere\nmetadata:\n  group: run\n---\n\nBody.\n");
  await configure(home, {}, clone);
  await registerPlaywright(home);
  const options = { home, checkout: clone };
  await install(options);
  await install({ ...options, check: true });

  const skillDirs = [
    path.join(home, ".config/opencode/skills"),
    path.join(home, ".claude/skills"),
    path.join(home, ".agents/skills"),
    path.join(home, ".gemini/config/skills"),
  ];
  for (const dir of skillDirs) {
    assert.ok((await lstat(path.join(dir, "shared-skill"))).isSymbolicLink(), `${dir}/shared-skill should be linked`);
    await assert.rejects(lstat(path.join(dir, "repo-only")), /ENOENT/, `${dir}/repo-only must not be linked`);
  }

  // Marking a previously installed skill as install: false retires its links on all 4 hosts.
  await writeFile(path.join(clone, "skills/shared-skill/SKILL.md"), "---\nname: shared-skill\ndescription: Now repo local\nmetadata:\n  install: false\n---\n\nBody.\n");
  await assert.rejects(install({ ...options, check: true }), /shared-skill \(stale\)/);
  assert.equal((await install(options)).removed, 4);
  for (const dir of skillDirs) await assert.rejects(lstat(path.join(dir, "shared-skill")), /ENOENT/);
  await install({ ...options, check: true });
});

test("setup removes only dangling links it created for retired agents and skills", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "coding-agent-stale-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await configure(home);
  await registerPlaywright(home);
  const options = { home, checkout, hookDirectory: path.join(home, "git-hooks") };
  await install(options);
  const retired = path.join(home, ".claude/agents/retired.md");
  const retiredSkill = path.join(home, ".claude/skills/retired");
  const retiredOpencode = path.join(home, ".config/opencode/skills/retired");
  const retiredAntigravity = path.join(home, ".gemini/config/skills/retired");
  const foreign = path.join(home, ".claude/agents/mine.md");
  const retiredCodex = path.join(home, ".codex/agents/retired.toml");
  const retiredCommand = path.join(home, ".agents/skills/workflow-retired");
  const foreignCodex = path.join(home, ".agents/skills/mine");
  await symlink(path.join(checkout, "claude/agents/retired.md"), retired);
  await symlink(path.join(checkout, "skills/retired"), retiredSkill);
  await symlink(path.join(checkout, "skills/retired"), retiredOpencode);
  await symlink(path.join(checkout, "skills/retired"), retiredAntigravity);
  await symlink(path.join(home, "elsewhere.md"), foreign);
  await symlink(path.join(checkout, "codex/agents/retired.toml"), retiredCodex);
  await symlink(path.join(checkout, "codex/skills/workflow-retired"), retiredCommand);
  await symlink(path.join(home, "elsewhere"), foreignCodex);

  await assert.rejects(install({ ...options, check: true }), /retired\.md \(stale\)/);
  assert.equal((await install(options)).removed, 6);
  await assert.rejects(lstat(retired), /ENOENT/);
  await assert.rejects(lstat(retiredSkill), /ENOENT/);
  await assert.rejects(lstat(retiredOpencode), /ENOENT/);
  await assert.rejects(lstat(retiredAntigravity), /ENOENT/);
  assert.ok((await lstat(foreign)).isSymbolicLink());
  await assert.rejects(lstat(retiredCodex), /ENOENT/);
  await assert.rejects(lstat(retiredCommand), /ENOENT/);
  assert.ok((await lstat(foreignCodex)).isSymbolicLink());
  await install({ ...options, check: true });
});

// Break caught: retired CLI links (verify-runner, hares, segwi) left behind in
// ~/.local/bin after upgrade, or personal files with those names deleted.
test("setup retires verify-runner, hares and segwi links it installed and keeps user-owned files", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "coding-agent-retired-runner-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await configure(home);
  await registerPlaywright(home);
  const options = { home, checkout, hookDirectory: path.join(home, "git-hooks") };
  const bin = path.join(home, ".local/bin");
  await mkdir(bin, { recursive: true });
  await symlink(path.join(checkout, "scripts/verify-runner"), path.join(bin, "verify-runner"));
  await writeFile(path.join(bin, "verify-runner.cmd"), `@echo off\r\nnode "${path.join(checkout, "scripts/verify.mjs")}" %*\r\n`);
  await symlink(path.join(checkout, "scripts/hares/server.mjs"), path.join(bin, "hares"));
  await symlink(path.join(checkout, "scripts/segwi/server.mjs"), path.join(bin, "segwi"));

  await assert.rejects(install({ ...options, check: true }), /verify-runner \(stale\)[\s\S]*hares \(stale\)[\s\S]*segwi \(stale\)/);
  assert.equal((await install(options)).removed, 4);
  for (const name of ["verify-runner", "verify-runner.cmd", "hares", "segwi"]) {
    await assert.rejects(lstat(path.join(bin, name)), /ENOENT/);
  }
  assert.equal((await install(options)).removed, 0);
  await install({ ...options, check: true });

  // Same names, but not ours: personal scripts, an edited wrapper and links elsewhere.
  await writeFile(path.join(bin, "verify-runner"), "#!/bin/sh\necho mine\n");
  await writeFile(path.join(bin, "verify-runner.cmd"), "@echo off\r\necho mine\r\n");
  await symlink(path.join(home, "elsewhere"), path.join(bin, "hares"));
  await symlink(path.join(home, "elsewhere"), path.join(bin, "segwi"));
  await symlink(path.join(checkout, "node_modules/.bin/missing"), path.join(bin, "personal"));
  assert.equal((await install(options)).removed, 0);
  await install({ ...options, check: true });
  assert.ok((await lstat(path.join(bin, "personal"))).isSymbolicLink());
  assert.equal(await readFile(path.join(bin, "verify-runner"), "utf8"), "#!/bin/sh\necho mine\n");
  assert.equal(await readFile(path.join(bin, "verify-runner.cmd"), "utf8"), "@echo off\r\necho mine\r\n");
  assert.equal(await readlink(path.join(bin, "hares")), path.join(home, "elsewhere"));
  assert.equal(await readlink(path.join(bin, "segwi")), path.join(home, "elsewhere"));
});

// Break caught: upgrading an existing OpenCode/Codex install whose skills/
// symlink pointed at <checkout>/skills or whose AGENTS.md pointed at root
// <checkout>/AGENTS.md fails with false conflicts instead of upgrading cleanly.
test("upgrade retires the old OpenCode skills directory symlink and relinks AGENTS.md to rules/AGENTS.md", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mexxi-upgrade-layout-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await configure(home);
  await registerPlaywright(home);
  await mkdir(path.join(home, ".config/opencode"), { recursive: true });
  await mkdir(path.join(home, ".codex"), { recursive: true });
  await symlink(path.join(checkout, "skills"), path.join(home, ".config/opencode/skills"));
  await symlink(path.join(checkout, "AGENTS.md"), path.join(home, ".config/opencode/AGENTS.md"));
  await symlink(path.join(checkout, "AGENTS.md"), path.join(home, ".codex/AGENTS.md"));
  const options = { home, checkout };

  const result = await install(options);
  assert.equal(result.removed, 1);
  assert.equal(result.relinked, 2);
  assert.equal((await lstat(path.join(home, ".config/opencode/skills"))).isSymbolicLink(), false);
  assert.ok((await lstat(path.join(home, ".config/opencode/skills/verifika"))).isSymbolicLink());
  assert.equal(await readlink(path.join(home, ".codex/AGENTS.md")), await globalInstructionsFile(checkout));
  await install({ ...options, check: true });
});

test("ibni and its implementation-workspace alias run the same CLI", async () => {
  const results = [];
  for (const shim of ["scripts/ibni/ibni", "scripts/implementation-workspace"]) {
    results.push(await execute(process.execPath, [path.join(checkout, shim)], checkout));
  }
  assert.match(results[0].output, /^Implementation workspace error: expected prepare, setup, verify, sync, [\s\S]*Usage: ibni prepare/);
  assert.deepEqual(results[1], results[0]);
  assert.equal(results[0].code, 2);
});

test("setup explains a missing Verifika install instead of linking a partial skill set", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "coding-agent-no-modules-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  await copyCheckout(base);
  const configFile = path.join(base, "mexxi-config.json");
  await writeFile(configFile, JSON.stringify({ paths: { checkout: base } }));
  const home = path.join(base, "home");
  await assert.rejects(install({ home, checkout: base, configFile }), /node_modules.*missing; run npm ci/);
  await assert.rejects(lstat(home), /ENOENT/);
});

test("the repository verify script is Verifika's full run of every configured check", async () => {
  const pkg = JSON.parse(await readFile(path.join(checkout, "package.json"), "utf8"));
  assert.equal(pkg.scripts.verify, "verifika --all");
  const config = JSON.parse(await readFile(path.join(checkout, "verifika.config.json"), "utf8"));
  const result = await execute(process.execPath, [verifikaCli, "plan", "--all", "--mode", "json"], checkout);
  assert.equal(result.code, 0, result.output);
  const plan = JSON.parse(result.output);
  assert.deepEqual(plan.checks.filter((entry) => entry.selected).map((entry) => entry.name), Object.keys(config.checks));
  assert.deepEqual(plan.checks.find((entry) => entry.name === "integration").dependsOn, ["config"]);
});

test("Verifika reports passing and failing checks with persisted logs", async (t) => {
  const app = await mkdtemp(path.join(os.tmpdir(), "coding-agent-verifika-"));
  t.after(() => rm(app, { recursive: true, force: true }));
  const verifika = (...args) => execute(process.execPath, [verifikaCli, ...args, "--mode", "agent"], app);
  const configureVerifika = (checks) => writeFile(path.join(app, "verifika.config.json"), JSON.stringify({ version: 1, checks }));
  // Node keeps the commands portable across sh and cmd.exe.
  const node = (source) => `node -e "${source}"`;

  await configureVerifika({ smoke: { command: node("console.log('ok')") } });
  const passed = await verifika("--all");
  assert.equal(passed.code, 0, passed.output);
  assert.match(passed.output, /^PASS 1\/1 /);

  await configureVerifika({
    config: { command: node("console.error('generated agent is stale'); process.exit(3)") },
    integration: { command: node("console.log('ran')"), dependsOn: ["config"] },
  });
  const failed = await verifika("--all");
  assert.equal(failed.code, 1, failed.output);
  assert.match(failed.output, /^FAIL /);
  assert.match(failed.output, /config: exit 3/);
  assert.match(failed.output, /generated agent is stale/);
  assert.match(failed.output, /integration: dependency config did not pass/);
  assert.match(failed.output, /logs config/);
  const logs = await execute(process.execPath, [verifikaCli, "logs", "config"], app);
  assert.match(logs.output, /generated agent is stale/);
});

test("setup refuses conflicts without changing unrelated configuration", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "coding-agent-conflict-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await configure(home);
  await mkdir(path.join(home, ".claude"));
  await writeFile(path.join(home, ".claude/CLAUDE.md"), "personal instructions");
  const hookDirectory = path.join(home, "git-hooks");
  await mkdir(hookDirectory);
  await writeFile(path.join(hookDirectory, "post-merge"), "my existing hook");
  await assert.rejects(install({ home, checkout, hookDirectory }), /existing configuration differs/);
  assert.equal(await readFile(path.join(home, ".claude/CLAUDE.md"), "utf8"), "personal instructions");
  assert.equal(await readFile(path.join(hookDirectory, "post-merge"), "utf8"), "my existing hook");
  await assert.rejects(readFile(path.join(home, ".config/opencode/opencode.json")), /ENOENT/);
});

test("Codex setup respects a custom home and preserves personal settings", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "coding-agent-codex-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await configure(home);
  const codex = path.join(home, "profile");
  await mkdir(codex);
  const settings = '[tui]\nscreen_reader_detection_done = true\n';
  await writeFile(path.join(codex, "config.toml"), settings);
  await install({ home, checkout, codex });
  await registerPlaywright(home, { codex });
  await install({ home, checkout, codex, check: true });
  assert.ok((await readFile(path.join(codex, "config.toml"), "utf8")).startsWith(settings), "personal Codex settings stay as they were");
  assert.match(await readFile(path.join(codex, "AGENTS.md"), "utf8"), /senior engineering deputy/);
  await assert.rejects(lstat(path.join(home, ".codex")), /ENOENT/);
});

test("Codex conflicts stop the whole installation before any writes", async (t) => {
  for (const relative of [".codex/AGENTS.md", ".codex/agents/code-reviewer.toml", ".agents/skills/mexxi-wettaq"]) {
    const home = await mkdtemp(path.join(os.tmpdir(), "coding-agent-codex-conflict-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    await configure(home);
    const destination = path.join(home, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, "personal configuration");
    await assert.rejects(install({ home, checkout }), /existing configuration differs/);
    assert.equal(await readFile(destination, "utf8"), "personal configuration");
    await assert.rejects(lstat(path.join(home, ".claude/CLAUDE.md")), /ENOENT/);
  }
});

test("a fast-forward pull invokes the installed post-merge hook", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "coding-agent-pull-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const remote = path.join(home, "remote.git");
  const seed = path.join(home, "seed");
  const control = path.join(home, "control");
  const git = async (cwd, ...args) => {
    const result = await execute("git", args, cwd);
    assert.equal(result.code, 0, result.output);
  };
  await git(home, "init", "--quiet", "--bare", "--initial-branch=main", remote);
  await git(home, "init", "--quiet", "--initial-branch=main", seed);
  await git(seed, "config", "user.name", "Install Test");
  await git(seed, "config", "user.email", "install@example.test");
  await mkdir(path.join(seed, "scripts"));
  await writeFile(path.join(seed, "scripts/install.mjs"), "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.HOOK_LOG, 'installed');\n");
  await git(seed, "add", ".");
  await git(seed, "commit", "--quiet", "-m", "initial");
  await git(seed, "remote", "add", "origin", remote);
  await git(seed, "push", "--quiet", "origin", "main");
  await git(home, "clone", "--quiet", remote, control);
  await configure(path.join(home, "user"));
  await install({ home: path.join(home, "user"), checkout, hookDirectory: path.join(control, ".git/hooks") });
  await writeFile(path.join(seed, "update.txt"), "new workflow\n");
  await git(seed, "add", ".");
  await git(seed, "commit", "--quiet", "-m", "update");
  await git(seed, "push", "--quiet", "origin", "main");
  const log = path.join(home, "hook-ran");
  const result = await execute("git", ["pull", "--ff-only"], control, { ...process.env, HOOK_LOG: log });
  assert.equal(result.code, 0, result.output);
  assert.equal(await readFile(log, "utf8"), "installed");
});

test("configuration checks canonical prompts and generated adapters", async () => {
  await check(checkout);
});

test("configuration rejects a verify gate that would skip tests", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "coding-agent-gate-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  await copyCheckout(base);
  await symlink(path.join(checkout, "node_modules"), path.join(base, "node_modules"), process.platform === "win32" ? "junction" : undefined);
  await check(base);
  await writeFile(path.join(base, "scripts/retired.test.mjs"), "");
  await assert.rejects(check(base), /scripts\/retired\.test\.mjs is not run by any Verifika check/);
  await rm(path.join(base, "scripts/retired.test.mjs"));
  const pkg = JSON.parse(await readFile(path.join(base, "package.json"), "utf8"));
  await writeFile(path.join(base, "package.json"), JSON.stringify({ ...pkg, scripts: { ...pkg.scripts, verify: "verifika" } }));
  await assert.rejects(check(base), /npm run verify must run every Verifika check/);
});

// The guard covers only some commands, and Codex skips it until it is trusted
// in /hooks: no instruction or page may make it the owner of a rule, or say it
// runs on every host.
test("no instruction or page claims the guard enforces a rule or runs on every host", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "mexxi-guard-claims-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  await copyCheckout(base);
  await symlink(path.join(checkout, "node_modules"), path.join(base, "node_modules"), process.platform === "win32" ? "junction" : undefined);
  const instructionsRel = path.relative(base, await globalInstructionsFile(base)).split(path.sep).join("/");
  const overclaims = [
    ["commands/wettaq.md", "\nThe guard hook refuses the destructive recoveries; do not attempt them by other means.\n", /commands\/wettaq\.md[^\n]*the guard[^\n]*: "The guard hook refuses the destructive recoveries;"/],
    [instructionsRel, "\nThe guard enforces these rules.\n", new RegExp(`${instructionsRel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^\\n]*the guard`)],
    ["docs/glossary.md", "\n| **guard** | The hook that refuses dangerous commands on every host. |\n", /docs\/glossary\.md[^\n]*every host/],
    ["README.md", "\n- **Guardrails.** On every host, a hook backs up the rules against force pushes.\n", /README\.md[^\n]*every host/],
  ];
  for (const [file, sentence, reason] of overclaims) {
    const original = await readFile(path.join(base, file), "utf8");
    await writeFile(path.join(base, file), `${original}${sentence}`);
    await assert.rejects(check(base), reason, `${file}: ${sentence.trim()}`);
    await writeFile(path.join(base, file), original);
  }
  await check(base);
});

test("names.json must cover every command", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "mexxi-names-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  await copyCheckout(base);
  await symlink(path.join(checkout, "node_modules"), path.join(base, "node_modules"), process.platform === "win32" ? "junction" : undefined);
  const names = JSON.parse(await readFile(path.join(base, "names.json"), "utf8"));
  const write = (entries) => writeFile(path.join(base, "names.json"), JSON.stringify(entries));
  await write(names.filter((entry) => entry.name !== "lesti"));
  await assert.rejects(check(base), /names\.json must list lesti and wettaq/);
  await write(names);
  await check(base);
});

test("rendered host files keep command bodies canonical and --check catches drift from sources", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "mexxi-render-drift-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const clone = path.join(base, "clone");
  const home = path.join(base, "home");
  await copyCheckout(clone);
  await symlink(path.join(checkout, "node_modules"), path.join(clone, "node_modules"), process.platform === "win32" ? "junction" : undefined);
  await configure(home, {}, clone);
  await registerPlaywright(home);
  const options = { home, checkout: clone };
  await install(options);
  await install({ ...options, check: true });
  const command = await readFile(path.join(clone, "commands/wettaq.md"), "utf8");
  const stripped = command.replace(/^---\n[\s\S]*?\n---\n/, "");
  const codexWrapper = await readFile(path.join(home, ".agents/skills/mexxi-wettaq/SKILL.md"), "utf8");
  const antigravityWrapper = await readFile(path.join(home, ".gemini/config/skills/mexxi-wettaq/SKILL.md"), "utf8");
  assert.ok(codexWrapper.endsWith(stripped));
  assert.ok(antigravityWrapper.endsWith(stripped));

  await writeFile(path.join(clone, "agent/code-reviewer.md"), "Updated canonical review instructions\n");
  await assert.rejects(install({ ...options, check: true }), /code-reviewer\.toml \(differs[\s\S]*antigravity\/skills\/code-reviewer\/SKILL\.md \(differs/);
  await install(options);
  await install({ ...options, check: true });
  assert.match(await readFile(path.join(home, ".codex/agents/code-reviewer.toml"), "utf8"), /Updated canonical review instructions/);
  assert.match(await readFile(path.join(home, ".gemini/config/skills/code-reviewer/SKILL.md"), "utf8"), /Updated canonical review instructions/);

  await writeFile(path.join(clone, "commands/retired.md"), "---\ndescription: Retired\n---\n$ARGUMENTS\n");
  await install(options);
  assert.ok((await lstat(path.join(home, ".agents/skills/mexxi-retired"))).isSymbolicLink());
  assert.ok((await lstat(path.join(home, ".gemini/config/skills/mexxi-retired"))).isSymbolicLink());
  await rm(path.join(clone, "commands/retired.md"));
  await assert.rejects(install({ ...options, check: true }), /mexxi-retired\/SKILL\.md \(no longer generated\)/);
  assert.equal((await install(options)).removed, 2);
  await assert.rejects(lstat(path.join(home, ".agents/skills/mexxi-retired")), /ENOENT/);
  await assert.rejects(lstat(path.join(home, ".gemini/config/skills/mexxi-retired")), /ENOENT/);
  await install({ ...options, check: true });
});

test("models and hosts come from config.json, and --check notices a config change", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mexxi-config-render-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await configure(home, {
    hosts: { codex: false, antigravity: false },
    models: { opencode: { general: "openai/gpt-5.6-luna" }, claude: { reviewer: "opus" } },
  });
  await registerPlaywright(home);
  await install({ home, checkout });
  await install({ home, checkout, check: true });
  assert.match(await readFile(path.join(home, ".claude/agents/code-reviewer.md"), "utf8"), /^model: "opus"$/m);
  const opencode = JSON.parse(await readFile(path.join(home, ".config/opencode/opencode.json"), "utf8"));
  assert.equal(opencode.agent.general.model, "openai/gpt-5.6-luna");
  assert.equal(opencode.agent.explore.model, undefined);
  await assert.rejects(lstat(path.join(home, ".codex")), /ENOENT/);
  await assert.rejects(lstat(path.join(home, ".agents")), /ENOENT/);
  await assert.rejects(lstat(path.join(home, ".gemini")), /ENOENT/);

  await configure(home, { hosts: { codex: false, antigravity: false }, models: { claude: { reviewer: "sonnet" } } });
  await assert.rejects(install({ home, checkout, check: true }), /opencode\.json \(differs[\s\S]*code-reviewer\.md \(differs/);
  await install({ home, checkout });
  await install({ home, checkout, check: true });

  await configure(home, { models: { claude: { reviewer: 42 } } });
  await assert.rejects(install({ home, checkout }), /models\.claude\.reviewer: expected string or null/);
});

test("each host's models.<host>.reviewer is its code-reviewer's model, and null leaves the host's default", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mexxi-reviewer-model-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await configure(home, { models: {
    opencode: { reviewer: "anthropic/claude-opus-4-8" },
    claude: { reviewer: "sonnet" },
    codex: { reviewer: "gpt-5.6-xhigh" },
    antigravity: { reviewer: "pro" },
  } });
  await registerPlaywright(home);
  await install({ home, checkout });
  const opencode = JSON.parse(await readFile(path.join(home, ".config/opencode/opencode.json"), "utf8"));
  assert.equal(opencode.agent["code-reviewer"].model, "anthropic/claude-opus-4-8");
  assert.match(await readFile(path.join(home, ".codex/agents/code-reviewer.toml"), "utf8"), /^model = "gpt-5\.6-xhigh"$/m);
  assert.match(await readFile(path.join(home, ".claude/agents/code-reviewer.md"), "utf8"), /^model: "sonnet"$/m);
  assert.match(await readFile(path.join(home, ".gemini/config/skills/code-reviewer/SKILL.md"), "utf8"), /pass `Model: "pro"`/);

  await configure(home, {});
  await install({ home, checkout });
  const fallback = JSON.parse(await readFile(path.join(home, ".config/opencode/opencode.json"), "utf8"));
  assert.equal(fallback.agent["code-reviewer"].model, undefined);
  assert.doesNotMatch(await readFile(path.join(home, ".codex/agents/code-reviewer.toml"), "utf8"), /^model =/m);
  assert.doesNotMatch(await readFile(path.join(home, ".gemini/config/skills/code-reviewer/SKILL.md"), "utf8"), /pass `Model:/);
});

test("review.tool none takes the ocr grants away from the code-reviewer on every host", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mexxi-review-tool-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await configure(home);
  await registerPlaywright(home);
  await install({ home, checkout });
  const grants = async () => ({
    claude: (await readFile(path.join(home, ".claude/agents/code-reviewer.md"), "utf8")).match(/^tools: (.*)$/m)[1],
    opencode: Object.keys(JSON.parse(await readFile(path.join(home, ".config/opencode/opencode.json"), "utf8")).agent["code-reviewer"].permission.bash),
  });
  const ocr = await grants();
  assert.match(ocr.claude, /Bash\(ocr delegate preview \*\), Bash\(ocr delegate rule \*\)/);
  assert.ok(ocr.opencode.includes("ocr delegate preview*") && ocr.opencode.includes("ocr delegate rule*"));

  await configure(home, { review: { tool: "none" } });
  await assert.rejects(install({ home, checkout, check: true }), /opencode\.json \(differs[\s\S]*code-reviewer\.md \(differs/);
  await install({ home, checkout });
  await install({ home, checkout, check: true });
  const none = await grants();
  assert.doesNotMatch(none.claude, /ocr/);
  assert.equal(none.claude, ocr.claude.replace("Bash(ocr delegate preview *), Bash(ocr delegate rule *), ", ""), "only the ocr grants go");
  assert.deepEqual(none.opencode, ocr.opencode.filter((key) => !key.startsWith("ocr ")));
  assert.ok(none.opencode.includes("git diff*"));
});

test("an agent whose only grants are ocr ones is refused under review.tool none, never rendered with no tools line", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "mexxi-ocr-only-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(path.join(base, "claude"), { recursive: true });
  await mkdir(path.join(base, "codex"), { recursive: true });
  await mkdir(path.join(base, "opencode"), { recursive: true });
  await mkdir(path.join(base, "agent"), { recursive: true });
  await mkdir(path.join(base, "commands"), { recursive: true });
  await writeFile(path.join(base, "AGENTS.md"), "shared\n");
  await writeFile(path.join(base, "claude/overlay.md"), "overlay\n");
  await writeFile(path.join(base, "agent/selector.md"), "Select.\n");
  await writeFile(path.join(base, "claude/agents.json"), JSON.stringify({ selector: { description: "d", tools: "Bash(ocr delegate preview *)" } }));
  await writeFile(path.join(base, "codex/agents.json"), JSON.stringify({ selector: { description: "d" } }));
  await writeFile(path.join(base, "opencode/opencode.json"), JSON.stringify({ agent: {} }));
  const render = async (tool) => renderHostFiles({ checkout: base, config: await resolveConfig({ review: { tool } }) });
  assert.match((await render("ocr")).get("claude/agents/selector.md"), /^tools: "Bash\(ocr delegate preview \*\)"$/m);
  await assert.rejects(render("none"), /selector has no tools left once review\.tool none removes the ocr grants/);
});

test("first run writes a minimal config.json, and only the configured clone may install", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mexxi-first-run-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const configFile = path.join(home, ".config/mexxi/config.json");
  // Without config.json the clone must be at the default location.
  await assert.rejects(install({ home, checkout }), /expects the mexxi clone at .*workspace\/mexxi[\s\S]*paths/);
  await assert.rejects(lstat(configFile), /ENOENT/);
  const clone = path.join(home, "workspace/mexxi");
  await mkdir(path.dirname(clone), { recursive: true });
  await symlink(checkout, clone, process.platform === "win32" ? "junction" : undefined);
  await assert.rejects(install({ home, checkout: clone, check: true }), /config\.json \(missing\)/);
  await install({ home, checkout: clone });
  assert.deepEqual(JSON.parse(await readFile(configFile, "utf8")), {
    $schema: path.join(clone, "config.schema.json"),
    paths: { checkout: "~/workspace/mexxi" },
  });
  await registerPlaywright(home);
  await install({ home, checkout: clone, check: true });
  await assert.rejects(install({ home, checkout, check: true }), /expects the mexxi clone at/);
});

// The steps the ibda setup skill relies on: a config file it wrote goes in
// with `install --config <file> --yes`, then --check is green once the
// Playwright registrations the printed lines ask for exist.
test("a clean home reaches a green --check from a supplied config file, which is never replaced by a different one", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mexxi-setup-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const supplied = path.join(home, "supplied.json");
  const value = { paths: { checkout }, hosts: { opencode: true, claude: true, codex: true, antigravity: true }, models: { claude: { reviewer: "opus" } }, workflow: { branchPrefix: "agent/" } };
  await writeFile(supplied, JSON.stringify(value));
  const configFile = path.join(home, ".config/mexxi/config.json");
  const options = { home, checkout, hookDirectory: path.join(home, "git-hooks") };

  // An invalid file stops before anything is written.
  const invalid = path.join(home, "invalid.json");
  await writeFile(invalid, JSON.stringify({ hosts: { vim: true } }));
  await assert.rejects(install({ ...options, configSource: invalid }), (error) => error instanceof ConfigError && /hosts\.vim: unknown key/.test(error.message));
  await assert.rejects(lstat(configFile), /ENOENT/);

  const result = await install({ ...options, configSource: supplied });
  assert.ok(result.created > 0);
  assert.deepEqual(JSON.parse(await readFile(configFile, "utf8")), value);
  assert.match(result.registration.claude, /^claude mcp add --scope user playwright /);
  assert.match(result.registration.antigravity, /~\/\.gemini\/config\/mcp_config\.json/);
  // Not green until the Playwright registrations the installer printed are made.
  await assert.rejects(install({ ...options, check: true }), /Playwright MCP not registered/);
  await registerPlaywright(home);
  await install({ ...options, check: true });

  // Rerunning with the same file is a no-op; a different one is refused, untouched.
  assert.equal((await install({ ...options, configSource: supplied })).created, 0);
  await writeFile(supplied, JSON.stringify({ ...value, workflow: { branchPrefix: "task/" } }));
  await assert.rejects(install({ ...options, configSource: supplied }), /already exists and differs[\s\S]*no changes made/);
  assert.deepEqual(JSON.parse(await readFile(configFile, "utf8")), value);
  // A config naming another clone cannot install from this one.
  await rm(configFile);
  await writeFile(supplied, JSON.stringify({ paths: { checkout: path.join(home, "elsewhere") } }));
  await assert.rejects(install({ ...options, configSource: supplied }), /expects the mexxi clone at .*elsewhere/);
  await assert.rejects(lstat(configFile), /ENOENT/);
});

test("--yes confirms --config and nothing else", () => {
  assert.deepEqual(parseArguments(["--config", "c.json", "--yes"]), { check: false, dryRun: false, migrateFrom: undefined, configSource: path.resolve("c.json") });
  // A dry run writes nothing, so it needs no confirmation.
  assert.equal(parseArguments(["--dry-run", "--config", "c.json"]).dryRun, true);
  assert.throws(() => parseArguments(["--dry-run", "--check"]), /run one at a time/);
  assert.throws(() => parseArguments(["--config", "c.json"]), /add --yes/);
  assert.throws(() => parseArguments(["--yes"]), /only confirms --config/);
  assert.throws(() => parseArguments(["--config", "c.json", "--yes", "--check"]), /run --check on its own/);
  assert.throws(() => parseArguments(["--config"]), /--config needs a value/);
  assert.throws(() => parseArguments(["--migrate-from"]), /--migrate-from needs a value/);
});

test("the installer rejects an unknown or misspelt flag instead of running a full install", () => {
  assert.throws(() => parseArguments(["--chek"]), /unknown argument: --chek/);
  assert.throws(() => parseArguments(["check"]), /unknown argument: check/);
  assert.throws(() => parseArguments(["--config", "c.json", "--yes", "extra"]), /unknown argument: extra/);
  assert.equal(parseArguments(["--after-merge"]).check, false);
  assert.equal(parseArguments(["--migrate-from", "old", "--dry-run"]).migrateFrom, "old");
});

test("--migrate-from relinks an old checkout's links, then a hand-edited host file turns --check red", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mexxi-migrate-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await configure(home);
  await registerPlaywright(home);
  // What the previous installer left when the clone was ~/.config/opencode;
  // after the move these links dangle into the emptied directory.
  const old = path.join(home, ".config/opencode");
  const previous = {
    ".claude/CLAUDE.md": "AGENTS.md",
    ".claude/commands": "commands",
    ".claude/agents/code-reviewer.md": "claude/agents/code-reviewer.md",
    ".claude/skills/rendered-qa": "skills/rendered-qa",
    ".claude/skills/retired": "skills/retired",
    ".codex/AGENTS.md": "AGENTS.md",
    ".codex/agents/code-reviewer.toml": "codex/agents/code-reviewer.toml",
    ".agents/skills/mexxi-wettaq": "codex/skills/mexxi-wettaq",
    ".agents/skills/verifika": "node_modules/verifika/skills/verifika",
    ".local/bin/implementation-workspace": "scripts/implementation-workspace",
  };
  for (const [link, target] of Object.entries(previous)) {
    await mkdir(path.dirname(path.join(home, link)), { recursive: true });
    await symlink(path.join(old, target), path.join(home, link));
  }
  const personal = path.join(home, ".claude/skills/mine");
  await symlink(path.join(home, "elsewhere"), personal);
  await mkdir(old, { recursive: true });
  await writeFile(path.join(old, "tui.jsonc"), "{}\n");
  const options = { home, checkout, hookDirectory: path.join(home, "git-hooks") };

  await assert.rejects(install(options), /existing configuration differs; no changes made:[\s\S]*CLAUDE\.md \(links to .*\.config\/opencode\/AGENTS\.md\)/);
  assert.equal(await readlink(path.join(home, ".claude/CLAUDE.md")), path.join(old, "AGENTS.md"));
  await assert.rejects(install({ ...options, migrateFrom: checkout }), /must name the old checkout/);

  const result = await install({ ...options, migrateFrom: old });
  assert.equal(result.relinked, Object.keys(previous).length - 1);
  assert.equal(result.removed, 1);
  await assert.rejects(lstat(path.join(home, ".claude/skills/retired")), /ENOENT/);
  assert.equal(await readlink(personal), path.join(home, "elsewhere"));
  assert.equal(await readFile(path.join(old, "tui.jsonc"), "utf8"), "{}\n");
  assert.equal(await readlink(path.join(home, ".claude/CLAUDE.md")), path.join(home, ".local/share/mexxi/generated/claude/CLAUDE.md"));
  assert.equal(await readlink(path.join(home, ".local/bin/implementation-workspace")), path.join(checkout, "scripts/implementation-workspace"));
  assert.match(await readFile(path.join(home, ".codex/agents/code-reviewer.toml"), "utf8"), /^name = "code-reviewer"$/m);
  await install({ ...options, check: true });

  const hostFile = path.join(home, ".local/share/mexxi/generated/opencode/opencode.json");
  await writeFile(hostFile, (await readFile(hostFile, "utf8")).replace('"subagent"', '"hand-edited"'));
  await assert.rejects(install({ ...options, check: true }), /opencode\.json \(differs from config\.json/);
  assert.equal((await install(options)).rendered, 1);
  await install({ ...options, check: true });
});

test("Playwright MCP comes from config.json: rendered for OpenCode, printed for Claude, Codex and Antigravity, and --check reads all three back", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mexxi-playwright-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const output = path.join(home, "evidence");
  await configure(home, { browser: { playwrightMcpVersion: "0.0.90", executablePath: "/opt/chrome", outputDir: output } });
  // The installer fetches the pinned server once, with npm, and drops a version config.json no longer pins.
  const installs = [];
  const npmInstall = async (directory, spec) => {
    installs.push([directory, spec]);
    await fakePlaywrightMcp(home, "0.0.90");
  };
  await fakePlaywrightMcp(home, "0.0.83");
  const options = { home, checkout, npmInstall };
  const result = await install(options);
  const installed = path.join(home, ".local/share/mexxi/playwright-mcp");
  assert.deepEqual(installs, [[path.join(installed, "0.0.90"), "@playwright/mcp@0.0.90"]]);
  assert.deepEqual(result.playwrightMcp, { version: "0.0.90", installed: true });
  assert.deepEqual(await readdir(installed), ["0.0.90"]);
  assert.deepEqual((await install(options)).playwrightMcp, { version: "0.0.90", installed: false }, "an installed version is not fetched again");
  assert.equal(installs.length, 1);

  // A version any host registration (including Antigravity) still runs is kept until registered again.
  await fakePlaywrightMcp(home, "0.0.83");
  await writeFile(path.join(home, ".gemini/config/mcp_config.json"), JSON.stringify({ mcpServers: { playwright: { command: "node", args: [path.join(installed, "0.0.83/node_modules/@playwright/mcp/cli.js"), "--headless"] } } }));
  await install(options);
  assert.deepEqual((await readdir(installed)).sort(), ["0.0.83", "0.0.90"], "the registered old version stays");
  await rm(path.join(home, ".gemini/config/mcp_config.json"));
  await install(options);
  assert.deepEqual(await readdir(installed), ["0.0.90"], "and goes once nothing runs it");

  // Hosts run it with node, without npx's npm wrapper.
  const cli = path.join(installed, "0.0.90/node_modules/@playwright/mcp/cli.js");
  const expectedArgs = [cli, "--headless", "--isolated", "--executable-path=/opt/chrome", `--output-dir=${output}`];
  const expected = ["node", ...expectedArgs];
  const opencode = JSON.parse(await readFile(path.join(home, ".config/opencode/opencode.json"), "utf8"));
  assert.deepEqual(opencode.mcp.playwright, { type: "local", command: expected, enabled: true });
  assert.ok(!JSON.stringify(opencode).includes("allow-unrestricted-file-access"));
  const line = `-- ${expected.join(" ")}`;
  assert.deepEqual(result.registration, {
    claude: `claude mcp add --scope user playwright ${line}`,
    codex: `codex mcp add playwright ${line}`,
    antigravity: `set mcpServers.playwright in ~/.gemini/config/mcp_config.json to ${JSON.stringify({ command: "node", args: expectedArgs })}`,
  });
  assert.deepEqual(result.registration, registrationCommands((await loadConfig({ file: path.join(home, ".config/mexxi/config.json"), home })).config.browser, home));

  // Nothing registered yet: --check says so and prints the fix for all three hosts.
  await assert.rejects(
    install({ ...options, check: true }),
    /claude: Playwright MCP not registered[\s\S]*run: claude mcp add[\s\S]*codex: Playwright MCP not registered[\s\S]*run: codex mcp add[\s\S]*antigravity: Playwright MCP not registered[\s\S]*mcpServers\.playwright/,
  );
  await registerPlaywright(home);
  await install({ ...options, check: true });

  // A different version or output directory in Claude or Antigravity is drift.
  const claudeJson = path.join(home, ".claude.json");
  const registered = await readFile(claudeJson, "utf8");
  await writeFile(claudeJson, registered.replace("/0.0.90/", "/latest/"));
  await assert.rejects(install({ ...options, check: true }), /claude: Playwright MCP runs node \S*\/latest\/\S*cli\.js, config\.json expects node \S*\/0\.0\.90\/\S*cli\.js; run claude mcp remove/);
  await writeFile(claudeJson, registered.replace('"command":"node"', '"command":"npx"').replace(JSON.stringify(cli), '"-y","@playwright/mcp@0.0.90"'));
  await assert.rejects(install({ ...options, check: true }), /claude: Playwright MCP runs @playwright\/mcp@0\.0\.90 through npx, config\.json expects node /);
  await writeFile(claudeJson, registered.replace(output, "/tmp/opencode-playwright"));
  await assert.rejects(install({ ...options, check: true }), /claude: Playwright MCP writes to \/tmp\/opencode-playwright, config\.json expects/);
  await writeFile(claudeJson, registered.replace('"--headless"', '"--headless","--browser","chrome"'));
  await assert.rejects(install({ ...options, check: true }), /claude: Playwright MCP passes --browser chrome, config\.json expects none/);
  await writeFile(claudeJson, registered);

  const antigravityMcp = path.join(home, ".gemini/config/mcp_config.json");
  const registeredAgy = await readFile(antigravityMcp, "utf8");
  await writeFile(antigravityMcp, registeredAgy.replace("/0.0.90/", "/0.0.83/"));
  await assert.rejects(install({ ...options, check: true }), /antigravity: Playwright MCP runs node \S*\/0\.0\.83\/\S*cli\.js, config\.json expects node \S*\/0\.0\.90\/\S*cli\.js; set mcpServers\.playwright/);
  await writeFile(antigravityMcp, "{ not json");
  await assert.rejects(install({ ...options, check: true }), /antigravity: Playwright MCP unreadable/);
  await writeFile(antigravityMcp, registeredAgy);

  const codexConfig = path.join(home, ".codex/config.toml");
  await rm(codexConfig);
  await assert.rejects(install({ ...options, check: true }), /codex: Playwright MCP not registered \(.*does not exist\)/);
  await registerPlaywright(home);
  // The server the registrations point at must be there.
  await rm(installed, { recursive: true });
  await assert.rejects(install({ ...options, check: true }), /Playwright MCP 0\.0\.90 is not installed in \S+playwright-mcp\/0\.0\.90; run node scripts\/install\.mjs/);
  await fakePlaywrightMcp(home, "0.0.90");

  // Hosts switched off are not inspected.
  await configure(home, { hosts: { codex: false, antigravity: false }, browser: { playwrightMcpVersion: "0.0.90", executablePath: "/opt/chrome", outputDir: output } });
  await rm(codexConfig);
  await rm(antigravityMcp);
  await install(options);
  await install({ ...options, check: true });
});

test("with no browser.executablePath, every host runs Playwright's own Chromium (--browser=chromium) and none passes --executable-path", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mexxi-playwright-default-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const output = path.join(home, "evidence");
  await configure(home, { browser: { outputDir: output } });
  const options = { home, checkout };
  const result = await install(options);

  const { browser } = (await loadConfig({ file: path.join(home, ".config/mexxi/config.json"), home })).config;
  assert.equal(browser.executablePath, null);
  const cli = path.join(home, ".local/share/mexxi/playwright-mcp", browser.playwrightMcpVersion, "node_modules/@playwright/mcp/cli.js");
  const expectedArgs = [cli, "--headless", "--isolated", "--browser=chromium", `--output-dir=${output}`];
  const expected = ["node", ...expectedArgs];
  const opencode = JSON.parse(await readFile(path.join(home, ".config/opencode/opencode.json"), "utf8"));
  assert.deepEqual(opencode.mcp.playwright.command, expected);
  for (const host of ["claude", "codex"]) {
    assert.ok(result.registration[host].endsWith(`-- ${expected.join(" ")}`), result.registration[host]);
    assert.doesNotMatch(result.registration[host], /--executable-path/);
  }
  assert.ok(result.registration.antigravity.includes(JSON.stringify({ command: "node", args: expectedArgs })));
  await registerPlaywright(home);
  await install({ ...options, check: true });

  // A server still pinned to a browser the config no longer names is drift.
  const claudeJson = path.join(home, ".claude.json");
  const registered = await readFile(claudeJson, "utf8");
  await writeFile(claudeJson, registered.replace('"--headless"', '"--headless","--executable-path=/usr/bin/chromium"'));
  await assert.rejects(install({ ...options, check: true }), /claude: Playwright MCP drives \/usr\/bin\/chromium, config\.json expects none/);
  // Without --browser=chromium the server would run the Google Chrome channel instead.
  await writeFile(claudeJson, registered.replace('"--browser=chromium",', ""));
  await assert.rejects(install({ ...options, check: true }), /claude: Playwright MCP passes no --browser, config\.json expects --browser chromium/);
});

test("--migrate-from on a clone still in place stops and names the move-aside sequence", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mexxi-unmoved-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await configure(home);
  await registerPlaywright(home);
  // The pre-move layout before anything was moved: ~/.config/opencode is the
  // old clone itself, with its own AGENTS.md and commands where links go.
  const old = path.join(home, ".config/opencode");
  await mkdir(path.join(old, ".git"), { recursive: true });
  await mkdir(path.join(old, "commands"), { recursive: true });
  await writeFile(path.join(old, "AGENTS.md"), "old\n");
  await mkdir(path.join(home, ".claude"), { recursive: true });
  await symlink(path.join(old, "AGENTS.md"), path.join(home, ".claude/CLAUDE.md"));
  const options = { home, checkout, migrateFrom: old };
  await assert.rejects(install(options), (error) => {
    assert.match(error.message, /\.config\/opencode\/AGENTS\.md\n/);
    assert.match(error.message, /~\/\.config\/opencode is still the old clone[\s\S]*node scripts\/install\.mjs --dry-run --migrate-from ~\/\.config\/opencode && mv ~\/\.config\/opencode ~\/\.config\/opencode\.pre-move && mkdir ~\/\.config\/opencode\n[\s\S]*tui\.jsonc[\s\S]*rerun with --migrate-from ~\/\.config\/opencode/);
    return true;
  });
  assert.equal(await readFile(path.join(old, "AGENTS.md"), "utf8"), "old\n");

  // The sequence it names works: move aside, empty directory, rerun.
  await cp(old, `${old}.pre-move`, { recursive: true });
  await rm(old, { recursive: true });
  await mkdir(old);
  await install(options);
  assert.equal(await readlink(path.join(home, ".claude/CLAUDE.md")), path.join(home, ".local/share/mexxi/generated/claude/CLAUDE.md"));
  await install({ home, checkout, check: true });
});

// The move from ~/.config/opencode as docs/migrating-from-coding-agent-config.md
// documents it, run verbatim by bash in a throwaway home: the pre-move layout (the old clone in
// place, hosts linked into it) and a new clone, on main, at the default path.
async function preMoveHome(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "mexxi-documented-move-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const clone = path.join(home, "workspace/mexxi");
  await copyCheckout(clone);
  await cp(path.join(checkout, ".gitignore"), path.join(clone, ".gitignore"));
  await symlink(path.join(checkout, "node_modules"), path.join(clone, "node_modules"));
  const init = await execute("git", ["init", "--quiet", "--initial-branch=main"], clone);
  assert.equal(init.code, 0, init.output);
  const old = path.join(home, ".config/opencode");
  await mkdir(path.join(old, ".git"), { recursive: true });
  await mkdir(path.join(old, "commands"), { recursive: true });
  await writeFile(path.join(old, "AGENTS.md"), "old\n");
  await writeFile(path.join(old, "opencode.json"), "{}\n");
  await writeFile(path.join(old, "tui.jsonc"), "{}\n");
  // Gitignored state the old clone keeps: skills synced in from elsewhere.
  await mkdir(path.join(old, "skills/synced/borrowed"), { recursive: true });
  await writeFile(path.join(old, "skills/synced/borrowed/SKILL.md"), "borrowed\n");
  await writeFile(path.join(old, "skills-lock.json"), "{\"version\":1}\n");
  await mkdir(path.join(home, ".claude"), { recursive: true });
  await symlink(path.join(old, "AGENTS.md"), path.join(home, ".claude/CLAUDE.md"));
  await symlink(path.join(old, "commands"), path.join(home, ".claude/commands"));
  return { home, clone, old };
}

function documentedShell(home, script) {
  const env = { ...process.env, HOME: home, PATH: `${path.join(home, ".local/bin")}${path.delimiter}${process.env.PATH}` };
  delete env.MEXXI_CONFIG;
  delete env.CODEX_HOME;
  // No -e: the sequence must stop on its own, as it does pasted into an
  // interactive shell.
  return execute("bash", ["-c", script], home, env);
}

async function documentedMigration() {
  const page = await readFile(path.join(checkout, "docs/migrating-from-coding-agent-config.md"), "utf8");
  const section = page.slice(page.indexOf("## Move to the new clone"), page.indexOf("## Roll back"));
  return {
    // Every block of the move, run together as one paste.
    sequence: [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map((block) => block[1]).join(""),
    recovery: section.match(/`(rmdir ~\/\.config\/opencode && mv [^`]*)`/)?.[1],
    // The rule for a stop after the move: restore only while ~/.claude/CLAUDE.md
    // does not yet point under this directory; otherwise rerun this command.
    movedOnceUnder: section.match(/`readlink ~\/\.claude\/CLAUDE\.md`[^`]*`(~\/[^`]+)`/)?.[1],
    rerun: section.match(/rerun `(node scripts\/install\.mjs --migrate-from [^`]*)`/)?.[1],
  };
}

// Which way the documented rule sends someone whose install stopped after the move.
async function documentedRecovery(home, movedOnceUnder) {
  const target = path.resolve(path.join(home, ".claude"), await readlink(path.join(home, ".claude/CLAUDE.md")));
  return within(target, movedOnceUnder.replace(/^~/, home)) ? "rerun" : "restore";
}

function within(target, base) {
  return target === base || target.startsWith(`${base}${path.sep}`);
}

test("the documented move from ~/.config/opencode stops before moving anything on a settings conflict, and the recovery line undoes a move", async (t) => {
  const { home, clone, old } = await preMoveHome(t);
  const settingsFile = path.join(home, ".claude/settings.json");
  await writeFile(settingsFile, JSON.stringify({ env: { BASH_MAX_TIMEOUT_MS: "600000" } }));
  const { sequence, recovery, movedOnceUnder } = await documentedMigration();

  const stopped = await documentedShell(home, sequence);
  assert.notEqual(stopped.code, 0);
  assert.match(stopped.output, /env\.BASH_MAX_TIMEOUT_MS is 600000, not set by mexxi/);
  assert.doesNotMatch(stopped.output, /\.config\/opencode\/AGENTS\.md\n/);
  // Nothing moved: the hosts still read the old clone.
  assert.equal(await readFile(path.join(home, ".claude/CLAUDE.md"), "utf8"), "old\n");
  await assert.rejects(lstat(`${old}.pre-move`), /ENOENT/);
  assert.equal(await readFile(settingsFile, "utf8"), JSON.stringify({ env: { BASH_MAX_TIMEOUT_MS: "600000" } }));

  // Had it stopped after the move, the recovery line puts the old clone back.
  assert.ok(recovery, "migrating-from-coding-agent-config.md gives the recovery line");
  const moved = await documentedShell(home, "mv ~/.config/opencode ~/.config/opencode.pre-move && mkdir ~/.config/opencode");
  assert.equal(moved.code, 0, moved.output);
  await assert.rejects(readFile(path.join(home, ".claude/CLAUDE.md")), /ENOENT/);
  assert.ok(movedOnceUnder, "migrating-from-coding-agent-config.md says when not to restore");
  assert.equal(await documentedRecovery(home, movedOnceUnder), "restore");
  const recovered = await documentedShell(home, recovery);
  assert.equal(recovered.code, 0, recovered.output);
  assert.equal(await readFile(path.join(home, ".claude/CLAUDE.md"), "utf8"), "old\n");

  // With the conflict resolved, the same sequence completes.
  await writeFile(settingsFile, "{}\n");
  const migrated = await documentedShell(home, sequence);
  assert.equal(migrated.code, 0, migrated.output);
  assert.equal(await readlink(path.join(home, ".claude/CLAUDE.md")), path.join(home, ".local/share/mexxi/generated/claude/CLAUDE.md"));
  assert.equal(await readFile(path.join(`${old}.pre-move`, "AGENTS.md"), "utf8"), "old\n");
  // The old clone's gitignored skill state comes along, still ignored.
  assert.equal(await readFile(path.join(clone, "skills/synced/borrowed/SKILL.md"), "utf8"), "borrowed\n");
  assert.equal(await readFile(path.join(clone, "skills-lock.json"), "utf8"), "{\"version\":1}\n");
  const ignored = await execute("git", ["check-ignore", "skills/synced/borrowed/SKILL.md", "skills-lock.json"], clone);
  assert.equal(ignored.code, 0, ignored.output);
});

// ibda's sequence adds --config, so it cannot run verbatim; it must keep the
// safeguards of the one the test above runs. An agent may run each block as
// one Bash call without -e, so each step that must not run after a failure is
// chained to the one before it with &&.
test("ibda's pre-move sequence moves only after a passing dry run, carries over gitignored skill state and gives the recovery line", async () => {
  const skill = await readFile(path.join(checkout, "skills/ibda/SKILL.md"), "utf8");
  const section = skill.slice(skill.indexOf("For the pre-move layout"), skill.indexOf("5. Delete the scratch file"));
  // Each block as its chains: lines joined across a trailing &&, comments dropped.
  const chains = [...section.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap((block) => block[1]
    .split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"))
    .join("\n").replace(/&&\n/g, "&& ").split("\n")
    .map((chain) => chain.split(" && ")));
  const moveChain = chains.find((chain) => chain.includes("mv ~/.config/opencode ~/.config/opencode.pre-move"));
  assert.ok(moveChain, "the sequence moves the old clone aside");
  const move = moveChain.indexOf("mv ~/.config/opencode ~/.config/opencode.pre-move");
  assert.ok(moveChain.slice(0, move).some((command) => /^node scripts\/install\.mjs --dry-run .*--migrate-from ~\/\.config\/opencode$/.test(command)),
    "the mv runs only once the dry run passes");
  const installChain = chains.find((chain) => chain.some((command) => /^node scripts\/install\.mjs --config .*--yes --migrate-from/.test(command)));
  assert.ok(installChain, "the sequence installs with --migrate-from");
  const installIdx = installChain.findIndex((command) => /^node scripts\/install\.mjs --config .*--yes --migrate-from/.test(command));
  for (const carried of ["cp -R ~/.config/opencode.pre-move/skills/synced skills/", "cp ~/.config/opencode.pre-move/skills-lock.json ."]) {
    const at = installChain.indexOf(carried);
    assert.ok(at !== -1 && at < installIdx, `${carried} runs, after the move, before the install and chained to it`);
  }
  assert.ok(chains.indexOf(moveChain) < chains.indexOf(installChain), "the move comes before the install");
  assert.ok(skill.includes("`rmdir ~/.config/opencode && mv ~/.config/opencode.pre-move ~/.config/opencode`"));
  // The same rule as migrating-from-coding-agent-config.md for a stop after the links moved.
  assert.match(section, /`readlink ~\/\.claude\/CLAUDE\.md`[^`]*`~\/\.local\/share\/mexxi\/generated`/);
});

test("settings.json gets only the keys mexxi owns, and --check notices a hand-removed one", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mexxi-settings-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await configure(home, { guard: { deny: ["firebase deploy", "npm publish"] } });
  await registerPlaywright(home);
  const settingsFile = path.join(home, ".claude/settings.json");
  const stateFile = path.join(home, ".local/share/mexxi/state/claude-settings.json");
  const options = { home, checkout };
  const mine = {
    model: "opus",
    permissions: { allow: ["Bash(git status:*)"], deny: ["Bash(rm -rf:*)", "Bash(npm publish:*)"] },
    env: { OTHER: "1" },
    hooks: { Stop: [{ hooks: [{ type: "command", command: "true" }] }] },
  };
  await mkdir(path.dirname(settingsFile), { recursive: true });
  await writeFile(settingsFile, JSON.stringify(mine));
  const read = async () => JSON.parse(await readFile(settingsFile, "utf8"));

  await assert.rejects(install({ ...options, check: true }), /Bash\(firebase deploy:\*\) is missing[\s\S]*env\.BASH_MAX_TIMEOUT_MS is missing/);
  await install(options);
  // The guard and loop breaker join the user's own hooks; theirs stay first.
  const ours = claudeHooks({ paths: { checkout } });
  assert.deepEqual(await read(), {
    ...mine,
    permissions: { allow: mine.permissions.allow, deny: ["Bash(rm -rf:*)", "Bash(npm publish:*)", "Bash(firebase deploy:*)"] },
    env: { OTHER: "1", BASH_MAX_TIMEOUT_MS: "900000" },
    cleanupPeriodDays: 90,
    hooks: { ...mine.hooks, ...ours },
  });
  assert.equal(ours.PreToolUse[0].matcher, "Bash|Monitor");
  assert.match(ours.PreToolUse[0].hooks[0].command, /^node .*scripts\/hooks\/guard\.mjs --host claude$/);
  // The user's own copy of npm publish was there first, so it is not ours to remove.
  assert.deepEqual(JSON.parse(await readFile(stateFile, "utf8")), { deny: ["Bash(firebase deploy:*)"], env: { BASH_MAX_TIMEOUT_MS: "900000" }, keys: { cleanupPeriodDays: 90 }, hooks: ours });
  const written = await readFile(settingsFile, "utf8");
  await install(options);
  await install({ ...options, check: true });
  assert.equal(await readFile(settingsFile, "utf8"), written);

  // A hand-removed owned entry turns --check red, and install puts it back.
  await writeFile(settingsFile, written.replace('"Bash(firebase deploy:*)"', '"Bash(rm:*)"'));
  await assert.rejects(install({ ...options, check: true }), /deny entry Bash\(firebase deploy:\*\) is missing/);
  await install(options);
  await install({ ...options, check: true });
  const unhooked = await read();
  delete unhooked.hooks.PreToolUse;
  await writeFile(settingsFile, JSON.stringify(unhooked));
  await assert.rejects(install({ ...options, check: true }), /PreToolUse hook Bash\|Monitor -> node .*guard\.mjs --host claude is missing/);
  await install(options);
  assert.deepEqual((await read()).hooks.PreToolUse, ours.PreToolUse);

  // Changing config removes only what mexxi added; the timeout follows config.
  await configure(home, { guard: { deny: ["gh pr merge"] }, claude: { bashMaxTimeoutMs: 600000 } });
  await assert.rejects(install({ ...options, check: true }), /Bash\(firebase deploy:\*\) was added by mexxi and is no longer in config\.json/);
  await install(options);
  await install({ ...options, check: true });
  const settings = await read();
  assert.deepEqual(settings.permissions.deny, ["Bash(rm -rf:*)", "Bash(npm publish:*)", "Bash(rm:*)", "Bash(gh pr merge:*)"]);
  assert.equal(settings.env.BASH_MAX_TIMEOUT_MS, "600000");
  assert.equal(settings.cleanupPeriodDays, 90);
  assert.equal(settings.model, "opus");
  await configure(home, { guard: { deny: ["gh pr merge"] }, claude: { bashMaxTimeoutMs: 600000 }, retro: { transcriptRetentionDays: 120 } });
  await assert.rejects(install({ ...options, check: true }), /cleanupPeriodDays is 90, config\.json asks for 120/);
  await install(options);
  assert.equal((await read()).cleanupPeriodDays, 120);
  await configure(home, { guard: { deny: ["gh pr merge"] }, claude: { bashMaxTimeoutMs: 600000 } });
  await install(options);
  assert.deepEqual(settings.hooks, { ...mine.hooks, ...ours });

  // A value the user set themselves is a conflict, not something to overwrite.
  await writeFile(settingsFile, JSON.stringify({ env: { BASH_MAX_TIMEOUT_MS: "120000" } }));
  await rm(stateFile);
  await assert.rejects(install(options), /env\.BASH_MAX_TIMEOUT_MS is 120000, not set by mexxi/);
  assert.equal(await readFile(settingsFile, "utf8"), JSON.stringify({ env: { BASH_MAX_TIMEOUT_MS: "120000" } }));
  await writeFile(settingsFile, JSON.stringify({ cleanupPeriodDays: 30 }));
  await assert.rejects(install(options), /cleanupPeriodDays is 30, not set by mexxi; remove it, or set retro\.transcriptRetentionDays to 30/);
  assert.equal(await readFile(settingsFile, "utf8"), JSON.stringify({ cleanupPeriodDays: 30 }));
  await writeFile(settingsFile, "{ not json");
  await assert.rejects(install(options), /settings\.json is not a JSON object/);
  assert.equal(await readFile(settingsFile, "utf8"), "{ not json");
});

test("the default deny rules are generic (deploys are personal), and guard has what the guard hook reads", async () => {
  const { config } = await loadConfig({ file: path.join(os.tmpdir(), "mexxi-no-such-config.json"), home: os.tmpdir() });
  const { desiredSettings } = await import("./lib/claude-settings.mjs");
  assert.deepEqual(desiredSettings(config).deny, [
    "Bash(npm publish:*)", "Bash(gh pr merge:*)", "Bash(gh release create:*)", "Bash(git push --force:*)", "Bash(git push -f:*)",
  ]);
  assert.deepEqual(config.guard.protectedBranches, []);
  assert.equal(desiredSettings(config).env.BASH_MAX_TIMEOUT_MS, "900000");
});

test("Claude Code gets global instructions plus its overlay; the other hosts get global instructions alone", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mexxi-overlay-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await configure(home);
  await registerPlaywright(home);
  await install({ home, checkout });
  const shared = await readFile(await globalInstructionsFile(checkout), "utf8");
  const overlay = await readFile(path.join(checkout, "claude/overlay.md"), "utf8");
  const claudeFile = path.join(home, ".claude/CLAUDE.md");
  assert.equal(await readlink(claudeFile), path.join(home, ".local/share/mexxi/generated/claude/CLAUDE.md"));
  assert.equal(await readFile(claudeFile, "utf8"), `${shared.trimEnd()}\n\n${overlay}`);
  assert.equal(await readFile(path.join(home, ".codex/AGENTS.md"), "utf8"), shared);
  assert.equal(await readFile(path.join(home, ".config/opencode/AGENTS.md"), "utf8"), shared);
  assert.equal(await readFile(path.join(home, ".gemini/config/AGENTS.md"), "utf8"), shared);
  // OpenCode loads the guard plugin from the clone, so its imports resolve.
  const opencode = JSON.parse(await readFile(path.join(home, ".config/opencode/opencode.json"), "utf8"));
  assert.deepEqual(opencode.plugin, [pathToFileURL(path.join(checkout, "opencode/plugins/mexxi-guard.js")).href]);
});

test("Codex's hooks.json gets the guard and loop breaker beside hooks it does not own", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mexxi-codex-hooks-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await configure(home);
  await registerPlaywright(home);
  const hooksFile = path.join(home, ".codex/hooks.json");
  const herdr = { SessionStart: [{ hooks: [{ command: "bash ~/.codex/herdr-agent-state.sh session", timeout: 10, type: "command" }] }] };
  await writeFile(hooksFile, JSON.stringify({ hooks: herdr }));
  const options = { home, checkout };

  await assert.rejects(install({ ...options, check: true }), /hooks\.json: PreToolUse hook Bash -> node .*guard\.mjs --host codex is missing/);
  assert.equal((await install(options)).codexHooksChanged, true);
  const { hooks } = JSON.parse(await readFile(hooksFile, "utf8"));
  assert.deepEqual(hooks.SessionStart, herdr.SessionStart);
  assert.deepEqual(hooks.PreToolUse, [{ matcher: "Bash", hooks: [{ type: "command", command: `node ${path.join(checkout, "scripts/hooks/guard.mjs")} --host codex` }] }]);
  assert.match(hooks.PostToolUse[0].hooks[0].command, /post-tool\.mjs$/);
  assert.equal((await install(options)).codexHooksChanged, false);
  await install({ ...options, check: true });

  await writeFile(hooksFile, JSON.stringify({ hooks: { ...hooks, PreToolUse: [] } }));
  await assert.rejects(install({ ...options, check: true }), /PreToolUse hook Bash -> .* is missing/);
  await install(options);
  await install({ ...options, check: true });

  // Turning Codex off takes back only the hooks mexxi added (--check reports
  // them until then); the user's own stay. Turning it back on restores them.
  await configure(home, { hosts: { codex: false } });
  await assert.rejects(install({ ...options, check: true }), /PreToolUse hook Bash -> node .*guard\.mjs --host codex was added by mexxi and is no longer wanted/);
  await install(options);
  assert.deepEqual(JSON.parse(await readFile(hooksFile, "utf8")), { hooks: herdr });
  await install({ ...options, check: true });
  await configure(home);
  await install(options);
  assert.deepEqual(JSON.parse(await readFile(hooksFile, "utf8")).hooks, hooks);
});

// Break caught: Antigravity's ~/.gemini/config/hooks.json overwriting other
// top-level named hooks, writing the wrong hook format, or leaving "mexxi-guard"
// behind when hosts.antigravity is switched off.
test("Antigravity's hooks.json merges only mexxi-guard beside other named hooks and removes it when disabled", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mexxi-antigravity-hooks-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await configure(home);
  await registerPlaywright(home);
  const hooksFile = path.join(home, ".gemini/config/hooks.json");
  const other = { "my-custom-hook": { PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "true" }] }] } };
  await writeFile(hooksFile, JSON.stringify(other));
  const options = { home, checkout };

  await assert.rejects(install({ ...options, check: true }), /hooks\.json: PreToolUse hook run_command -> node .*guard\.mjs --host antigravity is missing/);
  await install(options);
  const written = JSON.parse(await readFile(hooksFile, "utf8"));
  assert.deepEqual(written["my-custom-hook"], other["my-custom-hook"]);
  assert.deepEqual(written[ANTIGRAVITY_HOOK_NAME], antigravityHooks({ paths: { checkout } }));
  assert.deepEqual(written[ANTIGRAVITY_HOOK_NAME], {
    PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: `node ${path.join(checkout, "scripts/hooks/guard.mjs")} --host antigravity` }] }],
    PostToolUse: [{ matcher: "run_command|edit_file|write_file", hooks: [{ type: "command", command: `node ${path.join(checkout, "scripts/hooks/post-tool.mjs")} --host antigravity` }] }],
  });
  await install({ ...options, check: true });

  // Hand-removing a group turns --check red, and install restores it.
  await writeFile(hooksFile, JSON.stringify({ ...written, [ANTIGRAVITY_HOOK_NAME]: { PreToolUse: [] } }));
  await assert.rejects(install({ ...options, check: true }), /PreToolUse hook run_command -> .*guard\.mjs --host antigravity is missing/);
  await install(options);
  await install({ ...options, check: true });

  // Turning Antigravity off removes mexxi-guard and keeps the user's named hook.
  await configure(home, { hosts: { antigravity: false } });
  await assert.rejects(install({ ...options, check: true }), /PreToolUse hook run_command -> node .*guard\.mjs --host antigravity was added by mexxi and is no longer wanted/);
  await install(options);
  assert.deepEqual(JSON.parse(await readFile(hooksFile, "utf8")), other);
  await install({ ...options, check: true });

  // Re-enabling restores it cleanly, and unreadable JSON stops without writing.
  await configure(home);
  await install(options);
  assert.deepEqual(JSON.parse(await readFile(hooksFile, "utf8"))[ANTIGRAVITY_HOOK_NAME], antigravityHooks({ paths: { checkout } }));
  await writeFile(hooksFile, "{ not json");
  await assert.rejects(install(options), /hooks\.json is not a JSON object/);
  assert.equal(await readFile(hooksFile, "utf8"), "{ not json");
});

test("turning Claude Code off takes back what mexxi added to settings.json and keeps the user's own", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mexxi-claude-off-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await configure(home);
  await registerPlaywright(home);
  const settingsFile = path.join(home, ".claude/settings.json");
  const mine = { model: "opus", permissions: { deny: ["Bash(rm -rf:*)"] }, env: { OTHER: "1" } };
  await mkdir(path.dirname(settingsFile), { recursive: true });
  await writeFile(settingsFile, JSON.stringify(mine));
  const options = { home, checkout };
  await install(options);
  assert.notDeepEqual(JSON.parse(await readFile(settingsFile, "utf8")), mine);

  await configure(home, { hosts: { claude: false } });
  await assert.rejects(install({ ...options, check: true }), /deny entry Bash\(npm publish:\*\) was added by mexxi[\s\S]*env\.BASH_MAX_TIMEOUT_MS was added by mexxi[\s\S]*PreToolUse hook .*guard\.mjs --host claude was added by mexxi/);
  await install(options);
  assert.deepEqual(JSON.parse(await readFile(settingsFile, "utf8")), mine);
  await install({ ...options, check: true });
  // A home that never had mexxi's settings needs nothing for a host that is off.
  await rm(path.join(home, ".local/share/mexxi/state/claude-settings.json"));
  await install({ ...options, check: true });
});

// Every link under `directory` that points into the clone or the generated files.
async function linksInto(directory, bases) {
  const found = [];
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return found;
    throw error;
  }
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      const target = path.resolve(directory, await readlink(file));
      if (bases.some((base) => target === base || target.startsWith(`${base}${path.sep}`))) found.push(file);
    } else if (entry.isDirectory()) found.push(...await linksInto(file, bases));
  }
  return found;
}

test("turning a host off removes its links, and with every host off only ibni stays linked", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mexxi-host-off-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await configure(home);
  await registerPlaywright(home);
  const options = { home, checkout };
  const bases = [path.resolve(checkout), path.join(home, ".local/share/mexxi/generated")];
  const hostLinks = (host) => linksInto(path.join(home, host), bases);
  await install(options);
  assert.ok((await hostLinks(".claude")).length > 0);
  assert.ok((await hostLinks(".gemini/config")).length > 0);

  await configure(home, { hosts: { claude: false } });
  await install(options);
  assert.deepEqual(await hostLinks(".claude"), []);
  assert.ok((await hostLinks(".codex")).length > 0);
  assert.ok((await hostLinks(".gemini/config")).length > 0);
  await install({ ...options, check: true });

  await configure(home, { hosts: { claude: false, codex: false, opencode: false, antigravity: false } });
  await install(options);
  for (const host of [".claude", ".codex", ".agents", ".config/opencode", ".gemini/config"]) assert.deepEqual(await hostLinks(host), [], host);
  assert.deepEqual((await linksInto(home, bases)).map((link) => path.relative(home, link)).sort(), [".local/bin/ibni", ".local/bin/implementation-workspace"]);
  await install({ ...options, check: true });

  // Turning them back on relinks everything.
  await configure(home);
  await install(options);
  assert.ok((await hostLinks(".claude")).length > 0);
  assert.ok((await hostLinks(".gemini/config")).length > 0);
  await install({ ...options, check: true });
});

// Break caught: upgrading from a checkout that ran hares/segwi leaves systemd
// user units enabled and crash-looping after scripts/hares/server.mjs is deleted.
test("install retires recorded hares and segwi systemd units and clears their state files", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mexxi-retire-units-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await configure(home);
  await registerPlaywright(home);
  const unitsDir = path.join(home, ".config/systemd/user");
  const stateDir = path.join(home, ".local/share/mexxi/state");
  await mkdir(unitsDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  const haresUnit = path.join(unitsDir, "hares.service");
  const segwiUnit = path.join(unitsDir, "segwi.service");
  const userUnit = path.join(unitsDir, "my-own.service");
  await writeFile(haresUnit, "[Unit]\nDescription=hares\n");
  await writeFile(segwiUnit, "[Unit]\nDescription=segwi\n");
  await writeFile(userUnit, "[Unit]\nDescription=mine\n");
  const haresState = path.join(stateDir, "hares-units.json");
  const segwiState = path.join(stateDir, "segwi-units.json");
  await writeFile(haresState, JSON.stringify({ units: [{ path: haresUnit, sha256: "aaa" }] }));
  await writeFile(segwiState, JSON.stringify({ units: [{ path: segwiUnit, sha256: "bbb" }] }));

  const calls = [];
  const systemctl = (args) => {
    calls.push(args);
    return { available: true, status: 0, stderr: "" };
  };
  const options = { home, checkout, systemctl };
  await assert.rejects(install({ ...options, check: true }), /hares\.service was added by mexxi for hares\/segwi, which is retired[\s\S]*segwi\.service was added by mexxi for hares\/segwi, which is retired/);

  const result = await install(options);
  assert.equal(result.retiredUnits.removed, 2);
  assert.deepEqual(calls, [["disable", "--now", "hares.service", "segwi.service"], ["daemon-reload"]]);
  await assert.rejects(lstat(haresUnit), /ENOENT/);
  await assert.rejects(lstat(segwiUnit), /ENOENT/);
  await assert.rejects(lstat(haresState), /ENOENT/);
  await assert.rejects(lstat(segwiState), /ENOENT/);
  // Unrecorded user units stay untouched.
  assert.equal(await readFile(userUnit, "utf8"), "[Unit]\nDescription=mine\n");
  await install({ ...options, check: true });
});

// Break caught: retiring claude/mods/run-pane leaves run-pane@mexxi installed
// in Claude Code, or fails the whole install when the claude CLI is offline/errors.
test("install retires the run-pane@mexxi Claude Code plugin and stays non-fatal if uninstall fails", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mexxi-retire-plugin-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await configure(home);
  await registerPlaywright(home);

  let plugins = [{ id: "run-pane@mexxi" }, { id: "other@community" }];
  const invocations = [];
  const claudeCli = (args) => {
    invocations.push(args);
    if (args[0] === "plugin" && args[1] === "list") {
      return { available: true, status: 0, stdout: JSON.stringify(plugins), stderr: "" };
    }
    if (args[0] === "plugin" && args[1] === "uninstall") {
      plugins = plugins.filter((entry) => entry.id !== args[2]);
      return { available: true, status: 0, stdout: "{}", stderr: "" };
    }
    return { available: true, status: 1, stdout: "", stderr: "unexpected" };
  };
  const options = { home, checkout, claudeCli };
  await assert.rejects(install({ ...options, check: true }), /claude: retired plugin run-pane@mexxi is still installed/);

  const result = await install(options);
  assert.equal(result.retiredClaudePlugins.removed, 1);
  assert.deepEqual(invocations.filter((args) => args[1] === "uninstall"), [["plugin", "uninstall", "run-pane@mexxi", "--json"]]);
  assert.deepEqual(plugins, [{ id: "other@community" }]);
  await install({ ...options, check: true });

  // Non-fatal fallback when uninstall fails: install still succeeds and emits a notice.
  const failingCli = (args) => (args[1] === "list"
    ? { available: true, status: 0, stdout: JSON.stringify([{ id: "run-pane@mexxi" }]), stderr: "" }
    : { available: true, status: 1, stdout: "", stderr: "offline" });
  const failed = await install({ home, checkout, claudeCli: failingCli });
  assert.equal(failed.retiredClaudePlugins.removed, 0);
  assert.match(failed.notices[0], /claude plugin uninstall run-pane@mexxi/);
});
