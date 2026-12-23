#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { access, chmod, lstat, mkdir, readFile, readdir, readlink, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { installPlaywrightMcp, npmInstall, registeredPlaywrightVersions, registrationCommands, registrationDrift } from "./lib/browser.mjs";
import { applyMods, planMods } from "./lib/claude-mods.mjs";
import { desiredSettings, planSettingsMerge, writeSettingsMerge } from "./lib/claude-settings.mjs";
import { ConfigError, abbreviateHome, configPath, loadConfig, minimalConfig, resolveConfig, withoutRetiredKeys } from "./lib/config.mjs";
import { codexHooks, planCodexHooks, writeCodexHooks } from "./lib/host-hooks.mjs";
import { codexCommandSkill, renderDrift, renderHostFiles, writeRendered } from "./lib/render.mjs";
import { applyUnits, commandLine, haresLink, legacySegwiLink, noSystemctl, planUnits, retiredHaresLink, serviceSearchPath, userSystemctl } from "./lib/hares-install.mjs";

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

// Each entry is [destination, source, host]; "shared" entries install whatever
// hosts are enabled. Host adapters come from the rendered copy in `generated`.
export async function links({
  home = os.homedir(),
  opencode = path.join(home, ".config/opencode"),
  claude = path.join(home, ".claude"),
  codex = path.join(home, ".codex"),
  codexSkills = path.join(home, ".agents/skills"),
  bin = path.join(home, ".local/bin"),
  checkout = root,
  generated = generatedDirectory(home),
  hosts = { opencode: true, claude: true, codex: true },
  hares = false,
} = {}) {
  const entries = [
    [path.join(opencode, "opencode.json"), path.join(generated, "opencode/opencode.json"), "opencode"],
    [path.join(opencode, "AGENTS.md"), path.join(checkout, "AGENTS.md"), "opencode"],
    [path.join(opencode, "commands"), path.join(checkout, "commands"), "opencode"],
    [path.join(opencode, "skills"), path.join(checkout, "skills"), "opencode"],
    [path.join(opencode, "agent"), path.join(checkout, "agent"), "opencode"],
    [path.join(claude, "CLAUDE.md"), path.join(generated, "claude/CLAUDE.md"), "claude"],
    [path.join(claude, "commands"), path.join(checkout, "commands"), "claude"],
    [path.join(codex, "AGENTS.md"), path.join(checkout, "AGENTS.md"), "codex"],
  ];
  const skillNames = (await readdir(path.join(checkout, "skills"), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name !== "synced")
    .map((entry) => entry.name);
  for (const name of skillNames) {
    try {
      await access(path.join(checkout, "skills", name, "SKILL.md"));
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    entries.push([path.join(claude, "skills", name), path.join(checkout, "skills", name), "claude"]);
    entries.push([path.join(codexSkills, name), path.join(checkout, "skills", name), "codex"]);
  }
  // Verifika's agent skill ships with the pinned npm package, so hosts track
  // the installed CLI version instead of a copy maintained here.
  const verifikaSkill = path.join(checkout, "node_modules/verifika/skills/verifika");
  entries.push([path.join(claude, "skills", "verifika"), verifikaSkill, "claude"]);
  entries.push([path.join(codexSkills, "verifika"), verifikaSkill, "codex"]);
  for (const name of Object.keys(JSON.parse(await readFile(path.join(checkout, "claude/agents.json"), "utf8")))) {
    entries.push([path.join(claude, "agents", `${name}.md`), path.join(generated, "claude/agents", `${name}.md`), "claude"]);
  }
  // implementation-workspace is ibni's one-release alias; it keeps its old
  // source path so links earlier installs made stay valid.
  for (const executable of ["ibni/ibni", "implementation-workspace"]) {
    const source = path.join(checkout, "scripts", process.platform === "win32" ? `${executable}.cmd` : executable);
    entries.push([path.join(bin, path.basename(source)), source, "shared"]);
  }
  // hares is opt-in: the link exists only while config.json turns it on.
  if (hares) entries.push(haresLink({ bin, checkout }));
  for (const name of Object.keys(JSON.parse(await readFile(path.join(checkout, "codex/agents.json"), "utf8")))) {
    entries.push([path.join(codex, "agents", `${name}.toml`), path.join(generated, "codex/agents", `${name}.toml`), "codex"]);
  }
  for (const file of (await readdir(path.join(checkout, "commands"))).filter((name) => name.endsWith(".md"))) {
    const name = codexCommandSkill(file);
    entries.push([path.join(codexSkills, name), path.join(generated, "codex/skills", name), "codex"]);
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
  claude = path.join(home, ".claude"),
  codex = path.join(home, ".codex"),
  codexSkills = path.join(home, ".agents/skills"),
  bin = path.join(home, ".local/bin"),
  checkout = root,
  generated = generatedDirectory(home),
  migrateFrom = null,
  expected = new Set(),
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
  // ~/.local/bin is shared with the user's own tools, so only the retired
  // verify-runner is considered there: the link we created, or on Windows the
  // wrapper we generated, while its content is exactly what we wrote.
  for (const installed of [checkout, migrateFrom].filter(Boolean)) {
    const retiredLink = path.join(bin, "verify-runner");
    try {
      if (path.resolve(bin, await readlink(retiredLink)) === path.join(installed, "scripts", "verify-runner")) stale.push(retiredLink);
    } catch (error) {
      if (!["ENOENT", "EINVAL", "UNKNOWN"].includes(error.code)) throw error;
    }
    const retiredWrapper = path.join(bin, "verify-runner.cmd");
    try {
      if (await readFile(retiredWrapper, "utf8") === windowsWrapper(path.join(installed, "scripts", "verify.mjs"))) stale.push(retiredWrapper);
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "EISDIR") throw error;
    }
  }
  for (const directory of [path.join(claude, "agents"), path.join(claude, "skills"), path.join(codex, "agents"), codexSkills]) {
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
        if (!expected.has(link)) stale.push(link);
        continue;
      }
      if (!owned.some((base) => target.startsWith(`${base}${path.sep}`))) continue;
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
  const migrateFrom = options.migrateFrom ? path.resolve(options.migrateFrom) : null;
  if (migrateFrom && within(checkout, migrateFrom)) throw new Error("--migrate-from must name the old checkout, not this one");
  const { config, exists, write: configToWrite, retired: retiredConfig } = await installationConfig({ home, checkout, configFile, configSource: options.configSource });
  const rendered = await renderHostFiles({ checkout, config, home });
  const linkOptions = { ...options, home, checkout, generated, hosts: config.hosts, hares: config.hares.enabled };
  const entries = await links(linkOptions);
  const stale = await staleLinks({ ...linkOptions, migrateFrom, rendered, expected: new Set(entries.map(([destination]) => destination)) });
  // A host switched off in config.json keeps none of its links: each one it
  // would get that still points exactly where an install put it is retired.
  const hostsOff = Object.fromEntries(Object.entries(config.hosts).map(([host, on]) => [host, !on]));
  for (const [destination, source, host] of await links({ ...linkOptions, hosts: hostsOff })) {
    if (host === "shared" || stale.includes(destination)) continue;
    try {
      if (path.resolve(path.dirname(destination), await readlink(destination)) === source) stale.push(destination);
    } catch (error) {
      if (!["ENOENT", "EINVAL", "UNKNOWN"].includes(error.code)) throw error;
    }
  }
  // With hares off, a `hares` link that still points into this checkout is ours to retire.
  if (!config.hares.enabled) {
    const retired = await retiredHaresLink({
      bin: options.bin ?? path.join(home, ".local/bin"), checkouts: [checkout, migrateFrom].filter(Boolean), wrapper: windowsWrapper,
    });
    if (retired && !stale.includes(retired)) stale.push(retired);
  }
  // hares was installed as `segwi`; that link is one the installer recorded, so it goes whether or not hares is on.
  const retiredSegwi = await retiredHaresLink({
    bin: options.bin ?? path.join(home, ".local/bin"), checkouts: [checkout, migrateFrom].filter(Boolean), wrapper: windowsWrapper, linkFor: legacySegwiLink,
  });
  if (retiredSegwi && !stale.includes(retiredSegwi)) stale.push(retiredSegwi);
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
        if (migrateFrom && within(target, migrateFrom)) relinks.push([destination, source]);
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
  // Codex's hooks.json is shared with the user and other tools (herdr), so
  // only the guard and post-tool (loop breaker and test-design nudge) groups are merged in, by ownership.
  const codexHooksFiles = {
    hooksFile: path.join(options.codex ?? path.join(home, ".codex"), "hooks.json"),
    stateFile: path.join(home, ".local/share/mexxi/state/codex-hooks.json"),
  };
  const codexHooksDesired = config.hosts.codex ? codexHooks(config)
    : await fileExists(codexHooksFiles.stateFile) ? {} : null;
  const codexHooksPlan = codexHooksDesired ? await planCodexHooks({ ...codexHooksFiles, desired: codexHooksDesired }) : null;
  conflicts.push(...(codexHooksPlan?.conflicts ?? []));
  // hares's systemd user units are recorded in their own state file, so they
  // go the way they came: only on Linux, only while both keys are on.
  const nodePath = options.nodePath ?? process.execPath;
  const haresUnits = await planUnits({
    unitsDir: options.systemdUser ?? path.join(home, ".config/systemd/user"),
    stateFile: path.join(home, ".local/share/mexxi/state/hares-units.json"),
    wanted: config.hares.enabled && config.hares.service.systemdUserUnit && (options.platform ?? process.platform) === "linux",
    checkout, nodePath,
    searchPath: serviceSearchPath({
      searchPath: options.searchPath ?? process.env.PATH, nodePath, bin: options.bin ?? path.join(home, ".local/bin"),
      transient: [process.env.XDG_RUNTIME_DIR, process.env.GIT_EXEC_PATH],
    }),
  });
  conflicts.push(...haresUnits.conflicts);
  // The claude CLI runs with this home, so a test's throwaway home is the
  // only one it can touch.
  const claudeCli = { cli: options.claudeCli ?? "claude", env: { ...(options.env ?? process.env), HOME: home } };
  // With Claude Code off, every mexxi mod is planned for removal, as its settings are.
  const modsPlan = planMods({ checkout, mods: config.hosts.claude ? config.mods : [], claudeOn: config.hosts.claude, ...claudeCli });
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
  const unitSummary = {
    units: { write: haresUnits.write.map((unit) => unit.path), remove: haresUnits.remove.map((unit) => unit.path) },
    commands: haresUnits.commands.map(commandLine),
  };
  const hasUnitWork = haresUnits.write.length > 0 || haresUnits.remove.length > 0;
  if (options.dryRun) return { dryRun: true, conflicts: 0, checked: entries.length, ...(hasUnitWork && { hares: { ...unitSummary, systemctl: "dry-run" } }) };
  const drift = await renderDrift(generated, rendered);
  if (options.check) {
    const incomplete = [
      ...(exists ? [] : [`${configFile} (missing)`]),
      ...drift,
      ...pending.map(([destination]) => destination),
      ...relinks.map(([destination]) => `${destination} (points into the old checkout)`),
      ...stale.map((link) => `${link} (stale)`),
      ...(settingsPlan?.drift ?? []),
      ...(codexHooksPlan?.drift ?? []),
      ...(modsPlan?.drift ?? []),
      ...haresUnits.drift,
      ...await registrationDrift({
        browser: config.browser, hosts: config.hosts, home, hares: config.hares,
        claudeJson: options.claudeJson ?? path.join(home, ".claude.json"),
        codexConfig: path.join(options.codex ?? path.join(home, ".codex"), "config.toml"),
      }),
    ];
    if (incomplete.length) throw new Error(`setup incomplete:\n${incomplete.join("\n")}`);
    return { created: 0, relinked: 0, removed: 0, rendered: 0, checked: entries.length, ...modsSummary(modsPlan) };
  }
  if (!exists) {
    await mkdir(path.dirname(configFile), { recursive: true });
    await writeFile(configFile, `${JSON.stringify(configToWrite ?? minimalConfig({ checkout, home }), null, 2)}\n`, { flag: "wx" });
  }
  await writeRendered(generated, rendered);
  if (settingsPlan) await writeSettingsMerge(settingsFiles, settingsPlan);
  if (codexHooksPlan) await writeCodexHooks(codexHooksFiles, codexHooksPlan);
  for (const link of stale) await unlink(link);
  // The shared home guard: only the real home talks to the real systemd.
  const systemctl = options.systemctl ?? (home === os.homedir() ? userSystemctl : noSystemctl);
  const unitOutcome = await applyUnits(haresUnits, { systemctl });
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
  // Mods go last, through a CLI that can fail on its own (offline, logged
  // out). By then the links and settings already point at this clone, so a
  // failure here is reported, not thrown: throwing would read as "nothing
  // changed" and invite undoing a move that has happened. The mods stay in
  // --check's drift until a rerun installs them.
  let modsFailed;
  if (modsPlan?.available) {
    try {
      applyMods(modsPlan, { checkout, ...claudeCli });
    } catch (error) {
      modsFailed = error.message;
    }
  }
  // Like the mods: a failed npm install is reported, not thrown, and stays in
  // --check's drift until a rerun installs it. Only the real home runs npm.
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
        }),
      }).catch((error) => ({ version: config.browser.playwrightMcpVersion, failed: error.message }))
      : { version: config.browser.playwrightMcpVersion, skipped: "not the real home" };
  }
  const registration = Object.fromEntries(Object.entries(registrationCommands(config.browser, home, config.hares)).filter(([host]) => config.hosts[host]));
  return {
    created: pending.length, relinked: relinks.length, removed: stale.length, rendered: drift.length, checked: entries.length,
    settings: settingsPlan?.drift.length ?? 0, ...(playwrightMcp && { playwrightMcp }), ...(hasUnitWork && { hares: { ...unitSummary, systemctl: unitOutcome.systemctl, failed: unitOutcome.failed } }), ...modsSummary(modsPlan), ...(modsFailed && { mods: "failed", modsFailed }), registration,
    // Codex skips a new or changed hook until it is trusted in /hooks.
    codexHooksChanged: Boolean(codexHooksPlan?.file),
    retiredConfig,
  };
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

function modsSummary(plan) {
  if (!plan) return {};
  return { mods: plan.available ? plan.install.length + plan.uninstall.length + (plan.marketplace ? 1 : 0) : plan.skipped };
}

// What happened to hares's systemd units, in words. systemd being absent or
// failing is a notice, never an error: the files are already as config.json asks.
function reportHaresUnits({ units, commands, systemctl, failed = [] }) {
  const lines = [
    ...units.write.map((file) => `${systemctl === "dry-run" ? "Would write" : "Wrote"} ${file}`),
    ...units.remove.map((file) => `${systemctl === "dry-run" ? "Would remove" : "Removed"} ${file}`),
  ];
  if (systemctl === "dry-run") lines.push(...commands.map((command) => `Would run: ${command}`));
  if (systemctl === "missing") lines.push("systemctl was not found, so the units are in place but not started. Run these on a machine with systemd:", ...commands.map((command) => `  ${command}`));
  if (systemctl === "failed") lines.push("systemctl did not accept every command; the units are in place. Run them yourself:", ...commands.map((command) => `  ${command}`), ...failed.map((line) => `  (${line})`));
  process.stdout.write(`${lines.join("\n")}\n`);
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
    const { registration = {}, codexHooksChanged, modsFailed, hares: haresUnits, retiredConfig = [], ...summary } = result;
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    if (retiredConfig.length) {
      process.stdout.write(`${configPath()} still sets keys mexxi no longer reads, so they were ignored; delete them: ${retiredConfig.join(", ")}\n`);
    }
    if (result.dryRun) process.stdout.write("Nothing would stop an install, and nothing was changed.\n");
    if (haresUnits) reportHaresUnits(haresUnits);
    if (codexHooksChanged) {
      process.stdout.write("Codex hooks changed: start codex and trust the mexxi guard and post-tool hooks once in /hooks (Codex skips untrusted hooks).\n");
    }
    // The installer never touches a host's MCP registry; these are for you to run.
    // `install --check` fails until each registered server matches them.
    if (Object.keys(registration).length) {
      process.stdout.write(`Register the Playwright MCP server on each host (not run by the installer):\n${Object.values(registration).map((line) => `  ${line}`).join("\n")}\n`);
    }
    if (modsFailed) {
      process.stderr.write(`Everything else is installed and linked to this clone, but the Claude Code mods are not: ${modsFailed}\n`
        + "Fix the cause and rerun the install; install --check reports the mods until then.\n");
      process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
