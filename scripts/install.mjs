#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { access, chmod, lstat, mkdir, readFile, readdir, readlink, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { installPlaywrightMcp, npmInstall, registeredPlaywrightVersions, registrationCommands, registrationDrift } from "./lib/browser.mjs";
import { desiredSettings, planSettingsMerge, writeSettingsMerge } from "./lib/claude-settings.mjs";
import { ConfigError, abbreviateHome, configPath, loadConfig, minimalConfig, resolveConfig, withoutRetiredKeys } from "./lib/config.mjs";
import { antigravityHooks, codexHooks, planAntigravityHooks, planCodexHooks, writeAntigravityHooks, writeCodexHooks } from "./lib/host-hooks.mjs";
import { agentRoles, antigravityCommandSkill, codexCommandSkill, globalInstructionsFile, renderDrift, renderHostFiles, writeRendered } from "./lib/render.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const postMergeHook = `#!/bin/sh
# coding-agent-config: managed by scripts/install.mjs
root="$(git rev-parse --show-toplevel)" || exit 0
exec node "$root/scripts/install.mjs" --after-merge
`;

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function installationWorktree() {
  const primary = git(["rev-parse", "--absolute-git-dir"]) ===
    git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return primary && git(["branch", "--show-current"]) === "main";
}

function hookDirectory() {
  let custom = "";
  try {
    custom = execFileSync("git", ["config", "--get", "core.hooksPath"], {
      cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch (error) {
    if (error.status !== 1) throw error;
  }
  if (custom) throw new Error("custom core.hooksPath is configured; integrate the post-merge hook deliberately");
  return path.join(git(["rev-parse", "--path-format=absolute", "--git-common-dir"]), "hooks");
}

export function generatedDirectory(home = os.homedir()) {
  return path.join(home, ".local/share/mexxi/generated");
}

function within(target, base) {
  return target === base || target.startsWith(`${base}${path.sep}`);
}

// Skills that carry `install: false` under `metadata:` in SKILL.md frontmatter
// stay repository-local (e.g. ibda, docs-writing, workflow-for-alex) and are
// not linked globally into any host.
export function isInstallableSkill(text) {
  const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  if (!frontmatter) return true;
  let inMetadata = false;
  for (const line of frontmatter.split(/\r?\n/)) {
    if (/^metadata:\s*$/.test(line)) {
      inMetadata = true;
      continue;
    }
    if (!inMetadata) continue;
    if (/^[A-Za-z0-9_-]+:/.test(line)) inMetadata = false;
    else if (/^\s+install:\s*false\s*(?:#.*)?$/.test(line)) return false;
  }
  return true;
}

// Each entry is [destination, source, host]; "shared" entries install whatever
// hosts are enabled. Host adapters come from the rendered copy in `generated`.
export async function links({
  home = os.homedir(),
  opencode = path.join(home, ".config/opencode"),
  claude = path.join(home, ".claude"),
  codex = path.join(home, ".codex"),
  codexSkills = path.join(home, ".agents/skills"),
  antigravity = path.join(home, ".gemini/config"),
  bin = path.join(home, ".local/bin"),
  checkout = root,
  generated = generatedDirectory(home),
  hosts = { opencode: true, claude: true, codex: true, antigravity: true },
} = {}) {
  const instructions = await globalInstructionsFile(checkout);
  const entries = [
    [path.join(opencode, "opencode.json"), path.join(generated, "opencode/opencode.json"), "opencode"],
    [path.join(opencode, "AGENTS.md"), instructions, "opencode"],
    [path.join(opencode, "commands"), path.join(checkout, "commands"), "opencode"],
    [path.join(opencode, "agent"), path.join(checkout, "agent"), "opencode"],
    [path.join(claude, "CLAUDE.md"), path.join(generated, "claude/CLAUDE.md"), "claude"],
    [path.join(claude, "commands"), path.join(checkout, "commands"), "claude"],
    [path.join(codex, "AGENTS.md"), instructions, "codex"],
    [path.join(antigravity, "AGENTS.md"), instructions, "antigravity"],
  ];
  const skillNames = (await readdir(path.join(checkout, "skills"), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name !== "synced")
    .map((entry) => entry.name)
    .sort();
  for (const name of skillNames) {
    let text;
    try {
      text = await readFile(path.join(checkout, "skills", name, "SKILL.md"), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (!isInstallableSkill(text)) continue;
    const source = path.join(checkout, "skills", name);
    entries.push([path.join(opencode, "skills", name), source, "opencode"]);
    entries.push([path.join(claude, "skills", name), source, "claude"]);
    entries.push([path.join(codexSkills, name), source, "codex"]);
    entries.push([path.join(antigravity, "skills", name), source, "antigravity"]);
  }
  // Verifika's agent skill ships with the pinned npm package, so hosts track
  // the installed CLI version instead of a copy maintained here.
  const verifikaSkill = path.join(checkout, "node_modules/verifika/skills/verifika");
  entries.push([path.join(opencode, "skills", "verifika"), verifikaSkill, "opencode"]);
  entries.push([path.join(claude, "skills", "verifika"), verifikaSkill, "claude"]);
  entries.push([path.join(codexSkills, "verifika"), verifikaSkill, "codex"]);
  entries.push([path.join(antigravity, "skills", "verifika"), verifikaSkill, "antigravity"]);
  for (const name of Object.keys(JSON.parse(await readFile(path.join(checkout, "claude/agents.json"), "utf8")))) {
    entries.push([path.join(claude, "agents", `${name}.md`), path.join(generated, "claude/agents", `${name}.md`), "claude"]);
  }
  // implementation-workspace is ibni's one-release alias; it keeps its old
  // source path so links earlier installs made stay valid.
  for (const executable of ["ibni/ibni", "implementation-workspace"]) {
    const source = path.join(checkout, "scripts", process.platform === "win32" ? `${executable}.cmd` : executable);
    entries.push([path.join(bin, path.basename(source)), source, "shared"]);
  }
  const codexAgents = Object.keys(JSON.parse(await readFile(path.join(checkout, "codex/agents.json"), "utf8")));
  for (const name of codexAgents) {
    entries.push([path.join(codex, "agents", `${name}.toml`), path.join(generated, "codex/agents", `${name}.toml`), "codex"]);
    if (name in agentRoles) {
      entries.push([path.join(antigravity, "skills", name), path.join(generated, "antigravity/skills", name), "antigravity"]);
    }
  }
  for (const file of (await readdir(path.join(checkout, "commands"))).filter((name) => name.endsWith(".md")).sort()) {
    const codexName = codexCommandSkill(file);
    entries.push([path.join(codexSkills, codexName), path.join(generated, "codex/skills", codexName), "codex"]);
    const antigravityName = antigravityCommandSkill(file);
    entries.push([path.join(antigravity, "skills", antigravityName), path.join(generated, "antigravity/skills", antigravityName), "antigravity"]);
  }
  return entries.filter(([, , host]) => host === "shared" || hosts[host]);
}

// Host adapters are linked individually, so removing one from the checkout
// leaves a dangling link behind. Only links that point into this checkout or
// the generated directory are ours; anything else in these directories belongs
// to the user. When migrating, links into the old checkout are ours too, and
// any of them the new installation does not recreate is retired.
export async function staleLinks({
  home = os.homedir(),
  opencode = path.join(home, ".config/opencode"),
  claude = path.join(home, ".claude"),
  codex = path.join(home, ".codex"),
  codexSkills = path.join(home, ".agents/skills"),
  antigravity = path.join(home, ".gemini/config"),
  bin = path.join(home, ".local/bin"),
  checkout = root,
  generated = generatedDirectory(home),
  migrateFrom = null,
  expected = null,
  rendered = null,
} = {}) {
  const owned = [path.resolve(checkout), path.resolve(generated)];
  // A link into the generated directory is judged against the fresh render,
  // since the files on disk are only replaced after every check has passed.
  const generatedBase = path.resolve(generated);
  const stillRendered = (target) => {
    const relative = path.relative(generatedBase, target).split(path.sep).join("/");
    return [...rendered.keys()].some((name) => name === relative || name.startsWith(`${relative}/`));
  };
  const stale = [];
  // ~/.local/bin is shared with the user's own tools, so only links we
  // previously installed for retired CLIs (verify-runner, hares, segwi) are
  // considered there: the symlink pointing into this checkout, or on Windows
  // the wrapper we generated while its content is exactly what we wrote.
  for (const installed of [checkout, migrateFrom].filter(Boolean)) {
    for (const [name, relative] of [
      ["verify-runner", "scripts/verify-runner"],
      ["hares", "scripts/hares/server.mjs"],
      ["segwi", "scripts/segwi/server.mjs"],
    ]) {
      const retiredLink = path.join(bin, name);
      if (stale.includes(retiredLink)) continue;
      try {
        if (path.resolve(bin, await readlink(retiredLink)) === path.join(installed, relative)) stale.push(retiredLink);
      } catch (error) {
        if (!["ENOENT", "EINVAL", "UNKNOWN"].includes(error.code)) throw error;
      }
    }
    for (const [name, relative] of [
      ["verify-runner.cmd", "scripts/verify.mjs"],
      ["hares.cmd", "scripts/hares/server.mjs"],
      ["segwi.cmd", "scripts/segwi/server.mjs"],
    ]) {
      const retiredWrapper = path.join(bin, name);
      if (stale.includes(retiredWrapper)) continue;
      try {
        if (await readFile(retiredWrapper, "utf8") === windowsWrapper(path.join(installed, relative))) stale.push(retiredWrapper);
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "EISDIR") throw error;
      }
    }
  }
  // Earlier installs linked ~/.config/opencode/skills to <checkout>/skills as
  // one directory; OpenCode now links individual installable skills like the
  // other hosts, so retire that old directory link when it still points here.
  const opencodeSkills = path.join(opencode, "skills");
  let retiredOpencodeSkillsDir = false;
  try {
    if ((await lstat(opencodeSkills)).isSymbolicLink()) {
      const target = path.resolve(opencode, await readlink(opencodeSkills));
      if ([checkout, migrateFrom].filter(Boolean).some((installed) => target === path.join(path.resolve(installed), "skills"))) {
        stale.push(opencodeSkills);
        retiredOpencodeSkillsDir = true;
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const directories = [
    ...(retiredOpencodeSkillsDir ? [] : [opencodeSkills]),
    path.join(claude, "agents"),
    path.join(claude, "skills"),
    path.join(codex, "agents"),
    codexSkills,
    path.join(antigravity, "skills"),
  ];
  for (const directory of directories) {
    let names;
    try {
      names = await readdir(directory);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const name of names) {
      const link = path.join(directory, name);
      if (!(await lstat(link)).isSymbolicLink()) continue;
      const target = path.resolve(directory, await readlink(link));
      if (migrateFrom && within(target, path.resolve(migrateFrom))) {
        if (!expected?.has(link)) stale.push(link);
        continue;
      }
      if (!owned.some((base) => target.startsWith(`${base}${path.sep}`))) continue;
      if (expected && !expected.has(link)) {
        stale.push(link);
        continue;
      }
      if (rendered && target.startsWith(`${generatedBase}${path.sep}`)) {
        if (!stillRendered(target)) stale.push(link);
        continue;
      }
      try {
        await access(target);
      } catch (error) {
        if (error.code === "ENOENT") stale.push(link);
        else throw error;
      }
    }
  }
  return stale;
}

// Reads config.json (or, for `--config`, the file the user supplies) and
// refuses to install from any clone but the one it names, so a stray clone (or
// the old checkout's post-merge hook during the move) can never repoint the hosts.
async function installationConfig({ home, checkout, configFile, configSource }) {
  const { config, exists, retired } = await loadConfig({ file: configFile, home });
  let installed = { config, exists, write: null, retired };
  if (configSource) {
    let value;
    try {
      value = JSON.parse(await readFile(configSource, "utf8"));
    } catch (error) {
      throw new ConfigError(`${configSource} is not readable JSON: ${error.message}`);
    }
    // The supplied config is copied, not pointed at, so ~/.config/mexxi/config.json
    // stays the one file a user edits. An existing, different one is never replaced.
    if (exists && !isDeepStrictEqual(JSON.parse(await readFile(configFile, "utf8")), value)) {
      throw new ConfigError(`${configFile} already exists and differs from ${configSource}; no changes made. Merge the settings you want into ${configFile} by hand, or move it aside, then run again`);
    }
    installed = { config: await resolveConfig(value, { home, source: configSource }), exists, write: exists ? null : value, retired: withoutRetiredKeys(value).retired };
  }
  if (installed.config.paths.checkout !== checkout) {
    const fix = installed.exists || configSource
      ? `set paths.checkout in ${configSource ?? configFile}`
      : `create ${configFile} containing {"paths": {"checkout": "${abbreviateHome(checkout, home)}"}}`;
    throw new Error(`config.json expects the mexxi clone at ${installed.config.paths.checkout}, not ${checkout}; ${fix}, or run the installer from that clone`);
  }
  return installed;
}

// `--yes` exists for one thing: `--config` writes ~/.config/mexxi/config.json,
// which the installer otherwise only does with its own minimal first-run file,
// so the write must be confirmed. The installer never prompts, so nothing else
// changes with it. `--dry-run` writes nothing, so it needs no `--yes`.
export function parseArguments(argv) {
  // A misspelt flag would otherwise be ignored and a full install would run.
  // `--after-merge` is the post-merge hook's, read before installing.
  const switches = ["--check", "--dry-run", "--yes", "--after-merge"];
  const valued = ["--config", "--migrate-from"];
  for (let index = 0; index < argv.length; index += 1) {
    if (valued.includes(argv[index])) index += 1;
    else if (!switches.includes(argv[index])) throw new Error(`unknown argument: ${argv[index]} (expected ${[...switches, ...valued].join(", ")})`);
  }
  const flagValue = (flag) => {
    const index = argv.indexOf(flag);
    if (index === -1) return undefined;
    if (!argv[index + 1] || argv[index + 1].startsWith("--")) throw new Error(`${flag} needs a value`);
    return argv[index + 1];
  };
  const options = {
    check: argv.includes("--check"), dryRun: argv.includes("--dry-run"), migrateFrom: flagValue("--migrate-from"),
    configSource: flagValue("--config") && path.resolve(flagValue("--config")),
  };
  if (options.check && options.dryRun) throw new Error("--dry-run asks whether an install would go ahead, --check whether it is complete; run one at a time");
  if (options.configSource && !options.dryRun && !argv.includes("--yes")) {
    throw new Error("--config copies the file to ~/.config/mexxi/config.json (it never replaces a different one); add --yes to confirm");
  }
  if (argv.includes("--yes") && !options.configSource) throw new Error("--yes only confirms --config; the installer never prompts");
  if (options.configSource && options.check) throw new Error("--config installs; run --check on its own afterwards");
  return options;
}

export async function install(options = {}) {
  const home = options.home ?? os.homedir();
  const checkout = path.resolve(options.checkout ?? root);
  const configFile = options.configFile ?? path.join(home, ".config/mexxi/config.json");
  const generated = options.generated ?? generatedDirectory(home);
  const antigravity = options.antigravity ?? path.join(home, ".gemini/config");
  const migrateFrom = options.migrateFrom ? path.resolve(options.migrateFrom) : null;
  if (migrateFrom && within(checkout, migrateFrom)) throw new Error("--migrate-from must name the old checkout, not this one");
  const { config, exists, write: configToWrite, retired: retiredConfig } = await installationConfig({ home, checkout, configFile, configSource: options.configSource });
  const rendered = await renderHostFiles({ checkout, config, home });
  const linkOptions = { ...options, home, checkout, generated, antigravity, hosts: config.hosts };
  const entries = await links(linkOptions);
  const stale = await staleLinks({ ...linkOptions, migrateFrom, rendered, expected: new Set(entries.map(([destination]) => destination)) });
  // A host switched off in config.json keeps none of its links: each one it
  // would get that still points exactly where an install put it is retired.
  const hostsOff = Object.fromEntries(Object.entries(config.hosts).map(([host, on]) => [host, !on]));
  for (const [destination, source, host] of await links({ ...linkOptions, hosts: hostsOff })) {
    if (host === "shared" || stale.includes(destination)) continue;
    try {
      const target = path.resolve(path.dirname(destination), await readlink(destination));
      const retiredSelfTarget = source === path.join(checkout, "rules/AGENTS.md") && target === path.join(checkout, "AGENTS.md");
      if (target === source || retiredSelfTarget) stale.push(destination);
    } catch (error) {
      if (!["ENOENT", "EINVAL", "UNKNOWN"].includes(error.code)) throw error;
    }
  }
  const pending = [];
  const relinks = [];
  const conflicts = [];
  // Real files where links go inside the --migrate-from directory: the old
  // clone has not been moved aside yet.
  const unmoved = [];
  const hook = options.hookDirectory ? path.join(options.hookDirectory, "post-merge") : null;
  for (const [destination, source] of entries) {
    // Rendered sources are written below, after every conflict is known.
    if (!within(source, generated)) {
      await access(source).catch((error) => {
        if (error.code === "ENOENT" && source.includes(`${path.sep}node_modules${path.sep}`)) {
          throw new Error(`${source} is missing; run npm ci in the configuration checkout first`);
        }
        throw error;
      });
    }
    // A destination under a directory symlink we are about to retire (such as
    // the old ~/.config/opencode/skills -> <checkout>/skills) will be freshly
    // created once that symlink is unlinked; do not lstat through it.
    if (stale.some((removed) => destination !== removed && within(destination, removed))) {
      pending.push([destination, source]);
      continue;
    }
    const previous = migrateFrom ? path.join(migrateFrom, path.relative(checkout, source)) : null;
    try {
      const info = await lstat(destination);
      if (path.resolve(destination) === path.resolve(source)) continue;
      if (process.platform === "win32" && destination.endsWith(".cmd")) {
        const content = await readFile(destination, "utf8");
        if (content === windowsWrapper(source.replace(/\.cmd$/, ".mjs"))) continue;
        if (previous && content === windowsWrapper(previous.replace(/\.cmd$/, ".mjs"))) relinks.push([destination, source]);
        else conflicts.push(destination);
      } else if (!info.isSymbolicLink()) {
        conflicts.push(destination);
        if (migrateFrom && within(destination, migrateFrom)) unmoved.push(destination);
      } else {
        const target = path.resolve(path.dirname(destination), await readlink(destination));
        if (target === source) continue;
        // Global instructions moved from root AGENTS.md to rules/AGENTS.md;
        // a link still pointing to this checkout's old AGENTS.md is ours to update.
        const retiredSelfTarget = source === path.join(checkout, "rules/AGENTS.md") && target === path.join(checkout, "AGENTS.md");
        if (retiredSelfTarget || (migrateFrom && within(target, migrateFrom))) relinks.push([destination, source]);
        else conflicts.push(`${destination} (links to ${target})`);
      }
    } catch (error) {
      if (error.code === "ENOENT") pending.push([destination, source]);
      else throw error;
    }
  }
  if (hook) {
    try {
      const info = await lstat(hook);
      if (!info.isFile() || await readFile(hook, "utf8") !== postMergeHook) conflicts.push(hook);
      else if (!(info.mode & 0o111)) conflicts.push(hook);
    } catch (error) {
      if (error.code === "ENOENT") pending.push([hook, null]);
      else throw error;
    }
  }
  // Only the keys mexxi owns in Claude Code's settings.json are merged. A host
  // switched off in config.json still has what an earlier install added there
  // removed (and --check reports it until then): its merge is planned with
  // nothing desired while an ownership state remains.
  const settingsFiles = {
    settingsFile: path.join(options.claude ?? path.join(home, ".claude"), "settings.json"),
    stateFile: path.join(home, ".local/share/mexxi/state/claude-settings.json"),
  };
  const settingsDesired = config.hosts.claude ? desiredSettings(config)
    : await fileExists(settingsFiles.stateFile) ? { deny: [], env: {}, keys: {}, hooks: {} } : null;
  const settingsPlan = settingsDesired ? await planSettingsMerge({ ...settingsFiles, desired: settingsDesired }) : null;
  conflicts.push(...(settingsPlan?.conflicts ?? []));
  // Codex's hooks.json is shared with the user and other tools, so only the
  // guard and post-tool loop-breaker groups are merged in, by ownership.
  const codexHooksFiles = {
    hooksFile: path.join(options.codex ?? path.join(home, ".codex"), "hooks.json"),
    stateFile: path.join(home, ".local/share/mexxi/state/codex-hooks.json"),
  };
  const codexHooksDesired = config.hosts.codex ? codexHooks(config)
    : await fileExists(codexHooksFiles.stateFile) ? {} : null;
  const codexHooksPlan = codexHooksDesired ? await planCodexHooks({ ...codexHooksFiles, desired: codexHooksDesired }) : null;
  conflicts.push(...(codexHooksPlan?.conflicts ?? []));
  // Antigravity's hooks.json holds top-level named hooks; mexxi owns only
  // "mexxi-guard" and preserves every other named hook.
  const antigravityHooksFiles = {
    hooksFile: path.join(antigravity, "hooks.json"),
    stateFile: path.join(home, ".local/share/mexxi/state/antigravity-hooks.json"),
  };
  const antigravityHooksDesired = config.hosts.antigravity ? antigravityHooks(config)
    : await fileExists(antigravityHooksFiles.stateFile) ? {} : null;
  const antigravityHooksPlan = antigravityHooksDesired ? await planAntigravityHooks({ ...antigravityHooksFiles, desired: antigravityHooksDesired }) : null;
  conflicts.push(...(antigravityHooksPlan?.conflicts ?? []));
  // A dry run before the move asks whether the install that follows it would
  // stop. The old clone's own files are expected there, since moving it aside
  // is what clears them, so only the other conflicts count.
  const oldCloneInPlace = unmoved.length > 0 && await fileExists(path.join(migrateFrom, ".git"));
  const blocking = options.dryRun && oldCloneInPlace ? conflicts.filter((conflict) => !unmoved.includes(conflict)) : conflicts;
  if (blocking.length) {
    let advice = "";
    if (!options.dryRun && oldCloneInPlace) {
      const old = abbreviateHome(migrateFrom, home);
      advice = `\n${old} is still the old clone, so its own files sit where the new links go. Once a dry run passes, move it aside and give OpenCode an empty directory:\n`
        + `  node scripts/install.mjs --dry-run --migrate-from ${old} && mv ${old} ${old}.pre-move && mkdir ${old}\n`
        + `then copy back the runtime-only files you keep there (tui.jsonc, herdr files, personal plugins) and rerun with --migrate-from ${old}.`;
    }
    throw new Error(`existing configuration differs; no changes made:\n${blocking.join("\n")}${advice}`);
  }
  if (options.dryRun) return { dryRun: true, conflicts: 0, checked: entries.length };
  const retiredUnitsPlan = await planRetiredUnits(home);
  const claudeCli = options.claudeCli !== undefined ? options.claudeCli : (home === os.homedir() ? "claude" : null);
  const retiredPluginsPlan = planRetiredClaudePlugins({ claudeCli });
  const drift = await renderDrift(generated, rendered);
  const antigravityMcp = options.antigravityMcp ?? path.join(antigravity, "mcp_config.json");
  if (options.check) {
    const incomplete = [
      ...(exists ? [] : [`${configFile} (missing)`]),
      ...drift,
      ...pending.map(([destination]) => destination),
      ...relinks.map(([destination]) => `${destination} (${migrateFrom ? "points into the old checkout" : "points to an outdated target"})`),
      ...stale.map((link) => `${link} (stale)`),
      ...(settingsPlan?.drift ?? []),
      ...(codexHooksPlan?.drift ?? []),
      ...(antigravityHooksPlan?.drift ?? []),
      ...retiredUnitsPlan.drift,
      ...retiredPluginsPlan.drift,
      ...await registrationDrift({
        browser: config.browser, hosts: config.hosts, home,
        claudeJson: options.claudeJson ?? path.join(home, ".claude.json"),
        codexConfig: path.join(options.codex ?? path.join(home, ".codex"), "config.toml"),
        antigravityMcp,
      }),
    ];
    if (incomplete.length) throw new Error(`setup incomplete:\n${incomplete.join("\n")}`);
    return { created: 0, relinked: 0, removed: 0, rendered: 0, checked: entries.length };
  }
  if (!exists) {
    await mkdir(path.dirname(configFile), { recursive: true });
    await writeFile(configFile, `${JSON.stringify(configToWrite ?? minimalConfig({ checkout, home }), null, 2)}\n`, { flag: "wx" });
  }
  await writeRendered(generated, rendered);
  if (settingsPlan) await writeSettingsMerge(settingsFiles, settingsPlan);
  if (codexHooksPlan) await writeCodexHooks(codexHooksFiles, codexHooksPlan);
  if (antigravityHooksPlan) await writeAntigravityHooks(antigravityHooksFiles, antigravityHooksPlan);
  for (const link of stale) await unlink(link);
  const systemctl = options.systemctl !== undefined ? options.systemctl : (home === os.homedir() && process.platform === "linux" ? userSystemctl : null);
  const retiredUnits = await applyRetiredUnits(retiredUnitsPlan, { systemctl });
  const retiredClaudePlugins = applyRetiredClaudePlugins(retiredPluginsPlan, { claudeCli });
  // Relinks go first, in links() order, so in the pre-move layout
  // ~/.claude/CLAUDE.md is the first link moved:
  // docs/migrating-from-coding-agent-config.md tells
  // someone whose install stopped after the move to restore the old clone only
  // while that link does not yet point into the generated directory.
  for (const [destination, source] of [...relinks, ...pending]) {
    await mkdir(path.dirname(destination), { recursive: true });
    if (destination === hook) {
      await writeFile(destination, postMergeHook, { flag: "wx", mode: 0o755 });
      await chmod(destination, 0o755);
    } else if (process.platform === "win32" && destination.endsWith(".cmd")) {
      await writeFile(destination, windowsWrapper(source.replace(/\.cmd$/, ".mjs")));
    } else {
      if (relinks.some(([relinked]) => relinked === destination)) await unlink(destination);
      await symlink(source, destination, process.platform === "win32" && !source.endsWith(".md") && !source.endsWith(".json") && !source.endsWith(".toml") ? "junction" : undefined);
    }
  }
  // A failed npm install is reported, not thrown, and stays in --check's drift
  // until a rerun installs it. Only the real home runs npm.
  let playwrightMcp;
  if (Object.values(config.hosts).some(Boolean)) {
    const npm = options.npmInstall ?? (home === os.homedir() ? npmInstall : null);
    playwrightMcp = npm
      ? await installPlaywrightMcp(config.browser, {
        home,
        install: npm,
        keep: await registeredPlaywrightVersions({
          hosts: config.hosts,
          claudeJson: options.claudeJson ?? path.join(home, ".claude.json"),
          codexConfig: path.join(options.codex ?? path.join(home, ".codex"), "config.toml"),
          antigravityMcp,
        }),
      }).catch((error) => ({ version: config.browser.playwrightMcpVersion, failed: error.message }))
      : { version: config.browser.playwrightMcpVersion, skipped: "not the real home" };
  }
  const registration = Object.fromEntries(Object.entries(registrationCommands(config.browser, home)).filter(([host]) => config.hosts[host]));
  const notices = [...(retiredUnits?.notices ?? []), ...(retiredClaudePlugins?.notices ?? [])];
  return {
    created: pending.length, relinked: relinks.length, removed: stale.length, rendered: drift.length, checked: entries.length,
    settings: settingsPlan?.drift.length ?? 0, ...(playwrightMcp && { playwrightMcp }), registration,
    // Codex skips a new or changed hook until it is trusted in /hooks.
    codexHooksChanged: Boolean(codexHooksPlan?.file),
    retiredConfig,
    ...(retiredUnits && { retiredUnits }),
    ...(retiredClaudePlugins && { retiredClaudePlugins }),
    ...(notices.length && { notices }),
  };
}

const RETIRED_UNIT_STATE_FILES = ["hares-units.json", "segwi-units.json"];
const RETIRED_ENABLED_UNITS = new Set(["hares.service", "hares-canary.timer", "segwi.service", "segwi-canary.timer"]);
const RETIRED_CLAUDE_PLUGINS = ["run-pane@mexxi"];

// Earlier installs recorded hares/segwi systemd user units in state files.
// Retiring them stops and unlinks only the unit paths mexxi recorded (decision 0003).
async function planRetiredUnits(home) {
  const stateDir = path.join(home, ".local/share/mexxi/state");
  const remove = [];
  const stateFiles = [];
  for (const name of RETIRED_UNIT_STATE_FILES) {
    const file = path.join(stateDir, name);
    let raw;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    stateFiles.push(file);
    try {
      const parsed = JSON.parse(raw);
      for (const entry of Array.isArray(parsed?.units) ? parsed.units : []) {
        if (typeof entry?.path === "string" && !remove.includes(entry.path)) remove.push(entry.path);
      }
    } catch {
      // Unparseable legacy state file is still cleaned up on install without blocking.
    }
  }
  const disable = [...new Set(remove.map((unitPath) => path.basename(unitPath)).filter((name) => RETIRED_ENABLED_UNITS.has(name)))];
  const drift = remove.map((unitPath) => `${unitPath} was added by mexxi for hares/segwi, which is retired`);
  return { remove, disable, stateFiles, drift };
}

function userSystemctl(args) {
  const result = spawnSync("systemctl", ["--user", ...args], { encoding: "utf8" });
  if (result.error) return { available: result.error.code !== "ENOENT", status: null, stderr: result.error.message };
  return { available: true, status: result.status, stderr: result.stderr };
}

async function applyRetiredUnits(plan, { systemctl }) {
  if (!plan.remove.length && !plan.stateFiles.length) return null;
  const notices = [];
  const run = (args) => {
    if (!systemctl) return;
    const result = systemctl(args);
    if (!result?.available) {
      notices.push(`Retired systemd units were removed, but systemctl was unavailable; run: systemctl --user ${args.join(" ")}`);
    } else if (result.status !== 0) {
      notices.push(`systemctl --user ${args.join(" ")} failed (${(result.stderr || `exit ${result.status}`).trim()}); run it manually if units remain active.`);
    }
  };
  if (plan.disable.length) run(["disable", "--now", ...plan.disable]);
  for (const unitPath of plan.remove) {
    try {
      await unlink(unitPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  for (const stateFile of plan.stateFiles) {
    try {
      await unlink(stateFile);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  if (plan.remove.length) run(["daemon-reload"]);
  return { removed: plan.remove.length, notices };
}

function runClaudeCli(claudeCli, args) {
  if (typeof claudeCli === "function") return claudeCli(args);
  const result = spawnSync(claudeCli, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.error) return { available: result.error.code !== "ENOENT", status: null, stdout: "", stderr: result.error.message };
  return { available: true, status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function planRetiredClaudePlugins({ claudeCli }) {
  if (!claudeCli) return { uninstall: [], drift: [] };
  const listed = runClaudeCli(claudeCli, ["plugin", "list", "--json"]);
  if (!listed?.available || listed.status !== 0) return { uninstall: [], drift: [] };
  let plugins;
  try {
    plugins = JSON.parse(listed.stdout);
  } catch {
    return { uninstall: [], drift: [] };
  }
  if (!Array.isArray(plugins)) return { uninstall: [], drift: [] };
  const uninstall = plugins
    .map((plugin) => plugin?.id)
    .filter((id) => typeof id === "string" && RETIRED_CLAUDE_PLUGINS.includes(id));
  const drift = uninstall.map((id) => `claude: retired plugin ${id} is still installed`);
  return { uninstall, drift };
}

function applyRetiredClaudePlugins(plan, { claudeCli }) {
  if (!plan.uninstall.length || !claudeCli) return null;
  const notices = [];
  let removed = 0;
  for (const id of plan.uninstall) {
    const result = runClaudeCli(claudeCli, ["plugin", "uninstall", id, "--json"]);
    if (!result?.available || result.status !== 0) {
      notices.push(`Retired Claude Code plugin ${id} could not be uninstalled automatically; run: claude plugin uninstall ${id}`);
    } else {
      removed += 1;
    }
  }
  return { removed, notices };
}

async function fileExists(file) {
  try {
    await access(file);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function windowsWrapper(module) {
  // A symlinked .cmd sees the link's directory as %~dp0, not the script's.
  return `@echo off\r\nnode "${module}" %*\r\n`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const parsed = parseArguments(process.argv.slice(2));
    if (!installationWorktree()) {
      if (process.argv.includes("--after-merge")) process.exit(0);
      throw new Error("install only from the primary configuration checkout on main; never link an unmerged feature worktree");
    }
    const bin = path.join(os.homedir(), ".local/bin");
    if (!(process.env.PATH || "").split(path.delimiter).some((entry) => path.resolve(entry) === bin)) {
      throw new Error(`${bin} is not on PATH; add it to your shell/CI environment before installing`);
    }
    const result = await install({
      ...parsed, hookDirectory: hookDirectory(),
      codex: process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : undefined,
      configFile: configPath(),
    });
    const { registration = {}, codexHooksChanged, retiredConfig = [], notices = [], ...summary } = result;
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    if (retiredConfig.length) {
      process.stdout.write(`${configPath()} still sets keys mexxi no longer reads, so they were ignored; delete them: ${retiredConfig.join(", ")}\n`);
    }
    for (const notice of notices) process.stdout.write(`${notice}\n`);
    if (result.dryRun) process.stdout.write("Nothing would stop an install, and nothing was changed.\n");
    if (codexHooksChanged) {
      process.stdout.write("Codex hooks changed: start codex and trust the mexxi guard and post-tool hooks once in /hooks (Codex skips untrusted hooks).\n");
    }
    // The installer never touches a host's MCP registry; these are for you to run.
    // `install --check` fails until each registered server matches them.
    if (Object.keys(registration).length) {
      process.stdout.write(`Register the Playwright MCP server on each host (not run by the installer):\n${Object.values(registration).map((line) => `  ${line}`).join("\n")}\n`);
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
